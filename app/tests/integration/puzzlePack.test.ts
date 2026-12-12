// C-3: app-side first-run puzzle-pack importer against the committed fixture pack.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createAssetPackSource, decodePuzzle, importBundledPuzzlePack, importPuzzlePack, validateManifest, type PackSource,
} from '../../src/data/puzzlePack';
import { importPuzzlePack as referenceImport } from '../../../tools/lib/puzzlePackImport.ts';
import { decodePuzzle as referenceDecode } from '../../../tools/lib/puzzlePackFormat.ts';
import { freshDb } from '../shared/testDb';

const dir = fileURLToPath(new URL('../tools/fixtures/pack/', import.meta.url));
const manifestText = readFileSync(`${dir}puzzles.manifest.json`, 'utf8');
const manifest = JSON.parse(manifestText);
const gz = new Uint8Array(readFileSync(`${dir}puzzles.ndjson.gz`));

function source(files: Record<string, Uint8Array | string | undefined>): PackSource & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    async readText(p) { reads.push(p); const v = files[p]; return v === undefined ? null : typeof v === 'string' ? v : new TextDecoder().decode(v); },
    async readBytes(p) { reads.push(p); const v = files[p]; return v === undefined ? null : typeof v === 'string' ? new TextEncoder().encode(v) : v; },
  };
}
const count = async (db: Awaited<ReturnType<typeof freshDb>>, t: string) => Number((await db.get<{ c: number }>(`SELECT COUNT(*) c FROM ${t}`))!.c);

describe('puzzle pack import (app)', () => {
  it('imports the fixture pack, reports progress and records the marker row', async () => {
    const db = await freshDb();
    const progress: Array<[number, number]> = [];
    const r = await importPuzzlePack(db, manifest, gz, { batchRows: 2, nowIso: () => '2026-11-29T00:00:00.000Z', onProgress: (a, b) => progress.push([a, b]) });
    expect(r).toEqual({ status: 'IMPORTED', puzzles: 5, packId: manifest.pack_id });
    expect(progress).toEqual([[2, 5], [5, 5]]); // progress is throttled: first batch, then every 8th, then done
    expect(await count(db, 'puzzles')).toBe(5);
    expect(await count(db, 'puzzle_themes')).toBe(manifest.counts.theme_rows);
    expect(await count(db, 'puzzle_openings')).toBe(manifest.counts.opening_rows);
    expect(await count(db, "audit_log WHERE event = 'PUZZLE_PACK_IMPORTED'")).toBe(1);
  });

  it('produces exactly the same rows as the tested reference importer in tools/', async () => {
    const a = await freshDb(); const b = await freshDb();
    await importPuzzlePack(a, manifest, gz);
    await referenceImport(b, manifest, gz);
    for (const t of ['puzzles', 'puzzle_themes', 'puzzle_openings']) {
      const q = `SELECT * FROM ${t} ORDER BY 1, 2`;
      expect(await a.all(q)).toEqual(await b.all(q));
    }
    const line = '["x1","8/8/8/8/8/8/8/K6k w - - 0 1","a1a2 h1h2","1500",1,2,3,"t1 t2","o1",""]';
    expect(() => decodePuzzle(line)).toThrow(/numbers/); expect(() => referenceDecode(line)).toThrow(/numbers/);
    const ok = '["x1","8/8/8/8/8/8/8/K6k w - - 0 1","a1a2 h1h2",1500,1,2,3,"t1 t2","o1",""]';
    expect(decodePuzzle(ok)).toEqual(referenceDecode(ok));
  });

  it('first-run entry: reads manifest then the file, skips an already-imported pack without reading the big file', async () => {
    const db = await freshDb();
    const src = source({ 'packs/puzzles.manifest.json': manifestText, 'packs/puzzles.ndjson.gz': gz });
    expect((await importBundledPuzzlePack(db, src)).status).toBe('IMPORTED');
    expect(src.reads).toEqual(['packs/puzzles.manifest.json', 'packs/puzzles.ndjson.gz']);
    const again = source({ 'packs/puzzles.manifest.json': manifestText, 'packs/puzzles.ndjson.gz': gz });
    expect(await importBundledPuzzlePack(db, again)).toMatchObject({ status: 'ALREADY_IMPORTED', puzzles: 5 });
    expect(again.reads).toEqual(['packs/puzzles.manifest.json']);
    expect(await count(db, 'puzzles')).toBe(5);
  });

  it('tolerates a missing manifest and an HTML fallback page (no pack shipped)', async () => {
    const db = await freshDb();
    expect(await importBundledPuzzlePack(db, source({}))).toEqual({ status: 'NO_PACK', puzzles: 0, packId: null });
    expect((await importBundledPuzzlePack(db, source({ 'packs/puzzles.manifest.json': '<!doctype html><html></html>' }))).status).toBe('NO_PACK');
    expect(await count(db, 'puzzles')).toBe(0);
  });

  it('a shipped but broken pack fails loudly and writes nothing (missing file, tampered bytes, wrong count)', async () => {
    const db = await freshDb();
    await expect(importBundledPuzzlePack(db, source({ 'packs/puzzles.manifest.json': manifestText }))).rejects.toThrow(/missing from the app/);
    const bad = gz.slice(); bad[bad.length - 12] = bad[bad.length - 12]! ^ 0xff;
    await expect(importPuzzlePack(db, manifest, bad)).rejects.toThrow(/SHA-256 mismatch/);
    await expect(importPuzzlePack(db, { ...manifest, counts: { ...manifest.counts, puzzles: 6 } }, gz)).rejects.toThrow(/manifest says 6/);
    expect(await count(db, 'puzzles')).toBe(0);
    expect(await count(db, 'audit_log WHERE event = \'PUZZLE_PACK_IMPORTED\'')).toBe(0);
  });

  it('an interrupted import leaves no marker and the next start completes it without duplicates', async () => {
    const db = await freshDb();
    await expect(importPuzzlePack(db, manifest, gz, { batchRows: 2, onProgress: (n) => { if (n >= 2) throw new Error('killed'); } })).rejects.toThrow('killed');
    expect(await count(db, 'puzzles')).toBe(2);
    expect(await count(db, "audit_log WHERE event = 'PUZZLE_PACK_IMPORTED'")).toBe(0);
    expect((await importPuzzlePack(db, manifest, gz, { batchRows: 2 })).status).toBe('IMPORTED');
    expect(await count(db, 'puzzles')).toBe(5);
    expect(await count(db, 'puzzle_themes')).toBe(manifest.counts.theme_rows);
  });

  it('does not wrap the import in a transaction (a concurrent chess-move write must never be swallowed)', async () => {
    const db = await freshDb();
    let tx = 0;
    const spy = { ...db, transaction: async <T,>(fn: Parameters<typeof db.transaction<T>>[0]) => { tx++; return db.transaction(fn); } };
    await importPuzzlePack(spy, manifest, gz);
    expect(tx).toBe(0);
  });

  it('validates the manifest (format, schema version, file entry, path traversal)', () => {
    expect(() => validateManifest({ ...manifest, format: 'other' })).toThrow(/unsupported format/);
    expect(() => validateManifest({ ...manifest, schema_version_required: 9 })).toThrow(/schema version/);
    expect(() => validateManifest({ ...manifest, files: [{ ...manifest.files[0], path: '../x.gz' }] })).toThrow(/ndjson-gz/);
    expect(validateManifest(manifest).pack_id).toBe(manifest.pack_id);
  });

  it('asset source: plain fetch of the app\'s own relative URLs; non-OK / throwing fetch / missing = null', async () => {
    const calls: string[] = [];
    const fetchFn = (async (u: string) => {
      calls.push(u);
      if (u.endsWith('manifest.json')) return new Response(manifestText, { status: 200 });
      if (u.endsWith('boom')) throw new Error('offline');
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
    const s = createAssetPackSource({ base: '/', fetchFn });
    expect(await s.readText('packs/puzzles.manifest.json')).toBe(manifestText);
    expect(await s.readText('packs/missing')).toBeNull();
    expect(await s.readBytes('packs/boom')).toBeNull();
    expect(calls.every((c) => c.startsWith('/packs/'))).toBe(true);
    expect(calls.every((c) => !/^[a-z]+:/i.test(c))).toBe(true); // never an absolute / remote URL
  });
});
