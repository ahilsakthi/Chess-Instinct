import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPuzzlePack } from '../../../tools/build_puzzle_pack.ts';
import { stagePuzzleRelease } from '../../../tools/stage_puzzle_release.ts';
import { createOptionalPuzzlePacks } from '../../src/data/optionalPuzzlePacks';
import { freshDb } from '../shared/testDb';

it('produces the files the actual app can discover, verify, install and reopen', async () => {
  const base = mkdtempSync(join(tmpdir(), 'chess-boy-pack-release-'));
  const compiled = join(base, 'compiled');
  const staged = join(base, 'staged');
  const input = fileURLToPath(new URL('./fixtures/puzzles_sample.csv', import.meta.url));
  const report = await buildPuzzlePack({ input, bundleDir: compiled, minRating: 400, maxRating: 2999 });
  const catalog = stagePuzzleRelease(compiled, staged);
  expect(catalog.packs.length).toBeGreaterThan(1);
  const db = await freshDb();
  try {
    const loader = createOptionalPuzzlePacks(db, {
      async readAsset(url, maxBytes) {
        const buffer = readFileSync(join(staged, basename(new URL(url).pathname)));
        expect(buffer.length).toBeLessThanOrEqual(maxBytes);
        return { bytes: new Uint8Array(buffer), finalUrl: url };
      },
    });
    const offers = await loader.list();
    expect(offers).toHaveLength(catalog.packs.length);
    for (const item of offers) await loader.install(item.id, item.revision);
    expect(await db.get('SELECT COUNT(*) AS count FROM puzzles WHERE setup_plies = 1')).toEqual({ count: report.rows_written });
    expect((await loader.list()).every((offer) => offer.installed)).toBe(true);
  } finally { await db.close(); }
});
