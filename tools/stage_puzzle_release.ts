import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { BUNDLE_MANIFEST, BUNDLE_NDJSON } from './build_puzzle_pack.ts';
import { decodePuzzle, type PuzzlePackManifest } from './lib/puzzlePackFormat.ts';

const BANDS = [
  { min: 400, max: 1199, title: 'Starter tactics' },
  { min: 1200, max: 1799, title: 'Club tactics' },
  { min: 1800, max: 2399, title: 'Advanced tactics' },
  { min: 2400, max: 2999, title: 'Expert tactics' },
] as const;
const SHARD_ROWS = 8_000;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const jsonBytes = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
type ShardDescriptor = { manifestBytes: number; manifestSha256: string; bytes: number; sha256: string; puzzles: number };

/** Split the existing legality-checked builder output into bounded optional release assets. */
export function stagePuzzleRelease(bundleDir: string, outputDir: string) {
  const sourceBytes = readFileSync(join(bundleDir, BUNDLE_MANIFEST));
  const source = JSON.parse(sourceBytes.toString('utf8')) as PuzzlePackManifest;
  const original = source.files.find((file) => file.role === 'ndjson-gz' && file.path === BUNDLE_NDJSON);
  const input = readFileSync(join(bundleDir, BUNDLE_NDJSON));
  if (!original || original.bytes !== input.length || original.sha256 !== digest(input)) throw new Error('Builder pack hash or byte count does not match.');
  const rows = gunzipSync(input, { maxOutputLength: 80 * 1024 * 1024 }).toString('utf8').trimEnd().split('\n')
    .map((line) => ({ line, puzzle: decodePuzzle(line) }));
  if (rows.length !== source.counts.puzzles || new Set(rows.map(({ puzzle }) => puzzle.puzzle_id)).size !== rows.length) {
    throw new Error('Builder pack contains missing or duplicate puzzles.');
  }
  if (rows.some(({ puzzle }) => !BANDS.some(({ min, max }) => puzzle.rating >= min && puzzle.rating <= max))) {
    throw new Error('Builder pack contains a puzzle outside the published rating bands.');
  }
  mkdirSync(outputDir, { recursive: true });
  const releaseId = digest(sourceBytes).slice(0, 12);
  const packs = BANDS.flatMap(({ min, max, title }) => {
    const selected = rows.filter(({ puzzle }) => puzzle.rating >= min && puzzle.rating <= max);
    if (!selected.length) return [];
    const id = `tactics-${min}-${max}-${releaseId}`;
    const shards: ShardDescriptor[] = [];
    for (let offset = 0; offset < selected.length; offset += SHARD_ROWS) {
      const subset = selected.slice(offset, offset + SHARD_ROWS);
      const packId = `${id}-${String(shards.length + 1).padStart(3, '0')}`;
      const compressed = gzipSync(`${subset.map(({ line }) => line).join('\n')}\n`, { level: 9 });
      if (compressed.length > 2 * 1024 * 1024) throw new Error(`Pack shard exceeds the app's download limit (${packId}).`);
      const file = { path: `${packId}.ndjson.gz`, role: 'ndjson-gz' as const, bytes: compressed.length, sha256: digest(compressed) };
      const perBucket: Record<string, number> = {};
      for (const { puzzle } of subset) {
        const key = String(Math.floor(puzzle.rating / source.slice.bucket) * source.slice.bucket);
        perBucket[key] = (perBucket[key] ?? 0) + 1;
      }
      const ratings = subset.map(({ puzzle }) => puzzle.rating);
      const manifest = jsonBytes({ ...source, pack_id: packId, files: [file], rating: { min: Math.min(...ratings), max: Math.max(...ratings) },
        slice: { ...source.slice, min_rating: min, max_rating: max }, per_bucket: perBucket,
        counts: { puzzles: subset.length, theme_rows: subset.reduce((n, { puzzle }) => n + puzzle.themes.length, 0),
          opening_rows: subset.reduce((n, { puzzle }) => n + puzzle.opening_tags.length, 0) } } satisfies PuzzlePackManifest);
      if (manifest.length > 16 * 1024) throw new Error(`Pack manifest exceeds the app's download limit (${packId}).`);
      writeFileSync(join(outputDir, file.path), compressed);
      writeFileSync(join(outputDir, `${packId}.manifest.json`), manifest);
      shards.push({ manifestBytes: manifest.length, manifestSha256: digest(manifest), bytes: file.bytes, sha256: file.sha256, puzzles: subset.length });
    }
    return [{ id, title, rating: { min, max }, shards }];
  });
  const catalog = { schema: 'chess-boy-puzzle-pack-catalog/1', packs };
  writeFileSync(join(outputDir, 'puzzle-packs.catalog.json'), jsonBytes(catalog));
  return catalog;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [bundleDir, outputDir] = process.argv.slice(2);
  if (!bundleDir || !outputDir) throw new Error('Provide the compiled source pack directory and an asset output directory.');
  const catalog = stagePuzzleRelease(bundleDir, outputDir);
  console.log(`Staged ${catalog.packs.length} rating-sliced packs.`);
}
