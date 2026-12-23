import { expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { fillCatalogue } from '../../src/services/catalogueFill';

function pack(n: number) {
  const puzzles = Array.from({ length: n }, (_, i) => ({
    puzzle_id: 'p' + i, fen: 'fen', moves_uci: '[]', rating: 1200, rating_deviation: 42,
    popularity: 4, nb_plays: 8, themes: '["fork"]', opening_tags: '["open"]',
  }));
  return { puzzles, puzzle_themes: puzzles.map(({ puzzle_id }) => ({ puzzle_id, theme: 'fork' })),
    puzzle_openings: puzzles.map(({ puzzle_id }) => ({ puzzle_id, opening_tag: 'open' })) };
}

it('stops at an account change, resumes without losing local edits or duplicating records', async () => {
  const db = await freshDb();
  try {
    const data = pack(162);
    let checks = 0;
    await expect(fillCatalogue(db, data, async () => {
      if (++checks === 2) throw new Error('account changed');
    })).rejects.toThrow('account changed');
    expect(await db.get('SELECT count(*) AS n FROM puzzles')).toEqual({ n: 160 });
    await db.run("UPDATE puzzles SET rating=1600 WHERE puzzle_id='p0'");
    await fillCatalogue(db, data, async () => {});
    await fillCatalogue(db, data, async () => {});
    expect(await db.get("SELECT rating FROM puzzles WHERE puzzle_id='p0'")).toEqual({ rating: 1600 });
    for (const table of Object.keys(data)) expect(await db.get('SELECT count(*) AS n FROM ' + table)).toEqual({ n: 162 });
    expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally { await db.close(); }
});

it('rejects orphan tags and rolls back a malformed group', async () => {
  const db = await freshDb();
  try {
    const data = pack(1);
    data.puzzle_themes.push({ puzzle_id: 'unknown', theme: 'fork' });
    await expect(fillCatalogue(db, data, async () => {})).rejects.toThrow('Orphan');
    data.puzzle_themes.pop();
    data.puzzle_openings.push(data.puzzle_openings[0]!);
    await expect(fillCatalogue(db, data, async () => {})).rejects.toThrow();
    expect(await db.all('SELECT * FROM puzzles')).toEqual([]);
  } finally { await db.close(); }
});
