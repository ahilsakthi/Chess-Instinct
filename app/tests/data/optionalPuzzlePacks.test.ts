import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createOptionalPuzzlePacks, type OptionalPuzzlePackReader } from '../../src/data/optionalPuzzlePacks';
import { MANIFEST_SCHEMA, PACK_FORMAT, sha256Hex, type PuzzlePackManifest } from '../../src/data/puzzlePack';
import { createSet, startSet, submitPuzzleAttempt } from '../../src/domain/woodpecker';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertPuzzles, MATE_FEN, MATE_MOVES, seqIds } from '../training/helpers';

const BASE = 'https://github.com/ahilsakthi/Chess-Instinct/releases/download/puzzle-packs/';
const CATALOG = 'puzzle-packs.catalog.json';
const CDN = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/fixture?expires=soon';
const ID = 'practice-plus';
const rating = { min: 1500, max: 1900 };
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const row = (id: string, rated = 1600) => [id, MATE_FEN, MATE_MOVES.join(' '), rated, 80, 90, 1000, 'mateIn1', 'C20', ''];

async function fixture(rows: unknown[][][], updateManifest?: (manifest: PuzzlePackManifest, index: number) => PuzzlePackManifest) {
  const data = new Map<string, Uint8Array>();
  const shards = await Promise.all(rows.map(async (lines, index) => {
    const name = `${ID}-${String(index + 1).padStart(3, '0')}`;
    const binary = `${name}.ndjson.gz`;
    const bytes = new Uint8Array(gzipSync(lines.map((line) => JSON.stringify(line)).join('\n') + '\n'));
    const sha256 = await sha256Hex(bytes);
    data.set(binary, bytes);
    const canonical: PuzzlePackManifest = {
      schema: MANIFEST_SCHEMA, format: PACK_FORMAT, schema_version_required: 1, pack_id: name,
      generated_at: '2026-12-11T00:00:00.000Z', source: { dump_date: '2026-12-02' }, rating,
      counts: { puzzles: lines.length, theme_rows: lines.length, opening_rows: lines.length },
      files: [{ path: binary, role: 'ndjson-gz', sha256, bytes: bytes.length }],
    };
    const manifest = encode(updateManifest?.(canonical, index) ?? canonical);
    data.set(`${name}.manifest.json`, manifest);
    return { bytes: bytes.length, sha256, puzzles: lines.length, manifestBytes: manifest.length, manifestSha256: await sha256Hex(manifest) };
  }));
  const catalog = { schema: 'chess-boy-puzzle-pack-catalog/1', packs: [{ id: ID, title: 'Practice plus', rating, shards }] };
  data.set(CATALOG, encode(catalog));
  return { catalog, data };
}

function reader(data = new Map<string, Uint8Array>(), redirect = (_name: string, original: string) => original): OptionalPuzzlePackReader & {
  requests: Array<{ name: string; limit: number }>;
} {
  const requests: Array<{ name: string; limit: number }> = [];
  return {
    requests,
    async readAsset(url, limit) {
      expect(url.startsWith(BASE)).toBe(true);
      const name = url.slice(BASE.length);
      requests.push({ name, limit });
      const bytes = data.get(name);
      return bytes ? { bytes, finalUrl: redirect(name, url) } : null;
    },
  };
}

const puzzleCount = async (db: Awaited<ReturnType<typeof freshDb>>) => (await db.get<{ count: number }>('SELECT COUNT(*) AS count FROM puzzles'))!.count;

describe('optional release puzzle packs', () => {
  it('lists only on request and imports exact sequential shards without changing existing puzzles, attempts or a locked set', async () => {
    const db = await freshDb(), time = new FakeTime(), ids = seqIds('optional');
    const locked = await insertPuzzles(db, 300), keep = locked[0]!;
    const setId = await createSet(db, ids, time, { title: 'Existing round', puzzleIds: locked });
    await startSet(db, ids, time, setId);
    await submitPuzzleAttempt(db, ids, time, { puzzleId: keep, mode: 'LADDER', submittedMoves: ['h5f7'], timeSpentMs: 100 });
    const snapshot = () => Promise.all([
      db.all('SELECT * FROM puzzles WHERE puzzle_id=?', [keep]),
      db.all('SELECT * FROM puzzle_attempts'),
      db.all('SELECT * FROM woodpecker_sets'),
      db.all('SELECT * FROM woodpecker_cycles'),
      db.all('SELECT * FROM woodpecker_set_puzzles ORDER BY position'),
    ]);
    const previous = await snapshot();
    const { data } = await fixture([[row(keep, 1790), row('new01')], [row('new02')]]);
    const source = reader(data, (name, url) => name.endsWith('.ndjson.gz') ? CDN : url);
    const packs = createOptionalPuzzlePacks(db, source);
    expect(source.requests).toEqual([]);
    const [offer] = await packs.list();
    expect(offer).toMatchObject({ id: ID, title: 'Practice plus', rating, installed: false, puzzles: 3, revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(source.requests).toEqual([{ name: CATALOG, limit: 128 * 1024 }]);
    const progress: number[][] = [];
    expect(await packs.install(offer!.id, offer!.revision, (a, b) => progress.push([a, b])))
      .toEqual({ status: 'IMPORTED', packId: ID, puzzles: 3 });
    expect(progress.at(-1)).toEqual([3, 3]);
    expect(source.requests.slice(1).map(({ name }) => name)).toEqual([
      CATALOG, `${ID}-001.manifest.json`, `${ID}-002.manifest.json`, `${ID}-001.ndjson.gz`, `${ID}-002.ndjson.gz`,
    ]);
    expect(await puzzleCount(db)).toBe(302);
    expect(await db.all("SELECT puzzle_id,theme FROM puzzle_themes WHERE puzzle_id IN ('new01','new02') ORDER BY puzzle_id"))
      .toEqual([{ puzzle_id: 'new01', theme: 'mateIn1' }, { puzzle_id: 'new02', theme: 'mateIn1' }]);
    expect(await snapshot()).toEqual(previous);
    const reopened = createOptionalPuzzlePacks(db, source);
    expect((await reopened.list())[0]).toMatchObject({ installed: true, revision: offer!.revision });
    source.requests.length = 0;
    expect(await reopened.install(ID, offer!.revision)).toMatchObject({ status: 'ALREADY_IMPORTED' });
    expect(source.requests.map(({ name }) => name)).toEqual([CATALOG]);
  });

  it('offers no packs when the pinned catalog is unpublished and rejects oversized or unsafe catalog responses', async () => {
    const db = await freshDb();
    expect(await createOptionalPuzzlePacks(db, reader()).list()).toEqual([]);
    const { data } = await fixture([[row('ab001')]]);
    for (const url of ['http://release-assets.githubusercontent.com/fixture', 'https://example.com/fixture',
      'https://release-assets.githubusercontent.com.example.com/fixture', 'https://user@release-assets.githubusercontent.com/fixture',
      'https://github.com/other/project/releases/download/puzzle-packs/puzzle-packs.catalog.json']) {
      await expect(createOptionalPuzzlePacks(db, reader(data, () => url)).list()).rejects.toThrow(/redirect/i);
    }
    data.set(CATALOG, new Uint8Array(128 * 1024 + 1));
    await expect(createOptionalPuzzlePacks(db, reader(data)).list()).rejects.toThrow(/size|limit/i);
  });

  it('rejects a changed or unsafe catalog before downloading any manifest or body', async () => {
    const db = await freshDb(), { data, catalog } = await fixture([[row('ab001')]]), source = reader(data);
    const packs = createOptionalPuzzlePacks(db, source);
    const [offer] = await packs.list();
    catalog.packs[0]!.title = 'Changed title';
    data.set(CATALOG, encode(catalog));
    await expect(packs.install(ID, offer!.revision)).rejects.toThrow(/changed/i);
    expect(source.requests.map(({ name }) => name)).toEqual([CATALOG, CATALOG]);
    catalog.packs[0]!.id = '../outside';
    data.set(CATALOG, encode(catalog));
    await expect(packs.list()).rejects.toThrow(/catalog|identifier/i);
    expect(await puzzleCount(db)).toBe(0);
  });

  it('rejects catalog size claims above the cap and gives the transport exact limits for valid assets', async () => {
    const db = await freshDb(), { catalog, data } = await fixture([[row('ab001')]]), source = reader(data);
    const packs = createOptionalPuzzlePacks(db, source);
    const shard = catalog.packs[0]!.shards[0]!, healthySize = shard.bytes;
    shard.bytes = 2 * 1024 * 1024 + 1;
    data.set(CATALOG, encode(catalog));
    await expect(packs.list()).rejects.toThrow(/metadata/i);
    expect(source.requests.map(({ name }) => name)).toEqual([CATALOG]);
    shard.bytes = healthySize;
    data.set(CATALOG, encode(catalog));
    const [offer] = await packs.list();
    const binary = `${ID}-001.ndjson.gz`;
    data.set(binary, data.get(binary)!.slice(0, -1));
    await expect(packs.install(ID, offer!.revision)).rejects.toThrow(/unexpected size/i);
    expect(source.requests.slice(-2)).toEqual([
      { name: `${ID}-001.manifest.json`, limit: shard.manifestBytes }, { name: binary, limit: shard.bytes },
    ]);
    expect(await puzzleCount(db)).toBe(0);
  });

  it('verifies the exact manifest hash, filenames and all manifest envelopes before fetching shards', async () => {
    const db = await freshDb();
    const { data } = await fixture([[row('ab001')], [row('ab002')]], (manifest, index) => index === 1
      ? { ...manifest, files: [{ ...manifest.files[0]!, path: 'wrong.ndjson.gz' }] }
      : manifest);
    const source = reader(data), packs = createOptionalPuzzlePacks(db, source);
    const [offer] = await packs.list();
    await expect(packs.install(ID, offer!.revision)).rejects.toThrow(/manifest|asset/i);
    expect(source.requests.every(({ name }) => !name.endsWith('.ndjson.gz'))).toBe(true);
    expect(await puzzleCount(db)).toBe(0);

    const name = `${ID}-001.manifest.json`;
    const tampered = data.get(name)!.slice();
    tampered[20] = tampered[20]! ^ 1;
    data.set(name, tampered);
    await expect(packs.install(ID, offer!.revision)).rejects.toThrow(/checksum|SHA-256/i);
    expect(await puzzleCount(db)).toBe(0);
  });

  it('retries only the missing shard after a corrupt second body and collapses simultaneous installation taps', async () => {
    const db = await freshDb(), { data } = await fixture([[row('ab001')], [row('ab002')]]);
    const source = reader(data), packs = createOptionalPuzzlePacks(db, source);
    const [offer] = await packs.list();
    const second = `${ID}-002.ndjson.gz`, healthy = data.get(second)!;
    const bad = healthy.slice(); bad[0] = bad[0]! ^ 1;
    data.set(second, bad);
    await expect(packs.install(ID, offer!.revision)).rejects.toThrow(/checksum|SHA-256/i);
    expect(await puzzleCount(db)).toBe(1);
    expect((await packs.list())[0]).toMatchObject({ installed: false });

    data.set(second, healthy);
    source.requests.length = 0;
    expect(await Promise.all([packs.install(ID, offer!.revision), packs.install(ID, offer!.revision)]))
      .toEqual([{ status: 'IMPORTED', puzzles: 2, packId: ID }, { status: 'IMPORTED', puzzles: 2, packId: ID }]);
    expect(source.requests.map(({ name }) => name)).toEqual([CATALOG, `${ID}-002.manifest.json`, second]);
    expect(await puzzleCount(db)).toBe(2);
  });

  it('rejects a checksummed but out-of-slice row without writing any row of that shard', async () => {
    const db = await freshDb(), { data } = await fixture([[row('ab001'), row('ab002', 1100)]]);
    const packs = createOptionalPuzzlePacks(db, reader(data));
    const [offer] = await packs.list();
    await expect(packs.install(ID, offer!.revision)).rejects.toThrow(/rating/i);
    expect(await puzzleCount(db)).toBe(0);
  });

  it('rejects a checksummed but illegal continuation before adding any rows', async () => {
    const bad = row('ab002');
    bad[2] = 'g8f6 a1a8';
    const db = await freshDb(), { data } = await fixture([[row('ab001'), bad]]);
    const packs = createOptionalPuzzlePacks(db, reader(data));
    const [offer] = await packs.list();
    await expect(packs.install(ID, offer!.revision)).rejects.toThrow(/illegal/i);
    expect(await puzzleCount(db)).toBe(0);
  });
});
