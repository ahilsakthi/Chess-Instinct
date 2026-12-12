import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { iteratePackPuzzles } from '../../src/data/puzzlePack';

const line = '["x1","8/8/8/8/8/8/8/K6k w - - 0 1","a1a2 h1h2",1500,1,2,3,"fork","",""]';
it('yields a row before parsing a malformed tail rather than accumulating the full pack', async () => {
  const rows = iteratePackPuzzles(gzipSync(`${line}\nnot-json\n`));
  expect((await rows.next()).value).toMatchObject({ puzzle_id: 'x1' });
  await expect(rows.next()).rejects.toThrow();
});
it('bounds a decompressed line even when gzip expands a tiny input enormously', async () => {
  const rows = iteratePackPuzzles(gzipSync('x'.repeat(1024 * 1024 + 1)));
  await expect(rows.next()).rejects.toThrow(/line.*large/i);
});
it('streams through the older-WebView pako fallback', async () => {
  vi.stubGlobal('DecompressionStream', undefined);
  try {
    const rows = [];
    for await (const row of iteratePackPuzzles(gzipSync(`${line}\n`))) rows.push(row.puzzle_id);
    expect(rows).toEqual(['x1']);
  } finally { vi.unstubAllGlobals(); }
});
