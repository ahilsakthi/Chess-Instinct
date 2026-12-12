import { expect, it } from 'vitest';
import { PracticeService, type PracticeDefinition } from '../../src/domain/practice';
import { START_FEN } from '../../src/domain/srsScheduler';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';

const puzzle = (id: string, rating: number, solutionUci: string[], theme: PracticeDefinition['theme'] = 'fork'): PracticeDefinition => ({
  id, rating, solutionUci, theme, fen: START_FEN, hints: ['Hint one', 'Hint two', 'Hint three'], source: 'Test positions', verification: {},
});

async function setup(puzzles: PracticeDefinition[]) {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('filters');
  return { practice: new PracticeService({ db, time, ids, puzzles }), time };
}

it('honours chosen ratings beyond the adaptive band and intersects theme and player-move count', async () => {
  const { practice } = await setup([
    puzzle('warmup', 850, ['e2e4']),
    puzzle('adaptive', 900, ['e2e4']),
    puzzle('medium', 950, ['e2e4']),
    puzzle('between', 1300, ['e2e4']),
    puzzle('upper-medium', 1400, ['e2e4']),
    puzzle('short-high', 2200, ['e2e4']),
    puzzle('long-high', 2200, ['e2e4', 'e7e5', 'g1f3']),
    puzzle('other-theme', 2200, ['d2d4', 'd7d5', 'c2c4'], 'pin'),
    puzzle('above-range', 2350, ['d2d4', 'd7d5', 'c2c4']),
  ]);
  expect(await practice.rating()).toBe(1400);
  const match = await practice.next({ theme: 'fork', minRating: 2200, maxRating: 2200, minMoves: 2, maxMoves: 2 });
  expect(match).toMatchObject({ id: 'long-high', rating: 2200, moveCount: 2 });
  await expect(practice.submit('short-high', ['e2e4'])).rejects.toThrow(/choose a puzzle/i);
});

it('keeps default adaptation with a length-only filter', async () => {
  const { practice } = await setup([
    puzzle('warmup', 850, ['e2e4']),
    puzzle('adaptive', 900, ['e2e4']),
    puzzle('too-far', 2200, ['e2e4', 'e7e5', 'g1f3']),
  ]);
  await expect(practice.next({ minMoves: 2 })).resolves.toBeNull();
  expect(await practice.next({ maxMoves: 1 })).toMatchObject({ id: 'adaptive' });
});

it('applies explicit bounds to scheduled reviews as well as fresh puzzles', async () => {
  const { practice, time } = await setup([puzzle('review', 900, ['e2e4'])]);
  await practice.next();
  await practice.submit('review', ['e2e3']);
  time.advanceDays(1);

  await expect(practice.next({ dueOnly: true, minRating: 901 })).resolves.toBeNull();
  expect(await practice.next({ dueOnly: true, maxRating: 900, maxMoves: 1 })).toMatchObject({ id: 'review' });
});

it('reports conflicting or invalid limits instead of serving a puzzle', async () => {
  const { practice } = await setup([puzzle('easy', 900, ['e2e4'])]);
  await expect(practice.next({ minRating: 1000, maxRating: 900 })).rejects.toThrow(/rating range/i);
  await expect(practice.next({ minMoves: 0 })).rejects.toThrow(/move range/i);
  await expect(practice.submit('easy', ['e2e4'])).rejects.toThrow(/choose a puzzle/i);
});
