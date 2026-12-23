import { expect, it } from 'vitest';
import { splitSnapshot } from '../../src/services/essentialSnapshot';
import type { CloudSnapshot } from '../../src/shared/types';

function fixture(): CloudSnapshot {
  const games = Array.from({ length: 5 }, (_, id) => ({ id }));
  const ids = ['attempt', 'member', 'cycle', 'progress', 'starter', 'unused'];
  return {
    format: 'chess-instinct-state/1', playerId: 'test', schemaVersion: 17,
    savedAt: '2026-01-01', rating: 800, games,
    tables: {
      games, puzzle_attempts: [{ puzzle_id: 'attempt' }],
      woodpecker_set_puzzles: [{ puzzle_id: 'member' }],
      woodpecker_attempts: [{ puzzle_id: 'cycle' }], failed_puzzles: [{ puzzle_id: 'progress' }],
      puzzles: ids.map(puzzle_id => ({
        puzzle_id, fen: '8/8/8/8/8/2k5/8/K7 w - - 0 1', moves_uci: '["a1a2","c3d3"]',
        rating: 1200, rating_deviation: 50, popularity: 90, nb_plays: 10,
        themes: '["pin"]', opening_tags: '["A00"]', game_url: null,
        setup_plies: puzzle_id === 'starter' ? 0 : 1 })),
      puzzle_themes: ids.map(puzzle_id => ({ puzzle_id, theme: 'pin' })),
      puzzle_openings: ids.map(puzzle_id => ({ puzzle_id, opening_tag: 'A00' })),
    },
  };
}

it('keeps games, references and starters together without changing the full backup', () => {
  const full = fixture();
  const { essential, catalogue } = splitSnapshot(full);
  expect(full).toEqual(fixture());
  expect(essential.games).toHaveLength(5);
  for (const [name, rows] of Object.entries(full.tables)) {
    const rest = catalogue[name as keyof typeof catalogue];
    if (!rest) expect(essential.tables[name]).toEqual(rows);
    else {
      expect(rest.map(row => row.puzzle_id)).toEqual(['unused']);
      expect([...essential.tables[name]!, ...rest]).toEqual(rows);
    }
  }
});

it('keeps legacy and ambiguous snapshots on the original validation path', () => {
  const full = fixture();
  full.tables.puzzles!.push(full.tables.puzzles![5]!);
  expect(splitSnapshot(full).essential).toBe(full);
  full.tables.puzzles = [{ puzzle_id: 'legacy' }];
  expect(splitSnapshot(full).essential).toBe(full);
  delete full.tables.puzzles;
  expect(splitSnapshot(full).catalogue.puzzles).toEqual([]);
});

it.each([{ moves_uci: '[' }, { themes: 'oops' }, { opening_tags: null }, { fen: null },
  { rating: null }, { unexpected: 1 }])('uses SQL validation for invalid deferred puzzle %j', patch => {
  const full = fixture();
  Object.assign(full.tables.puzzles![5]!, patch);
  expect(splitSnapshot(full).essential).toBe(full);
});

it.each(['puzzle_themes', 'puzzle_openings'])('rejects duplicate or malformed %s before splitting', table => {
  const full = fixture();
  const rows = full.tables[table]!;
  rows.push(rows[5]!);
  expect(splitSnapshot(full).essential).toBe(full);
  rows.pop();
  rows[5]!.extra = true;
  expect(splitSnapshot(full).essential).toBe(full);
});
