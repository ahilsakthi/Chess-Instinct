import type { Db } from '../shared/platform';

/** Expiry already defines freshness; no arbitrary age/size retention policy is introduced.500 bounds startup work. */
export async function pruneExpiredExplorerCache(db: Db, nowIso: string, maxRows = 500): Promise<number> {
  if (!Number.isFinite(Date.parse(nowIso)) || !Number.isInteger(maxRows) || maxRows < 1 || maxRows > 5000) throw new Error('Invalid cache cleanup boundary');
  const result = await db.run('DELETE FROM explorer_cache WHERE cache_key IN (SELECT cache_key FROM explorer_cache WHERE expires_at<=? ORDER BY expires_at LIMIT ?)', [nowIso, maxRows]);
  return result.changes;
}
