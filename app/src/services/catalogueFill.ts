import type { Db } from '../shared/platform';
import type { CloudRow } from '../shared/types';
import type { PuzzleCatalogue } from './essentialSnapshot';

const fields = {
  puzzles: ['puzzle_id', 'fen', 'moves_uci', 'rating', 'rating_deviation', 'popularity', 'nb_plays', 'themes', 'opening_tags', 'game_url', 'setup_plies'],
  puzzle_themes: ['puzzle_id', 'theme'],
  puzzle_openings: ['puzzle_id', 'opening_tag'],
};
const yieldUi = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

async function insert(tx: Db, table: keyof PuzzleCatalogue, rows: CloudRow[]): Promise<void> {
  const cols = fields[table];
  // Leave room below Android SQLite's legacy 999-parameter limit.
  const size = Math.floor(900 / cols.length);
  const tuple = '(' + cols.map(() => '?').join(',') + ')';
  for (let i = 0; i < rows.length; i += size) {
    const page = rows.slice(i, i + size);
    const values = page.flatMap(row => {
      if (Object.keys(row).some(key => !cols.includes(key))) throw new Error('Unknown catalogue column');
      const normalized: CloudRow = { opening_tags: '[]', setup_plies: 1, game_url: null, ...row };
      return cols.map(key => normalized[key]);
    });
    await tx.run('INSERT INTO ' + table + ' (' + cols.join(',') + ') VALUES ' + page.map(() => tuple).join(','), values);
  }
}

function puzzleId(row: CloudRow): string {
  if (typeof row.puzzle_id !== 'string' || !row.puzzle_id) throw new Error('Invalid catalogue puzzle ID');
  return row.puzzle_id;
}

/** Each puzzle and its tags commit together. A resumed fill leaves existing local groups untouched. */
export async function fillCatalogue(db: Db, catalogue: PuzzleCatalogue, guard: (tx: Db) => Promise<void>): Promise<void> {
  const groups = new Map<string, { puzzle: CloudRow; puzzle_themes: CloudRow[]; puzzle_openings: CloudRow[] }>();
  let indexed = 0;
  for (const puzzle of catalogue.puzzles) {
    const id = puzzleId(puzzle);
    if (groups.has(id)) throw new Error('Duplicate catalogue puzzle');
    groups.set(id, { puzzle, puzzle_themes: [], puzzle_openings: [] });
    if (++indexed % 4096 === 0) await yieldUi();
  }
  for (const table of ['puzzle_themes', 'puzzle_openings'] as const) {
    for (const row of catalogue[table]) {
      const group = groups.get(puzzleId(row));
      if (!group) throw new Error('Orphan catalogue tag');
      group[table].push(row);
      if (++indexed % 4096 === 0) await yieldUi();
    }
  }
  const ids = Array.from(groups.keys());
  // Bound each transaction to two puzzle inserts, yielding to gameplay between commits.
  for (let i = 0; i < ids.length; i += 160) {
    await yieldUi();
    await db.transaction(async tx => {
      await guard(tx);
      const page = ids.slice(i, i + 160);
      const existing = await tx.all<{ puzzle_id: string }>('SELECT puzzle_id FROM puzzles WHERE puzzle_id IN (' + page.map(() => '?').join(',') + ')', page);
      const local = new Set(existing.map(row => row.puzzle_id));
      const pending = page.filter(id => !local.has(id)).map(id => groups.get(id)!);
      await insert(tx, 'puzzles', pending.map(group => group.puzzle));
      await insert(tx, 'puzzle_themes', pending.flatMap(group => group.puzzle_themes));
      await insert(tx, 'puzzle_openings', pending.flatMap(group => group.puzzle_openings));
    });
  }
}
