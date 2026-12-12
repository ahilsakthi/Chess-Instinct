import { expect,it } from 'vitest';
import { freshDb } from '../shared/testDb';

it('uses the additive reverse-lookup and expiry indexes for the actual history queries',async () => {
  const db=await freshDb();
  try {
    for (const [sql,index,params] of [
      ['SELECT id FROM audit_log WHERE event=? AND created_at>=?','idx_audit_event_time',['X','2026-01-01']],
      ['SELECT id FROM repertoire_nodes WHERE parent_id=?','idx_rep_nodes_parent',['p']],
      ['SELECT theme FROM puzzle_themes WHERE puzzle_id=?','idx_puzzle_themes_puzzle',['p']],
      ['SELECT opening_tag FROM puzzle_openings WHERE puzzle_id=?','idx_puzzle_openings_puzzle',['p']],
      ['SELECT id FROM game_interruptions WHERE game_id=?','idx_interruptions_game',['g']],
      ['SELECT id FROM woodpecker_attempts WHERE attempted_at>=?','idx_woodpecker_attempts_time',['2026-01-01']],
      ['SELECT cache_key FROM explorer_cache WHERE expires_at<=? ORDER BY expires_at LIMIT 500','idx_explorer_cache_expiry',['2026-01-01']],
    ] as const) expect(JSON.stringify(await db.all(`EXPLAIN QUERY PLAN ${sql}`,[...params]))).toContain(index);
  } finally { await db.close(); }
});
