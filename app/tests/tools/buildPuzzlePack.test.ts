import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import initSqlJs from 'sql.js';
import { buildPuzzlePack, puzzleDdl } from '../../../tools/build_puzzle_pack.ts';
import { parseCsvLine } from '../../../tools/lib/csv.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/puzzles_sample.csv', import.meta.url));
const MIGRATION = fileURLToPath(new URL('../../src/data/migrations/001_initial.sql', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

async function openPack(path: string) {
  const SQL = await initSqlJs();
  return new SQL.Database(readFileSync(path));
}
const q = (db: { exec: (s: string) => Array<{ values: unknown[][] }> }, sql: string) => db.exec(sql)[0]?.values ?? [];

describe('build_puzzle_pack', () => {
  it('parses quoted CSV fields', () => {
    expect(parseCsvLine('a,"b,c","d ""e"""')).toEqual(['a', 'b,c', 'd "e"']);
  });

  it('builds the default 1000–2400 slice with correct rows, themes and openings', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'gmf-pack-')), 'pack.sqlite');
    const rep = await buildPuzzlePack({ input: FIXTURE, out });
    expect(rep.rows_read).toBe(10);
    expect(rep.rows_written).toBe(5);
    expect(rep.rejected).toEqual({ out_of_slice: 2, quality_filter: 0, bucket_full: 0, malformed: 1, illegal: 1, duplicate: 1 });
    expect(rep.theme_rows).toBe(9);
    expect(rep.opening_rows).toBe(5);
    expect(rep.bytes).toBeGreaterThan(0);
    const db = await openPack(out);
    expect(q(db, 'SELECT puzzle_id FROM puzzles ORDER BY puzzle_id').map((r) => r[0])).toEqual(['00a01', '00a02', '00a03', '00a08', '00a09']);
    expect(q(db, 'SELECT MIN(rating), MAX(rating) FROM puzzles')[0]).toEqual([1000, 2400]);
    expect(JSON.parse(q(db, "SELECT moves_uci FROM puzzles WHERE puzzle_id='00a02'")[0]![0] as string)).toEqual(['d2d4', 'd7d5', 'c2c4']);
    expect(q(db, "SELECT opening_tag FROM puzzle_openings WHERE puzzle_id='00a02' ORDER BY opening_tag").map((r) => r[0])).toEqual(['Queens_Gambit', 'Queens_Gambit_Accepted']);
    expect(q(db, "SELECT COUNT(*) FROM puzzle_themes WHERE theme='opening'")[0]![0]).toBe(4);
    expect(JSON.parse(readFileSync(`${out}.report.json`, 'utf8')).rows_written).toBe(5);
    db.close();
  });

  it('uses DDL identical to 001_initial.sql', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'gmf-pack-')), 'pack.sqlite');
    await buildPuzzlePack({ input: FIXTURE, out });
    const db = await openPack(out);
    const norm = (s: string) => s.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').replace(/;$/, '').trim();
    const ddl = puzzleDdl(readFileSync(MIGRATION, 'utf8')).split(/;\n?/).map(norm).filter(Boolean);
    const inPack = q(db, "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").map((r) => norm(r[0] as string));
    for (const stmt of ddl) expect(inPack).toContain(stmt);
    expect(inPack).toHaveLength(ddl.length);
    db.close();
  });

  it('honours custom rating slice, quality filters and max-count', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gmf-pack-'));
    const a = await buildPuzzlePack({ input: FIXTURE, out: join(dir, 'a.sqlite'), minRating: 1400, maxRating: 2500 });
    expect(a.rows_written).toBe(4); // 1490, 2399, 2400, 2401
    const b = await buildPuzzlePack({ input: FIXTURE, out: join(dir, 'b.sqlite'), minPlays: 100, minPopularity: 0 });
    expect(b.rows_written).toBe(4);
    expect(b.rejected.quality_filter).toBe(1);
    const c = await buildPuzzlePack({ input: FIXTURE, out: join(dir, 'c.sqlite'), maxCount: 1, bucket: 2000, minRating: 1000, maxRating: 2400 });
    // buckets 0 (ratings < 2000) and 2000 (≥ 2000); quota = ceil(1/2) = 1 per bucket
    expect(c.rows_written).toBe(2);
    expect(c.rejected.bucket_full).toBeGreaterThan(0);
  });

  it('reads .zst input when Node zlib supports zstd', async () => {
    const z = zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer };
    if (typeof z.zstdCompressSync !== 'function') return; // documented fallback: zstd -d in CI
    const dir = mkdtempSync(join(tmpdir(), 'gmf-pack-'));
    const zst = join(dir, 'p.csv.zst');
    writeFileSync(zst, z.zstdCompressSync(readFileSync(FIXTURE)));
    const rep = await buildPuzzlePack({ input: zst, out: join(dir, 'z.sqlite') });
    expect(rep.rows_written).toBe(5);
  });

  it('uses the zstd program when present and hashes the WHOLE file independently of the decompressor (CI regression: 0 rows, partial hash)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gmf-pack-'));
    // A real child process exercises the adapter on both Windows and Unix. It emits the CSV fixture.
    const shim = join(dir, 'zstd.cjs');
    writeFileSync(shim, "const fs = require('node:fs'); if(process.argv[2] === '--version') process.stdout.write('fixture'); else if(process.argv[2] === '-dc') fs.createReadStream(process.argv[3]).pipe(process.stdout); else process.exit(1);\n");
    const zst = join(dir, 'p.csv.zst');
    writeFileSync(zst, readFileSync(FIXTURE));
      const rep = await buildPuzzlePack({ input: zst, out: join(dir, 'z.sqlite'), zstdCommand: { file: process.execPath, args: [shim] } });
      expect(rep.rows_written).toBe(5);
      const plain = await buildPuzzlePack({ input: FIXTURE, out: join(dir, 'p.sqlite') });
      expect(rep.rows_read).toBe(plain.rows_read);
      expect(rep.rows_read).toBeGreaterThan(0);
      expect(rep.input_sha256).toBe(createHash('sha256').update(readFileSync(FIXTURE)).digest('hex'));
  });
});

// ---------------------------------------------------------------- C-3: bundled app pack + manifest
import { existsSync } from 'node:fs';
import { decodePuzzle, encodePuzzle, PACK_COLUMNS } from '../../../tools/lib/puzzlePackFormat.ts';

const FIXTURE_PACK = fileURLToPath(new URL('./fixtures/pack/', import.meta.url));
const gunzipText = (b: Buffer) => zlib.gunzipSync(b).toString('utf8');

/** Synthetic CSV: `perBucket` puzzles in each of the 100-point buckets 1000..1900, popularity cycling, valid openings. */
function bigCsv(dir: string, perBucket: number, shuffle = false): string {
  const rows: string[] = ['PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags'];
  const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  for (let b = 1000; b < 2000; b += 100) for (let i = 0; i < perBucket; i++) {
    const id = `p${b}_${String(i).padStart(3, '0')}`;
    rows.push(`${id},${start},e2e4 e7e5 g1f3,${b + (i % 100)},${60 + (i % 20)},${(i * 7) % 100},${100 + i},opening short,https://lichess.org/${id},Kings_Pawn_Game`);
  }
  const body = rows.slice(1);
  if (shuffle) body.reverse();
  const path = join(dir, shuffle ? 'big_rev.csv' : 'big.csv');
  writeFileSync(path, [rows[0], ...body].join('\n') + '\n');
  return path;
}

describe('build_puzzle_pack bundled app pack (C-3)', () => {
  it('writes puzzles.ndjson.bin + manifest with SHA-256, count, rating range and source dump date', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gmf-bundle-'));
    const rep = await buildPuzzlePack({ input: FIXTURE, bundleDir: dir, sourceDate: '2026-11-11', sourceUrl: 'https://database.lichess.org/lichess_db_puzzle.csv.zst' });
    expect(rep.out).toBeNull();
    const m = JSON.parse(readFileSync(join(dir, 'puzzles.manifest.json'), 'utf8'));
    const gz = readFileSync(join(dir, 'puzzles.ndjson.bin'));
    expect(m.schema).toBe('gmf-puzzle-pack-manifest/1');
    expect(m.format).toBe('gmf-puzzle-ndjson/1');
    expect(m.columns).toEqual([...PACK_COLUMNS]);
    expect(m.counts).toEqual({ puzzles: 5, theme_rows: 9, opening_rows: 5 });
    expect(m.rating).toEqual({ min: 1000, max: 2400 });
    expect(m.source.dump_date).toBe('2026-11-11');
    expect(m.source.input_sha256).toBe(createHash('sha256').update(readFileSync(FIXTURE)).digest('hex'));
    expect(m.source.input_rows).toBe(10);
    expect(m.pack_id).toBe('lichess-puzzles-1000-2400-n5-20261111');
    expect(m.files).toEqual([{ path: 'puzzles.ndjson.bin', role: 'ndjson-gz', sha256: createHash('sha256').update(gz).digest('hex'), bytes: gz.length }]);
    const puzzles = gunzipText(gz).trim().split('\n').map(decodePuzzle);
    expect(puzzles.map((p) => p.puzzle_id)).toEqual(['00a08', '00a01', '00a02', '00a03', '00a09']); // sorted by rating
    expect(puzzles[2]).toMatchObject({ puzzle_id: '00a02', moves: ['d2d4', 'd7d5', 'c2c4'], themes: ['opening', 'advantage'], opening_tags: ['Queens_Gambit', 'Queens_Gambit_Accepted'] });
    expect(puzzles.every((p) => encodePuzzle(decodePuzzle(encodePuzzle(p))) === encodePuzzle(p))).toBe(true);
  });

  it('can write both the SQLite pack and the bundle from one pass, with the sqlite hash in the manifest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gmf-both-'));
    const rep = await buildPuzzlePack({ input: FIXTURE, out: join(dir, 'p.sqlite'), bundleDir: dir });
    expect(rep.manifest!.files.map((f) => f.role).sort()).toEqual(['ndjson-gz', 'sqlite']);
    const sq = rep.manifest!.files.find((f) => f.role === 'sqlite')!;
    expect(sq.sha256).toBe(createHash('sha256').update(readFileSync(join(dir, 'p.sqlite'))).digest('hex'));
  });

  it('is deterministic: --max-count picks the best puzzles per bucket regardless of CSV row order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gmf-det-'));
    const a = bigCsv(dir, 150), b = bigCsv(dir, 150, true);
    const opts = { minRating: 1000, maxRating: 1999, maxCount: 100, bucket: 100 } as const; // quota = 10 per bucket
    await buildPuzzlePack({ input: a, bundleDir: join(dir, 'A'), ...opts });
    await buildPuzzlePack({ input: b, bundleDir: join(dir, 'B'), ...opts });
    const ta = gunzipText(readFileSync(join(dir, 'A/puzzles.ndjson.bin'))), tb = gunzipText(readFileSync(join(dir, 'B/puzzles.ndjson.bin')));
    expect(ta).toBe(tb);
    const ps = ta.trim().split('\n').map(decodePuzzle);
    expect(ps).toHaveLength(100);
    // quality-first: every kept puzzle has popularity 99 or 98 etc. (top of the cycling 0..99), never a low one
    expect(Math.min(...ps.map((p) => p.popularity))).toBeGreaterThanOrEqual(90);
    const manifest = JSON.parse(readFileSync(join(dir, 'A/puzzles.manifest.json'), 'utf8'));
    expect(Object.values(manifest.per_bucket).every((n) => n === 10)).toBe(true);
    expect(manifest.slice.selection).toMatch(/best-per-bucket/);
    // identical bytes for the compressed file too (same Node build)
    expect(readFileSync(join(dir, 'A/puzzles.ndjson.bin')).equals(readFileSync(join(dir, 'B/puzzles.ndjson.bin')))).toBe(true);
  });

  it('pin: records the input SHA-256 and --strict-pin refuses a missing or different pin / row count', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gmf-pin-'));
    const sha = createHash('sha256').update(readFileSync(FIXTURE)).digest('hex');
    const ok = { dump_date: '2026-11-11', source_url: null, input_sha256: sha, expected_rows: 10 };
    const r = await buildPuzzlePack({ input: FIXTURE, bundleDir: join(dir, 'ok'), pin: ok, strictPin: true });
    expect(r.manifest!.source.dump_date).toBe('2026-11-11');
    await expect(buildPuzzlePack({ input: FIXTURE, bundleDir: join(dir, 'a'), pin: { ...ok, input_sha256: null }, strictPin: true })).rejects.toThrow(/no input_sha256 yet/);
    await expect(buildPuzzlePack({ input: FIXTURE, bundleDir: join(dir, 'b'), pin: { ...ok, input_sha256: 'f'.repeat(64) }, strictPin: true })).rejects.toThrow(/!= pinned/);
    await expect(buildPuzzlePack({ input: FIXTURE, bundleDir: join(dir, 'c'), pin: { ...ok, expected_rows: 11 }, strictPin: true })).rejects.toThrow(/pin expects 11/);
    await expect(buildPuzzlePack({ input: FIXTURE, bundleDir: join(dir, 'd'), strictPin: true })).rejects.toThrow(/needs a pin/);
    expect(existsSync(join(dir, 'b/puzzles.manifest.json'))).toBe(false); // nothing written on a failed pin
    // non-strict never fails on a pin
    await buildPuzzlePack({ input: FIXTURE, bundleDir: join(dir, 'e'), pin: { ...ok, input_sha256: 'f'.repeat(64) } });
  });

  it('compares checksums case-insensitively and requires a lowercase source pin before publishing optional packs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gmf-case-'));
    const sha = createHash('sha256').update(readFileSync(FIXTURE)).digest('hex');
    const ok = { dump_date: '2026-11-11', source_url: null, expected_rows: 10 };
    await buildPuzzlePack({ input: FIXTURE, bundleDir: join(dir, 'up'), pin: { ...ok, input_sha256: sha.toUpperCase() }, strictPin: true });
    await buildPuzzlePack({ input: FIXTURE, bundleDir: join(dir, 'lo'), pin: { ...ok, input_sha256: sha }, strictPin: true });
    const mixed = sha.slice(0, 32).toUpperCase() + sha.slice(32);
    await buildPuzzlePack({ input: FIXTURE, bundleDir: join(dir, 'mix'), pin: { ...ok, input_sha256: mixed }, strictPin: true });
    await expect(buildPuzzlePack({ input: FIXTURE, bundleDir: join(dir, 'bad'), pin: { ...ok, input_sha256: 'F'.repeat(64) }, strictPin: true })).rejects.toThrow(/!= pinned/);
    const wf = readFileSync(join(REPO_ROOT, '.github/workflows/puzzle-packs.yml'), 'utf8');
    expect(wf).toContain('"$pin" =~ ^[0-9a-f]{64}$');
    expect(wf).not.toMatch(/\^\[0-9a-fA-F\]\{64\}\$/);
    expect(wf).toContain('--strict-pin');
    expect(wf).not.toContain('--latest');
  });

  it('--require-count fails an empty/truncated pack', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gmf-req-'));
    await expect(buildPuzzlePack({ input: FIXTURE, bundleDir: dir, requireCount: 6 })).rejects.toThrow(/5 puzzles < required 6/);
  });

  it('the committed fixture pack is internally consistent and reproducible from puzzles_sample.csv', async () => {
    const m = JSON.parse(readFileSync(join(FIXTURE_PACK, 'puzzles.manifest.json'), 'utf8'));
    const gz = readFileSync(join(FIXTURE_PACK, 'puzzles.ndjson.gz'));
    expect(m.files[0].sha256).toBe(createHash('sha256').update(gz).digest('hex'));
    expect(m.files[0].bytes).toBe(gz.length);
    expect(m.counts.puzzles).toBe(gunzipText(gz).trim().split('\n').length);
    const dir = mkdtempSync(join(tmpdir(), 'gmf-repro-'));
    await buildPuzzlePack({ input: FIXTURE, bundleDir: dir });
    expect(gunzipText(readFileSync(join(dir, 'puzzles.ndjson.bin')))).toBe(gunzipText(gz));
  });
});
