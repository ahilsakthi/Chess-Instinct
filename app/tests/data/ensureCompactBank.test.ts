import { expect, it, vi } from 'vitest';
import { seedCompactPuzzleBank } from '../../src/data/ensureCompactBank';
import { freshDb } from '../shared/testDb';

const seed = vi.hoisted(() => vi.fn());
vi.mock('../../src/data/compactPuzzleBank', () => ({ seedCompactPuzzleBank: seed }));

it('skips the catalogue only when every requested ID exists', async () => {
  const db = await freshDb();
  try {
    await db.run("CREATE TEMP TABLE puzzles (puzzle_id TEXT PRIMARY KEY)");
    await db.run("INSERT INTO puzzles VALUES ('a'),('b')");
    await seedCompactPuzzleBank(db, ['b','a']);
    expect(seed).not.toHaveBeenCalled();
    await seedCompactPuzzleBank(db, ['a','c']);
    expect(seed).toHaveBeenCalledWith(db);
  } finally { await db.close(); }
});
