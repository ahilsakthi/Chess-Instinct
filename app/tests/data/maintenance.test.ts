import { expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { pruneExpiredExplorerCache } from '../../src/data/maintenance';

it('prunes only already-expired cached responses, in a bounded startup batch', async () => {
  const db = await freshDb();
  try {
    for (const [key, expires] of [['old1','2026-12-01T00:00:00Z'],['old2','2026-12-02T00:00:00Z'],['fresh','2026-12-20T00:00:00Z']]) await db.run("INSERT INTO explorer_cache(cache_key,db,response_json,expires_at) VALUES(?,'masters','{}',?)", [key!,expires!]);
    expect(await pruneExpiredExplorerCache(db, '2026-12-10T00:00:00Z', 1)).toBe(1);
    expect(await db.get('SELECT COUNT(*) c FROM explorer_cache')).toEqual({ c: 2 });
    expect(await pruneExpiredExplorerCache(db, '2026-12-10T00:00:00Z')).toBe(1);
    expect(await db.get('SELECT cache_key FROM explorer_cache')).toEqual({ cache_key: 'fresh' });
  } finally { await db.close(); }
});
