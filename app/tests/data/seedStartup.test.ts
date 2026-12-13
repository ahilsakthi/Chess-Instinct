import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { seedContent, type SeedBundle } from '../../src/data/seedContent';
import { freshDb } from '../shared/testDb';

const loadBundle = vi.hoisted(() => vi.fn());
vi.mock('../../src/generated/content.json', async (original) => {
  loadBundle();
  return original();
});

it('skips the content module on a matching install but reloads it when published rows are missing', async () => {
  const bundle = JSON.parse(readFileSync(new URL('../../src/generated/content.json', import.meta.url), 'utf8')) as SeedBundle;
  const db = await freshDb();
  try {
    const first = await seedContent(db, { bundle });
    const { generatedAt, contentItems, published, unpublished } = first;
    vi.stubGlobal('__SEED_SUMMARY__', { generatedAt, contentItems, published, unpublished });
    expect(await seedContent(db)).toEqual({ ...first, skippedUnchanged: true });
    expect(loadBundle).not.toHaveBeenCalled();
    await db.run('UPDATE content_items SET published = 0 WHERE published = 1');
    expect((await seedContent(db)).skippedUnchanged).toBe(false);
    expect(loadBundle).toHaveBeenCalledTimes(1);
    expect((await seedContent(db)).skippedUnchanged).toBe(true);
    expect((await seedContent(db, { force: true })).skippedUnchanged).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await db.close();
  }
});
