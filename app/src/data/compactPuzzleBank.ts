import curated from '../../../content/learn/practice.json';
import type { Db } from '../shared/platform';

// The curated source intentionally omits these three statistics. Legacy columns are NOT NULL and
// referenced by old pack backups, so preserve an explicit out-of-domain missing-value marker.
const STATISTIC_NOT_AVAILABLE = -1;
const ROW_BATCH = 80;

const puzzles = curated.puzzles.map((puzzle) => ({
  id: puzzle.id.replace(/^lichess-/, ''),
  fen: puzzle.fen,
  moves: JSON.stringify(puzzle.solutionUci),
  rating: puzzle.rating,
  themes: JSON.stringify(puzzle.verification.sourceThemes),
  themeNames: new Set(puzzle.verification.sourceThemes),
  gameUrl: puzzle.source.split('; ')[1] ?? null,
}));
const puzzleIds = JSON.stringify(puzzles.map((puzzle) => puzzle.id));
const byId = new Map(puzzles.map((puzzle) => [puzzle.id, puzzle]));

/** Only exact, unmodified catalog rows may be ignored when comparing two accounts' progress. */
export function isCompactCatalogRow(row: Record<string, unknown>): boolean {
  if (row.setup_plies !== 0 || typeof row.puzzle_id !== 'string') return false;
  const source = byId.get(row.puzzle_id);
  return !!source && row.fen === source.fen && row.moves_uci === source.moves && row.rating === source.rating &&
    row.themes === source.themes && row.opening_tags === '[]' && row.game_url === source.gameUrl &&
    row.rating_deviation === STATISTIC_NOT_AVAILABLE && row.popularity === STATISTIC_NOT_AVAILABLE && row.nb_plays === STATISTIC_NOT_AVAILABLE;
}

export function isCompactCatalogTheme(id: string, theme: unknown): boolean {
  return typeof theme === 'string' && (byId.get(id)?.themeNames.has(theme) ?? false);
}

/** Add verified source puzzles without replacing imported rows that already use the same Lichess ID. */
export async function seedCompactPuzzleBank(db: Db): Promise<void> {
  const have = await db.get<{ count: number }>(
    'SELECT COUNT(*) AS count FROM puzzles WHERE puzzle_id IN (SELECT value FROM json_each(?))', [puzzleIds],
  );
  if (have?.count === puzzles.length) return;
  await db.transaction(async (tx) => {
    for (let offset = 0; offset < puzzles.length; offset += ROW_BATCH) {
      const batch = puzzles.slice(offset, offset + ROW_BATCH);
      await tx.run(
        `INSERT INTO puzzles (puzzle_id, fen, moves_uci, rating, rating_deviation, popularity, nb_plays, themes, game_url, setup_plies)
         VALUES ${batch.map(() => '(?,?,?,?,?,?,?,?,?,0)').join(',')}
         ON CONFLICT(puzzle_id) DO NOTHING`,
        batch.flatMap((puzzle) => [puzzle.id, puzzle.fen, puzzle.moves, puzzle.rating, STATISTIC_NOT_AVAILABLE,
          STATISTIC_NOT_AVAILABLE, STATISTIC_NOT_AVAILABLE, puzzle.themes, puzzle.gameUrl]),
      );
    }
    await tx.run(`INSERT OR IGNORE INTO puzzle_themes (puzzle_id, theme)
      SELECT p.puzzle_id, t.value FROM puzzles p, json_each(p.themes) t WHERE p.setup_plies = 0`);
  });
}
