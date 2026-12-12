// First-run import of the bundled puzzle pack (C-3, FR-TAC-01). App-side port of the reference importer in
// tools/lib/puzzlePackImport.ts (same format "gmf-puzzle-ndjson/1"; app/tests/data/puzzlePack.test.ts runs both against
// the committed fixture pack and checks they agree).
//
// Capacitor-free: bytes come from an injected `PackSource` (production: the app's own bundled web assets, see
// `createAssetPackSource`; tests: the fixture files). Only the Db interface, WebCrypto and DecompressionStream are used.
//
// Contract:
//   1. read `<base>/packs/puzzles.manifest.json` through the source. A missing / unreadable / non-JSON manifest means
//      "no pack shipped": nothing is imported and the app works without puzzles (status NO_PACK);
//   2. skip when audit_log already holds a PUZZLE_PACK_IMPORTED row for the same pack_id + ndjson sha256, BEFORE the
//      big file is read;
//   3. read the ndjson.gz, verify its SHA-256 against the manifest, decode EVERY line first (a malformed line or a
//      count that disagrees with the manifest aborts before anything is written);
//   4. decode again and insert bounded multi-row INSERT OR IGNORE batches. Each statement is atomic/idempotent;
//      no pack-wide transaction holds up unrelated foreground move writes;
//   5. fill puzzle_themes / puzzle_openings (two set-based statements), then write the marker row LAST. A crash before
//      the marker leaves a partial import that the next start simply completes.
import type { Db } from '../shared/platform';

export const PACK_FORMAT = 'gmf-puzzle-ndjson/1';
export const MANIFEST_SCHEMA = 'gmf-puzzle-pack-manifest/1';
export const PACK_COLUMNS = ['puzzle_id', 'fen', 'moves', 'rating', 'rating_deviation', 'popularity', 'nb_plays', 'themes', 'opening_tags', 'game_url'] as const;
export const IMPORT_AUDIT_EVENT = 'PUZZLE_PACK_IMPORTED';
export const PACK_MANIFEST_PATH = 'packs/puzzles.manifest.json';

export interface PackPuzzle {
  puzzle_id: string; fen: string; moves: string[]; rating: number; rating_deviation: number; popularity: number; nb_plays: number;
  themes: string[]; opening_tags: string[]; game_url: string | null;
}

export interface PuzzlePackManifest {
  schema: typeof MANIFEST_SCHEMA;
  pack_id: string;
  format: typeof PACK_FORMAT;
  generated_at: string;
  source: { dump_date: string | null } & Record<string, unknown>;
  counts: { puzzles: number; theme_rows: number; opening_rows: number };
  rating: { min: number; max: number };
  files: Array<{ path: string; role: 'ndjson-gz' | 'sqlite'; sha256: string; bytes: number }>;
  schema_version_required: number;
}

export function validateManifest(m: unknown): PuzzlePackManifest {
  const x = m as Partial<PuzzlePackManifest> | null;
  if (!x || x.schema !== MANIFEST_SCHEMA) throw new Error(`puzzle pack manifest: schema must be ${MANIFEST_SCHEMA}`);
  if (x.format !== PACK_FORMAT) throw new Error(`puzzle pack manifest: unsupported format ${String(x.format)}`);
  if (x.schema_version_required !== 1) throw new Error('puzzle pack manifest: needs a different database schema version');
  if (!x.counts || !Number.isInteger(x.counts.puzzles) || x.counts.puzzles < 1) throw new Error('puzzle pack manifest: counts.puzzles missing');
  if (!x.pack_id || typeof x.pack_id !== 'string') throw new Error('puzzle pack manifest: pack_id missing');
  const f = x.files?.find((y) => y.role === 'ndjson-gz');
  if (!f || !/^[0-9a-f]{64}$/.test(f.sha256) || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(f.path) || f.path.includes('..')) {
    throw new Error('puzzle pack manifest: no usable ndjson-gz file entry');
  }
  return x as PuzzlePackManifest;
}

/** Parses one pack line; throws on a malformed line. */
export function decodePuzzle(line: string): PackPuzzle {
  const a = JSON.parse(line) as unknown[];
  if (!Array.isArray(a) || a.length !== PACK_COLUMNS.length) throw new Error(`bad pack line (expected ${PACK_COLUMNS.length} columns)`);
  const [id, fen, moves, rating, rd, pop, plays, themes, openings, url] = a;
  if (typeof id !== 'string' || typeof fen !== 'string' || typeof moves !== 'string' || typeof themes !== 'string' || typeof openings !== 'string' || typeof url !== 'string') {
    throw new Error(`bad pack line types for ${String(id)}`);
  }
  for (const n of [rating, rd, pop, plays]) if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`bad pack line numbers for ${id}`);
  const split = (t: string) => t.split(' ').filter(Boolean);
  const mv = split(moves);
  if (mv.length < 2) throw new Error(`puzzle ${id} has fewer than 2 moves`);
  return { puzzle_id: id, fen, moves: mv, rating: rating as number, rating_deviation: rd as number, popularity: pop as number, nb_plays: plays as number, themes: split(themes), opening_tags: split(openings), game_url: url || null };
}

/** Bind parameters of one puzzles row: moves/themes/opening_tags are stored as JSON arrays (CHECK json_valid). */
export function puzzleParams(p: PackPuzzle): unknown[] {
  return [p.puzzle_id, p.fen, JSON.stringify(p.moves), p.rating, p.rating_deviation, p.popularity, p.nb_plays, JSON.stringify(p.themes), JSON.stringify(p.opening_tags), p.game_url];
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function* decompressedChunks(gz: Uint8Array): AsyncGenerator<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    const { Inflate } = await import('pako');
    const inflate = new Inflate({ chunkSize: 64 * 1024 });
    let chunks: Uint8Array[] = [];
    inflate.onData = (chunk: Uint8Array) => { chunks.push(chunk); };
    // A small compressed feed also bounds the fallback's transient decompressed output at gzip's maximum ratio.
    for (let i = 0; i < gz.length; i += 2048) {
      inflate.push(gz.subarray(i, i + 2048), i + 2048 >= gz.length);
      if (inflate.err) throw new Error('puzzle pack: invalid gzip');
      for (const chunk of chunks) yield chunk;
      chunks = [];
    }
    return;
  }
  const stream = new Response(new Blob([gz as unknown as ArrayBuffer])).body!.pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  try {
    for (;;) { const { value, done } = await reader.read(); if (value) yield value; if (done) return; }
  } finally { await reader.cancel(); reader.releaseLock(); }
}

/** Lazy rows: at most a decoder chunk, one line and the caller's insert batch are retained. */
export async function* iteratePackPuzzles(gz: Uint8Array): AsyncGenerator<PackPuzzle> {
  const dec = new TextDecoder();
  let buf = '';
  let count = 0;
  for await (const chunk of decompressedChunks(gz)) {
    buf += dec.decode(chunk, { stream: true });
    let end: number;
    while ((end = buf.indexOf('\n')) >= 0) {
      if (end > 1024 * 1024) throw new Error('puzzle pack line is too large');
      const line = buf.slice(0, end); buf = buf.slice(end + 1);
      if (line.trim()) { yield decodePuzzle(line); if (++count % 1500 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0)); }
    }
    // Corrupt/bomb input cannot grow an unterminated line without limit.
    if (buf.length > 1024 * 1024) throw new Error('puzzle pack line is too large');
  }
  buf += dec.decode();
  if (buf.trim()) yield decodePuzzle(buf);
}

// ------------------------------------------------------------------------------------------ sources
/** Where the pack bytes come from. Both methods resolve null when the file does not exist. */
export interface PackSource {
  readText(path: string): Promise<string | null>;
  readBytes(path: string): Promise<Uint8Array | null>;
}

/**
 * The app's OWN bundled web assets (Vite copies app/public/packs → <webroot>/packs). A plain `fetch` of a relative URL
 * stays inside the WebView's bundled origin: it is not a network call and needs no allowlisted host. Non-OK answers,
 * network errors and an SPA fallback page (HTML instead of the file) all read as "not shipped".
 */
export function createAssetPackSource(opts: { base?: string; fetchFn?: typeof fetch } = {}): PackSource {
  const base = (opts.base ?? '/').replace(/\/?$/, '/');
  const f = opts.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const get = async (path: string): Promise<Response | null> => {
    try {
      const r = await f(`${base}${path}`, { cache: 'no-store' });
      return r.ok ? r : null;
    } catch { return null; }
  };
  return {
    async readText(path) { const r = await get(path); return r ? r.text() : null; },
    async readBytes(path) { const r = await get(path); return r ? new Uint8Array(await r.arrayBuffer()) : null; },
  };
}

// ------------------------------------------------------------------------------------------ import
export interface ImportOptions {
  /** Rows per multi-row INSERT (10 bound parameters per row; ×10 stays under SQLite's old 999 limit). */
  batchRows?: number;
  nowIso?: () => string;
  onProgress?: (imported: number, total: number) => void;
  /** Pause after every couple of batches so the screen keeps painting while a pack imports (0 in tests). */
  yieldMs?: number;
}
export type PuzzlePackStatus = 'IMPORTED' | 'ALREADY_IMPORTED' | 'NO_PACK';
export interface ImportResult { status: PuzzlePackStatus; puzzles: number; packId: string | null }

export async function isPackImported(db: Db, manifest: PuzzlePackManifest): Promise<boolean> {
  const file = manifest.files.find((f) => f.role === 'ndjson-gz')!;
  const prior = await db.get<{ id: string }>(
    `SELECT id FROM audit_log WHERE event = ? AND json_extract(detail, '$.pack_id') = ? AND json_extract(detail, '$.sha256') = ? LIMIT 1`,
    [IMPORT_AUDIT_EVENT, manifest.pack_id, file.sha256]);
  return !!prior;
}

/** Imports already-read bytes. Throws on a checksum / format / count problem before writing anything. */
export async function importPuzzlePack(db: Db, manifestJson: unknown, gz: Uint8Array, o: ImportOptions = {}): Promise<ImportResult> {
  const manifest = validateManifest(manifestJson);
  const file = manifest.files.find((f) => f.role === 'ndjson-gz')!;
  if (await isPackImported(db, manifest)) return { status: 'ALREADY_IMPORTED', puzzles: manifest.counts.puzzles, packId: manifest.pack_id };
  const actual = await sha256Hex(gz);
  if (actual !== file.sha256) throw new Error(`puzzle pack ${file.path}: SHA-256 mismatch (manifest ${file.sha256}, file ${actual})`);
  let total = 0;
  for await (const _puzzle of iteratePackPuzzles(gz)) total++;
  if (total !== manifest.counts.puzzles) throw new Error(`puzzle pack has ${total} puzzles, manifest says ${manifest.counts.puzzles}`);

  const batchRows = Math.max(1, Math.min(o.batchRows ?? 90, 99));
  const cols = '(puzzle_id, fen, moves_uci, rating, rating_deviation, popularity, nb_plays, themes, opening_tags, game_url)';
  const insertSql = (n: number) => `INSERT OR IGNORE INTO puzzles ${cols} VALUES ${Array.from({ length: n }, () => '(?,?,?,?,?,?,?,?,?,?)').join(',')}`;
  let done = 0;
  let batches = 0;
  let batch: PackPuzzle[] = [];
  const flush = async () => {
    await db.run(insertSql(batch.length), batch.flatMap(puzzleParams));
    done += batch.length;
    if (done === total || batches % 8 === 0) o.onProgress?.(done, total);
    // Hand the thread back to the UI every few batches, so taps stay instant while a pack imports on first launch.
    if (batches++ % 2 === 1) await new Promise<void>((r) => setTimeout(r, o.yieldMs ?? 0));
    batch = [];
  };
  for await (const puzzle of iteratePackPuzzles(gz)) {
    batch.push(puzzle);
    if (batch.length === batchRows) await flush();
  }
  if (batch.length) await flush();
  await db.run('INSERT OR IGNORE INTO puzzle_themes (puzzle_id, theme) SELECT p.puzzle_id, j.value FROM puzzles p, json_each(p.themes) j');
  await db.run('INSERT OR IGNORE INTO puzzle_openings (puzzle_id, opening_tag) SELECT p.puzzle_id, j.value FROM puzzles p, json_each(p.opening_tags) j');
  await db.run('INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, ?, ?, ?)', [
    `puzzle-pack-${manifest.pack_id}-${file.sha256.slice(0, 12)}`, IMPORT_AUDIT_EVENT,
    JSON.stringify({ pack_id: manifest.pack_id, sha256: file.sha256, puzzles: total, rating_min: manifest.rating.min, rating_max: manifest.rating.max, dump_date: manifest.source.dump_date }),
    (o.nowIso ?? (() => new Date().toISOString()))(),
  ]);
  return { status: 'IMPORTED', puzzles: total, packId: manifest.pack_id };
}

/**
 * First-run entry point. Tolerates a missing manifest (NO_PACK), skips an already-imported pack without reading the big
 * file, and throws only for a pack that IS shipped but broken (bad checksum / format / count) so the caller can log it.
 */
export async function importBundledPuzzlePack(db: Db, source: PackSource, o: ImportOptions = {}): Promise<ImportResult> {
  const text = await source.readText(PACK_MANIFEST_PATH);
  if (text === null) return { status: 'NO_PACK', puzzles: 0, packId: null };
  let json: unknown;
  try { json = JSON.parse(text); } catch { return { status: 'NO_PACK', puzzles: 0, packId: null }; } // SPA fallback page etc.
  const manifest = validateManifest(json);
  if (await isPackImported(db, manifest)) return { status: 'ALREADY_IMPORTED', puzzles: manifest.counts.puzzles, packId: manifest.pack_id };
  const file = manifest.files.find((f) => f.role === 'ndjson-gz')!;
  const gz = await source.readBytes(`packs/${file.path.replace(/^packs\//, '')}`);
  if (!gz) throw new Error(`puzzle pack: ${file.path} is listed in the manifest but missing from the app`);
  return importPuzzlePack(db, manifest, gz, o);
}
