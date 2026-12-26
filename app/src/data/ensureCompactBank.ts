import type { Db } from '../shared/platform';

declare const __COMPACT_IDS__: readonly string[];

// Returning players need only the IDs to prove the bundled rows are present.
// The full seeder rechecks inside its normal path and preserves imported rows.
export async function seedCompactPuzzleBank(db: Db, ids = typeof __COMPACT_IDS__ === 'undefined' ? undefined : __COMPACT_IDS__): Promise<void> {
  if (ids?.length) {
    const row = await db.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM puzzles WHERE puzzle_id IN (SELECT value FROM json_each(?))',
      [JSON.stringify(ids)],
    );
    if (row?.count === ids.length) return;
  }
  await (await import('./compactPuzzleBank')).seedCompactPuzzleBank(db);
}
