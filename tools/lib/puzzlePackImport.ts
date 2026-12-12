// REFERENCE first-run importer for the bundled puzzle pack (C-3). Portable on purpose: it uses only the platform
// `Db` interface, WebCrypto (crypto.subtle) and DecompressionStream, all of which exist in Node ≥ 20 and in the
// Android WebView, so the UI/integration agent can lift it into app/src/data/ (e.g. app/src/data/puzzlePack.ts)
// almost unchanged. Tested against sql.js + the real 001/002 migrations in app/tests/tools/puzzlePackImport.test.ts.
//
// Contract:
//   1. fetch `<base>/packs/puzzles.manifest.json` (404 / missing → import nothing, app still works without puzzles);
//   2. skip when audit_log already holds a PUZZLE_PACK_IMPORTED row with the same pack_id + ndjson sha256;
//   3. fetch `<base>/packs/<manifest.files[role=ndjson-gz].path>`, verify its SHA-256 equals the manifest's;
//   4. gunzip + parse line by line; in ONE db.transaction insert into `puzzles` (multi-row INSERT OR IGNORE),
//      then fill `puzzle_themes` / `puzzle_openings` from the JSON columns with two set-based statements;
//   5. the number of puzzles must equal manifest.counts.puzzles, else throw (the transaction rolls back);
//   6. write the audit_log marker row.
import type { Db } from '../../app/src/shared/platform.ts';
import { decodePuzzle, IMPORT_AUDIT_EVENT, MANIFEST_SCHEMA, PACK_FORMAT, puzzleParams, type PackPuzzle, type PuzzlePackManifest } from './puzzlePackFormat.ts';

export interface ImportOptions {
  /** Rows per multi-row INSERT (10 bound parameters per row; keep ×10 ≤ 999 for old SQLite builds). */
  batchRows?: number;
  nowIso?: () => string;
  onProgress?: (imported: number, total: number) => void;
}
export interface ImportResult { status: 'IMPORTED' | 'ALREADY_IMPORTED'; puzzles: number; packId: string }

export function validateManifest(m: unknown): PuzzlePackManifest {
  const x = m as Partial<PuzzlePackManifest> | null;
  if (!x || x.schema !== MANIFEST_SCHEMA) throw new Error(`puzzle pack manifest: schema must be ${MANIFEST_SCHEMA}`);
  if (x.format !== PACK_FORMAT) throw new Error(`puzzle pack manifest: unsupported format ${String(x.format)}`);
  if (x.schema_version_required !== 1) throw new Error('puzzle pack manifest: needs a different database schema version');
  if (!x.counts || !Number.isInteger(x.counts.puzzles) || x.counts.puzzles < 1) throw new Error('puzzle pack manifest: counts.puzzles missing');
  if (!x.files?.some((f) => f.role === 'ndjson-gz' && /^[0-9a-f]{64}$/.test(f.sha256))) throw new Error('puzzle pack manifest: no ndjson-gz file with sha256');
  return x as PuzzlePackManifest;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function* lines(gz: Uint8Array): AsyncGenerator<string> {
  const stream = new Blob([gz as unknown as ArrayBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) yield l; }
    if (done) break;
  }
  buf += dec.decode();
  if (buf.trim()) yield buf;
}

export async function importPuzzlePack(db: Db, manifestJson: unknown, gz: Uint8Array, o: ImportOptions = {}): Promise<ImportResult> {
  const manifest = validateManifest(manifestJson);
  const file = manifest.files.find((f) => f.role === 'ndjson-gz')!;
  const prior = await db.get<{ id: string }>(`SELECT id FROM audit_log WHERE event = ? AND json_extract(detail, '$.pack_id') = ? AND json_extract(detail, '$.sha256') = ? LIMIT 1`, [IMPORT_AUDIT_EVENT, manifest.pack_id, file.sha256]);
  if (prior) return { status: 'ALREADY_IMPORTED', puzzles: manifest.counts.puzzles, packId: manifest.pack_id };
  const actual = await sha256Hex(gz);
  if (actual !== file.sha256) throw new Error(`puzzle pack ${file.path}: SHA-256 mismatch (manifest ${file.sha256}, file ${actual})`);

  const batchRows = Math.max(1, Math.min(o.batchRows ?? 90, 99));
  const cols = '(puzzle_id, fen, moves_uci, rating, rating_deviation, popularity, nb_plays, themes, opening_tags, game_url)';
  const insertSql = (n: number) => `INSERT OR IGNORE INTO puzzles ${cols} VALUES ${Array.from({ length: n }, () => '(?,?,?,?,?,?,?,?,?,?)').join(',')}`;
  let total = 0;
  await db.transaction(async (db) => {
    let batch: PackPuzzle[] = [];
    const flush = async () => {
      if (!batch.length) return;
      await db.run(insertSql(batch.length), batch.flatMap(puzzleParams));
      total += batch.length; o.onProgress?.(total, manifest.counts.puzzles);
      batch = [];
    };
    for await (const l of lines(gz)) { batch.push(decodePuzzle(l)); if (batch.length >= batchRows) await flush(); }
    await flush();
    if (total !== manifest.counts.puzzles) throw new Error(`puzzle pack has ${total} puzzles, manifest says ${manifest.counts.puzzles}`);
    await db.run('INSERT OR IGNORE INTO puzzle_themes (puzzle_id, theme) SELECT p.puzzle_id, j.value FROM puzzles p, json_each(p.themes) j');
    await db.run('INSERT OR IGNORE INTO puzzle_openings (puzzle_id, opening_tag) SELECT p.puzzle_id, j.value FROM puzzles p, json_each(p.opening_tags) j');
    await db.run('INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, ?, ?, ?)', [
      `puzzle-pack-${manifest.pack_id}-${file.sha256.slice(0, 12)}`, IMPORT_AUDIT_EVENT,
      JSON.stringify({ pack_id: manifest.pack_id, sha256: file.sha256, puzzles: total, rating_min: manifest.rating.min, rating_max: manifest.rating.max, dump_date: manifest.source.dump_date }),
      (o.nowIso ?? (() => new Date().toISOString()))(),
    ]);
  });
  return { status: 'IMPORTED', puzzles: total, packId: manifest.pack_id };
}
