// tools/build_puzzle_pack.ts — CC0 Lichess puzzle CSV → rating-sliced puzzle pack (FR-TAC-01, M7 task 1, C-3).
//
// Input:  lichess_db_puzzle.csv(.zst) — local path or http(s) URL. Columns:
//         PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags
//         .zst is decompressed in-process when Node's zlib has zstd support (Node ≥ 22.15); otherwise run
//         `zstd -d lichess_db_puzzle.csv.zst` first and pass the .csv.
// Outputs (each optional, see flags):
//   * SQLite pack (--out): tables puzzles, puzzle_themes, puzzle_openings (+ idx_puzzles_rating), DDL copied verbatim
//     from app/src/data/migrations/001_initial.sql, plus <out>.report.json. This is the GitHub-Releases "larger pack".
//   * BUNDLED APP PACK (--bundle-dir, default app/public/packs): `puzzles.ndjson.bin` (gzip bytes; NOT .gz: Android's asset packer unzips and renames .gz files) (format gmf-puzzle-ndjson/1, see
//     lib/puzzlePackFormat.ts) + `puzzles.manifest.json` (SHA-256 of every file, counts, rating range, source dump
//     date, input SHA-256). The app imports it on first run (spec in the C-3 hand-off report).
//
// Selection. Without --max-count every puzzle in the slice passing the quality filters is written (streaming, file
// order). With --max-count N the budget is spread evenly over rating buckets (--bucket points wide) and inside each
// bucket the BEST puzzles win — highest popularity, then most plays, then lowest rating deviation, then id — so the
// pack is deterministic for a given dump regardless of CSV row order, and reproducible byte-for-byte.
//
// Pinning (--pin tools/puzzle_pack.pin.json): { dump_date, source_url, input_sha256, expected_rows }. The tool always
// records the SHA-256 of the raw input file in the manifest; with --strict-pin it FAILS when the pin has no
// input_sha256, or the input's SHA-256 / row count differs from the pin.
//
// Usage: node --experimental-strip-types tools/build_puzzle_pack.ts --input lichess_db_puzzle.csv.zst
//        [--out content/packs/puzzles_1000_2400.sqlite | --no-sqlite] [--bundle-dir app/public/packs | --no-bundle]
//        [--min-rating 1000] [--max-rating 2400] [--max-count N] [--bucket 100] [--min-plays 0] [--min-popularity -100]
//        [--max-rd 500] [--no-validate] [--pin file] [--strict-pin] [--source-date YYYY-MM-DD] [--source-url URL]
//        [--require-count N]
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import initSqlJs from 'sql.js';
import { parseCsvLine } from './lib/csv.ts';
import { playLine } from './lib/chess.ts';
import { encodePuzzle, MANIFEST_SCHEMA, PACK_COLUMNS, PACK_FORMAT, type PackPuzzle, type PuzzlePackManifest } from './lib/puzzlePackFormat.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const EXPECTED_HEADER = ['PuzzleId', 'FEN', 'Moves', 'Rating', 'RatingDeviation', 'Popularity', 'NbPlays', 'Themes', 'GameUrl', 'OpeningTags'];
export const BUNDLE_NDJSON = 'puzzles.ndjson.bin';
export const BUNDLE_MANIFEST = 'puzzles.manifest.json';
export const SCHEMA_VERSION_REQUIRED = 1;

export interface PuzzlePin { dump_date: string | null; source_url: string | null; input_sha256: string | null; expected_rows: number | null }

export interface PuzzlePackOptions {
  input: string;
  /** Executable and prefix arguments for a local zstd installation or portable adapter. No shell expansion. */
  zstdCommand?: { file: string; args?: string[] };
  /** SQLite output path; omit (or empty) to skip the SQLite pack. */
  out?: string;
  /** Directory for puzzles.ndjson.gz + puzzles.manifest.json; omit to skip the bundled pack. */
  bundleDir?: string;
  minRating?: number;
  maxRating?: number;
  /** Cap on puzzles; spread evenly over rating buckets of `bucket` points, best-quality first (see header). */
  maxCount?: number;
  bucket?: number;
  minPlays?: number;
  minPopularity?: number;
  maxRatingDeviation?: number;
  validate?: boolean;
  migrationPath?: string;
  pin?: PuzzlePin | null;
  strictPin?: boolean;
  sourceDate?: string;
  sourceUrl?: string;
  /** Fail when fewer puzzles than this are written (CI guard against an empty / truncated pack). */
  requireCount?: number;
  log?: (m: string) => void;
}

export interface PuzzlePackReport {
  tool: 'build_puzzle_pack';
  generated_at: string;
  input: string;
  out: string | null;
  slice: { min_rating: number; max_rating: number; max_count: number | null; bucket: number; min_plays: number; min_popularity: number; max_rating_deviation: number };
  rows_read: number;
  rows_written: number;
  theme_rows: number;
  opening_rows: number;
  rejected: { out_of_slice: number; quality_filter: number; bucket_full: number; malformed: number; illegal: number; duplicate: number };
  per_bucket: Record<string, number>;
  bytes: number;
  megabytes: number;
  license: 'CC0-1.0';
  source: string;
  input_sha256: string;
  input_bytes: number;
  manifest: PuzzlePackManifest | null;
  bundle: { ndjson: string; manifest: string; ndjson_bytes: number; ndjson_megabytes: number } | null;
}

/** Extracts the puzzle-related DDL from the canonical migration so the pack schema is identical. */
export function puzzleDdl(migrationSql: string): string {
  const grab = (re: RegExp, what: string) => { const m = migrationSql.match(re); if (!m) throw new Error(`migration: ${what} not found`); return m[0]; };
  return [
    grab(/CREATE TABLE puzzles \([\s\S]*?\n\);/, 'CREATE TABLE puzzles'),
    grab(/CREATE INDEX idx_puzzles_rating[^;]*;/, 'idx_puzzles_rating'),
    grab(/CREATE TABLE puzzle_themes[^;]*;/, 'CREATE TABLE puzzle_themes'),
    grab(/CREATE TABLE puzzle_openings[^;]*;/, 'CREATE TABLE puzzle_openings'),
  ].join('\n');
}

/** Raw input stream plus a running SHA-256 / byte count of the bytes as provided (before any decompression). */
async function openInput(input: string, zstdCommand = { file: 'zstd', args: [] as string[] }): Promise<{ stream: Readable; digest: () => { sha256: string; bytes: number } }> {
  const isZst = /\.zst(\?|$)/.test(input);
  const isUrl = /^https?:\/\//.test(input);
  // Local file: hash the WHOLE file in its own pass (exact, independent of how far the decompressor reads) and, for .zst,
  // decompress with the real `zstd` program when present. Node's experimental zlib zstd stream stopped early on the 296 MB
  // Lichess dump in CI (0 rows, partial hash), so it is only the last-resort fallback.
  if (!isUrl) {
    const hash = createHash('sha256');
    let bytes = 0;
    await new Promise<void>((res, rej) => {
      const r = createReadStream(input);
      r.on('data', (c) => { hash.update(c as Buffer); bytes += (c as Buffer).length; });
      r.on('error', rej); r.on('end', () => res());
    });
    const sha = hash.digest('hex');
    let stream: Readable;
    if (isZst) {
      const probe = spawnSync(zstdCommand.file, [...(zstdCommand.args ?? []), '--version'], { stdio: 'ignore' });
      if (probe.status === 0) {
        const child = spawn(zstdCommand.file, [...(zstdCommand.args ?? []), '-dc', input], { stdio: ['ignore', 'pipe', 'inherit'] });
        stream = child.stdout;
        child.on('error', (error) => stream.destroy(error));
        child.on('close', (code) => { if (code !== 0) stream.destroy(new Error(`zstd exited with code ${code}`)); });
      } else {
        const z = zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream };
        if (typeof z.createZstdDecompress !== 'function') throw new Error('no zstd program and no zlib zstd support: run `zstd -d <file>.csv.zst` and pass the .csv');
        stream = createReadStream(input).pipe(z.createZstdDecompress()) as unknown as Readable;
      }
    } else stream = createReadStream(input);
    return { stream, digest: () => ({ sha256: sha, bytes }) };
  }
  const res = await fetch(input);
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status} ${input}`);
  const raw = Readable.fromWeb(res.body as never);
  const hash = createHash('sha256');
  let bytes = 0;
  raw.on('data', (c: Buffer) => { hash.update(c); bytes += c.length; });
  let stream: Readable = raw;
  if (isZst) {
    const z = zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream };
    if (typeof z.createZstdDecompress !== 'function')
      throw new Error('this Node has no zlib zstd support: download the file, then pass the local path');
    stream = raw.pipe(z.createZstdDecompress()) as unknown as Readable;
  }
  let sha: string | null = null;
  return { stream, digest: () => { sha ??= hash.digest('hex'); return { sha256: sha, bytes }; } };
}

/** Quality order inside a bucket: better puzzles sort first. Total order (id breaks ties) → deterministic. */
function better(a: PackPuzzle, b: PackPuzzle): number {
  return (b.popularity - a.popularity) || (b.nb_plays - a.nb_plays) || (a.rating_deviation - b.rating_deviation) || (a.puzzle_id < b.puzzle_id ? -1 : a.puzzle_id > b.puzzle_id ? 1 : 0);
}

const sha256Of = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

export async function buildPuzzlePack(o: PuzzlePackOptions): Promise<PuzzlePackReport> {
  const log = o.log ?? (() => {});
  const minR = o.minRating ?? 1000, maxR = o.maxRating ?? 2400;
  const bucket = o.bucket ?? 100;
  const minPlays = o.minPlays ?? 0, minPop = o.minPopularity ?? -100, maxRd = o.maxRatingDeviation ?? 500;
  const validate = o.validate ?? true;
  const nBuckets = Math.floor(maxR / bucket) - Math.floor(minR / bucket) + 1;
  const quota = o.maxCount ? Math.ceil(o.maxCount / nBuckets) : Infinity;
  const bounded = Number.isFinite(quota);
  const wantSqlite = !!o.out;
  const wantBundle = !!o.bundleDir;

  const rep: PuzzlePackReport = {
    tool: 'build_puzzle_pack', generated_at: new Date().toISOString(), input: o.input, out: o.out || null,
    slice: { min_rating: minR, max_rating: maxR, max_count: o.maxCount ?? null, bucket, min_plays: minPlays, min_popularity: minPop, max_rating_deviation: maxRd },
    rows_read: 0, rows_written: 0, theme_rows: 0, opening_rows: 0,
    rejected: { out_of_slice: 0, quality_filter: 0, bucket_full: 0, malformed: 0, illegal: 0, duplicate: 0 },
    per_bucket: {}, bytes: 0, megabytes: 0, license: 'CC0-1.0', source: 'Lichess puzzle database (database.lichess.org), CC0',
    input_sha256: '', input_bytes: 0, manifest: null, bundle: null,
  };

  // SQLite side (optional). In the streaming path rows go straight in; otherwise they are inserted at finalize.
  const SQL = await initSqlJs();
  const db = wantSqlite ? new SQL.Database() : null;
  type Stmt = ReturnType<InstanceType<typeof SQL.Database>['prepare']>;
  let insP: Stmt | null = null;
  let insT: Stmt | null = null, insO: Stmt | null = null;
  if (db) {
    const migration = readFileSync(o.migrationPath ?? join(REPO_ROOT, 'app/src/data/migrations/001_initial.sql'), 'utf8');
    db.exec(puzzleDdl(migration));
    db.exec('BEGIN');
    insP = db.prepare('INSERT INTO puzzles (puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes,opening_tags,game_url) VALUES (?,?,?,?,?,?,?,?,?,?)');
    insT = db.prepare('INSERT OR IGNORE INTO puzzle_themes (puzzle_id, theme) VALUES (?,?)');
    insO = db.prepare('INSERT OR IGNORE INTO puzzle_openings (puzzle_id, opening_tag) VALUES (?,?)');
  }
  const accepted: PackPuzzle[] = [];
  const keepForBundle = wantBundle;
  const commit = (p: PackPuzzle, b: string) => {
    if (db) {
      insP!.run([p.puzzle_id, p.fen, JSON.stringify(p.moves), p.rating, p.rating_deviation, p.popularity, p.nb_plays, JSON.stringify(p.themes), JSON.stringify(p.opening_tags), p.game_url]);
      for (const t of p.themes) insT!.run([p.puzzle_id, t]);
      for (const t of p.opening_tags) insO!.run([p.puzzle_id, t]);
    }
    rep.theme_rows += p.themes.length;
    rep.opening_rows += p.opening_tags.length;
    rep.per_bucket[b] = (rep.per_bucket[b] ?? 0) + 1;
    rep.rows_written++;
    if (keepForBundle) accepted.push(p);
  };

  const seen = new Set<string>();
  const cand = new Map<string, PackPuzzle[]>(); // bucket → candidates (bounded path)
  const candCap = bounded ? Math.ceil(quota * 1.1) + 5 : 0; // headroom for rows that fail validation
  const input = await openInput(o.input, o.zstdCommand ? { file: o.zstdCommand.file, args: o.zstdCommand.args ?? [] } : undefined);
  const rl = createInterface({ input: input.stream, crlfDelay: Infinity });
  let header: string[] | null = null;
  let col: Record<string, number> = {};
  for await (const line of rl) {
    if (!line.trim()) continue;
    const f = parseCsvLine(line);
    if (!header) {
      if (f[0] === 'PuzzleId') {
        header = f; col = Object.fromEntries(f.map((h, i) => [h, i]));
        const missing = EXPECTED_HEADER.filter((h) => !(h in col));
        if (missing.length) throw new Error(`CSV header missing columns: ${missing.join(', ')}`);
        continue;
      }
      header = EXPECTED_HEADER; col = Object.fromEntries(EXPECTED_HEADER.map((h, i) => [h, i])); // headerless dump
    }
    rep.rows_read++;
    const g = (k: string) => f[col[k]!] ?? '';
    const id = g('PuzzleId'), fen = g('FEN'), moves = g('Moves').trim().split(/\s+/).filter(Boolean);
    const rating = Number(g('Rating')), rd = Number(g('RatingDeviation')), pop = Number(g('Popularity')), plays = Number(g('NbPlays'));
    if (!id || !fen || moves.length < 2 || ![rating, rd, pop, plays].every(Number.isFinite)) { rep.rejected.malformed++; continue; }
    if (rating < minR || rating > maxR) { rep.rejected.out_of_slice++; continue; }
    if (plays < minPlays || pop < minPop || rd > maxRd) { rep.rejected.quality_filter++; continue; }
    const b = String(Math.floor(rating / bucket) * bucket);
    const p: PackPuzzle = {
      puzzle_id: id, fen, moves, rating: Math.round(rating), rating_deviation: Math.round(rd), popularity: Math.round(pop), nb_plays: Math.round(plays),
      themes: g('Themes').trim().split(/\s+/).filter(Boolean), opening_tags: g('OpeningTags').trim().split(/\s+/).filter(Boolean), game_url: g('GameUrl') || null,
    };
    if (bounded) {
      // Keep only the best candidates per bucket; trim lazily (sort when the list reaches twice the cap).
      let list = cand.get(b);
      if (!list) { list = []; cand.set(b, list); }
      list.push(p);
      if (list.length >= candCap * 2) { list.sort(better); rep.rejected.bucket_full += list.length - candCap; list.length = candCap; }
      continue;
    }
    if (seen.has(id)) { rep.rejected.duplicate++; continue; }
    if (validate && !playLine(fen, moves).ok) { rep.rejected.illegal++; continue; }
    seen.add(id);
    commit(p, b);
    if (rep.rows_written % 100000 === 0) log(`  ${rep.rows_written} puzzles written (${rep.rows_read} read)`);
  }
  if (bounded) {
    for (const b of [...cand.keys()].sort((x, y) => Number(x) - Number(y))) {
      const list = cand.get(b)!;
      list.sort(better);
      let taken = 0;
      const chosen: PackPuzzle[] = [];
      for (const p of list) {
        if (taken >= quota) { rep.rejected.bucket_full++; continue; }
        if (seen.has(p.puzzle_id)) { rep.rejected.duplicate++; continue; }
        if (validate && !playLine(p.fen, p.moves).ok) { rep.rejected.illegal++; continue; }
        seen.add(p.puzzle_id);
        chosen.push(p);
        taken++;
      }
      chosen.sort((x, y) => (x.rating - y.rating) || (x.puzzle_id < y.puzzle_id ? -1 : 1));
      for (const p of chosen) commit(p, b);
    }
  }
  const inDigest = input.digest();
  rep.input_sha256 = inDigest.sha256;
  rep.input_bytes = inDigest.bytes;

  // ---- pin verification (before writing anything)
  const pin = o.pin ?? null;
  if (o.strictPin) {
    const errs: string[] = [];
    if (!pin) errs.push('--strict-pin needs a pin (--pin tools/puzzle_pack.pin.json)');
    else {
      if (!pin.input_sha256) errs.push(`pin has no input_sha256 yet — first CI run: record ${rep.input_sha256} in the pin file`);
      else if (pin.input_sha256.trim().toLowerCase() !== rep.input_sha256.trim().toLowerCase()) errs.push(`input SHA-256 ${rep.input_sha256} != pinned ${pin.input_sha256} (Lichess published a new dump? update the pin deliberately)`);
      if (pin.expected_rows !== null && pin.expected_rows !== rep.rows_read) errs.push(`input has ${rep.rows_read} rows, pin expects ${pin.expected_rows}`);
    }
    if (errs.length) throw new Error(`puzzle pin check failed:\n  - ${errs.join('\n  - ')}`);
  }
  if (o.requireCount !== undefined && rep.rows_written < o.requireCount) throw new Error(`pack has ${rep.rows_written} puzzles < required ${o.requireCount}`);
  log(`input sha256 ${rep.input_sha256} (${rep.input_bytes} bytes), ${rep.rows_read} rows`);

  const files: PuzzlePackManifest['files'] = [];
  if (db) {
    insP!.free(); insT!.free(); insO!.free();
    db.exec('COMMIT');
    db.exec('VACUUM');
    const bytes = db.export();
    db.close();
    mkdirSync(dirname(o.out!), { recursive: true });
    writeFileSync(o.out!, bytes);
    rep.bytes = statSync(o.out!).size;
    rep.megabytes = Math.round((rep.bytes / 1048576) * 100) / 100;
    files.push({ path: basename(o.out!), role: 'sqlite', sha256: sha256Of(bytes), bytes: rep.bytes });
  }

  const ratings = accepted.map((p) => p.rating);
  const manifestBase = (): Omit<PuzzlePackManifest, 'files'> => ({
    schema: MANIFEST_SCHEMA,
    pack_id: `lichess-puzzles-${minR}-${maxR}-n${rep.rows_written}${o.sourceDate ?? pin?.dump_date ? `-${(o.sourceDate ?? pin?.dump_date)!.replace(/-/g, '')}` : ''}`,
    format: PACK_FORMAT,
    columns: PACK_COLUMNS,
    generated_at: rep.generated_at,
    source: {
      name: rep.source, license: 'CC0-1.0', url: o.sourceUrl ?? pin?.source_url ?? (/^https?:/.test(o.input) ? o.input : null),
      dump_date: o.sourceDate ?? pin?.dump_date ?? null, input_sha256: rep.input_sha256, input_bytes: rep.input_bytes, input_rows: rep.rows_read,
    },
    slice: { ...rep.slice, selection: bounded ? 'best-per-bucket: popularity, nb_plays, -rating_deviation, puzzle_id' : 'all-in-slice' },
    counts: { puzzles: rep.rows_written, theme_rows: rep.theme_rows, opening_rows: rep.opening_rows },
    rating: { min: ratings.length ? Math.min(...ratings) : 0, max: ratings.length ? Math.max(...ratings) : 0 },
    per_bucket: rep.per_bucket,
    schema_version_required: SCHEMA_VERSION_REQUIRED,
  });

  if (wantBundle) {
    const dir = o.bundleDir!;
    mkdirSync(dir, { recursive: true });
    // Canonical order (rating, id) → the file is identical for a given selection whatever the CSV row order was.
    accepted.sort((x, y) => (x.rating - y.rating) || (x.puzzle_id < y.puzzle_id ? -1 : x.puzzle_id > y.puzzle_id ? 1 : 0));
    const lines = accepted.map(encodePuzzle).join('\n') + '\n';
    const gz = zlib.gzipSync(Buffer.from(lines, 'utf8'), { level: 9 });
    writeFileSync(join(dir, BUNDLE_NDJSON), gz);
    const manifest: PuzzlePackManifest = { ...manifestBase(), files: [{ path: BUNDLE_NDJSON, role: 'ndjson-gz', sha256: sha256Of(gz), bytes: gz.length }, ...files] };
    writeFileSync(join(dir, BUNDLE_MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
    rep.manifest = manifest;
    rep.bundle = { ndjson: join(dir, BUNDLE_NDJSON), manifest: join(dir, BUNDLE_MANIFEST), ndjson_bytes: gz.length, ndjson_megabytes: Math.round((gz.length / 1048576) * 100) / 100 };
  }
  if (wantSqlite) writeFileSync(`${o.out}.report.json`, JSON.stringify(rep, null, 2) + '\n');
  return rep;
}

export function readPin(path: string): PuzzlePin {
  const j = JSON.parse(readFileSync(path, 'utf8')) as Partial<PuzzlePin>;
  return { dump_date: j.dump_date ?? null, source_url: j.source_url ?? null, input_sha256: j.input_sha256 ?? null, expected_rows: j.expected_rows ?? null };
}

async function main() {
  const { parseArgs } = await import('./verify_content.ts');
  const a = parseArgs(process.argv.slice(2));
  if (typeof a.input !== 'string') { console.error('usage: build_puzzle_pack.ts --input <csv|csv.zst|url> [--out file | --no-sqlite] [--bundle-dir dir | --no-bundle] [--min-rating 1000] [--max-rating 2400] [--max-count N] [--pin file --strict-pin]'); process.exit(2); }
  const minR = Number(a['min-rating'] ?? 1000), maxR = Number(a['max-rating'] ?? 2400);
  const out = a['no-sqlite'] === true ? undefined : resolve(String(a.out ?? join(REPO_ROOT, `content/packs/puzzles_${minR}_${maxR}.sqlite`)));
  const bundleDir = a['no-bundle'] === true ? undefined : (typeof a['bundle-dir'] === 'string' ? resolve(a['bundle-dir']) : undefined);
  const r = await buildPuzzlePack({
    input: a.input, out, bundleDir, minRating: minR, maxRating: maxR,
    maxCount: a['max-count'] !== undefined ? Number(a['max-count']) : undefined,
    bucket: a.bucket !== undefined ? Number(a.bucket) : undefined,
    minPlays: a['min-plays'] !== undefined ? Number(a['min-plays']) : undefined,
    minPopularity: a['min-popularity'] !== undefined ? Number(a['min-popularity']) : undefined,
    maxRatingDeviation: a['max-rd'] !== undefined ? Number(a['max-rd']) : undefined,
    validate: a['no-validate'] !== true,
    pin: typeof a.pin === 'string' ? readPin(resolve(a.pin)) : null,
    strictPin: a['strict-pin'] === true,
    sourceDate: typeof a['source-date'] === 'string' ? a['source-date'] : undefined,
    sourceUrl: typeof a['source-url'] === 'string' ? a['source-url'] : undefined,
    requireCount: a['require-count'] !== undefined ? Number(a['require-count']) : undefined,
    log: (m) => console.log(m),
  });
  console.log(`build_puzzle_pack: ${r.rows_written} puzzles (${r.theme_rows} theme rows, ${r.opening_rows} opening rows) from ${r.rows_read} rows${out ? ` → ${out} (${r.megabytes} MB)` : ''}`);
  if (r.bundle) console.log(`bundle: ${r.bundle.ndjson} (${r.bundle.ndjson_megabytes} MB) + ${r.bundle.manifest}`);
  console.log(`rejected: ${JSON.stringify(r.rejected)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
