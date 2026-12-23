import type { CloudRow, CloudSnapshot } from '../shared/types';

const tables = ['puzzles', 'puzzle_themes', 'puzzle_openings'] as const;
export type PuzzleCatalogue = Record<typeof tables[number], CloudRow[]>;

const puzzleColumns = new Set(['puzzle_id', 'fen', 'moves_uci', 'rating', 'rating_deviation',
  'popularity', 'nb_plays', 'themes', 'opening_tags', 'game_url', 'setup_plies']);

function validPuzzle(row: CloudRow): boolean {
  if (Object.keys(row).some(key => !puzzleColumns.has(key)) || typeof row.fen !== 'string' ||
      !(row.game_url == null || typeof row.game_url === 'string') ||
      ![row.rating, row.rating_deviation, row.popularity, row.nb_plays].every(Number.isSafeInteger)) return false;
  for (const field of [row.moves_uci, row.themes, row.opening_tags]) {
    if (typeof field !== 'string') return false;
    try {
      if (!Array.isArray(JSON.parse(field))) return false;
    } catch { return false; }
  }
  return true;
}

/** Partition a validated restore only. Always retain the original for backup and conflict checks. */
export function splitSnapshot(snapshot: CloudSnapshot): { essential: CloudSnapshot; catalogue: PuzzleCatalogue } {
  const catalogue: PuzzleCatalogue = { puzzles: [], puzzle_themes: [], puzzle_openings: [] };
  const unchanged = { essential: snapshot, catalogue };
  if (!snapshot.tables.puzzles?.length) return unchanged;

  // All puzzle foreign keys (attempts, cycles, woodpecker membership, progress)
  // use puzzle_id. Include future tables following that convention too.
  const required = new Set<string>();
  for (const [name, rows] of Object.entries(snapshot.tables)) {
    if (Object.hasOwn(catalogue, name)) continue;
    for (const row of rows) {
      if (row.puzzle_id == null) continue;
      if (typeof row.puzzle_id !== 'string') return unchanged;
      required.add(row.puzzle_id);
    }
  }

  const deferred = new Set<string>();
  const seen = new Set<string>();
  for (const row of snapshot.tables.puzzles) {
    const id = row.puzzle_id;
    if (typeof id !== 'string' || !id || seen.has(id)) return unchanged;
    seen.add(id);
    // Keep solver-first curated puzzles available immediately.
    if (row.setup_plies === 1 && !required.has(id)) {
      if (!validPuzzle(row)) return unchanged;
      deferred.add(id);
    }
  }
  if (!deferred.size) return unchanged;
  // Validate both composite primary keys before constructing any partial result.
  for (const table of ['puzzle_themes', 'puzzle_openings'] as const) {
    const field = table === 'puzzle_themes' ? 'theme' : 'opening_tag';
    const keys = new Set<string>();
    for (const row of snapshot.tables[table] ?? []) {
      const id = row.puzzle_id;
      const tag = row[field];
      if (typeof id !== 'string' || !seen.has(id) || typeof tag !== 'string' ||
          Object.keys(row).length !== 2) return unchanged;
      const key = id.length + ':' + id + tag;
      if (keys.has(key)) return unchanged;
      keys.add(key);
    }
  }
  const essential = { ...snapshot, tables: { ...snapshot.tables } };
  for (const table of tables) {
    const rows = snapshot.tables[table];
    if (!rows) continue;
    const keep: CloudRow[] = [];
    for (const row of rows) {
      const id = row.puzzle_id;
      (typeof id === 'string' && deferred.has(id) ? catalogue[table] : keep).push(row);
    }
    essential.tables[table] = keep;
  }
  return { essential, catalogue };
}
