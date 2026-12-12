import { seedCompactPuzzleBank } from '../../src/data/compactPuzzleBank';
import { gradePuzzleLine, puzzleStart, selectSetPuzzles, type PuzzleRow } from '../../src/domain/woodpecker';
import { freshDb } from '../shared/testDb';
import { insertPuzzle } from '../training/helpers';

it('seeds each real puzzle once, preserves an imported ID, and opens a rating-matched repeat set', async () => {
  const db = await freshDb();
  try {
    await insertPuzzle(db, { id: '00OPi', rating: 601, themes: ['mateIn1'] });
    await seedCompactPuzzleBank(db);
    await seedCompactPuzzleBank(db);
    expect(await db.get('SELECT COUNT(*) AS count FROM puzzles')).toEqual({ count: 700 });
    expect(await db.get('SELECT setup_plies, rating, rating_deviation FROM puzzles WHERE puzzle_id = ?', ['00OPi']))
      .toEqual({ setup_plies: 1, rating: 601, rating_deviation: 80 });
    const row = (await db.get<PuzzleRow>('SELECT * FROM puzzles WHERE setup_plies = 0 ORDER BY puzzle_id LIMIT 1'))!;
    const puzzle = puzzleStart(row);
    expect(puzzle.fen).toBe(row.fen);
    expect(gradePuzzleLine(row.fen, puzzle.solution, puzzle.solution, row.setup_plies)).toMatchObject({ correct: true });
    expect(await db.get('SELECT 1 FROM puzzle_themes WHERE puzzle_id = ?', [row.puzzle_id])).toBeDefined();
    const set = await selectSetPuzzles(db, { title: 'Compact bank', puzzleRating: 1600, size: 300 });
    expect(new Set(set.ids).size).toBe(300);
  } finally { await db.close(); }
});
