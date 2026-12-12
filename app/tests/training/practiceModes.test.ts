import { expect, it } from 'vitest';
import { PracticeService, type PracticeDefinition, type PracticeTheme } from '../../src/domain/practice';
import { START_FEN } from '../../src/domain/srsScheduler';
import { playUci, positionFromFen } from '../../src/domain/drawRules';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';

const puzzle = (id: string, theme: PracticeTheme, rating = 800, solutionUci = ['e2e4']): PracticeDefinition => ({
  id, theme, rating, solutionUci, fen: START_FEN, hints: ['Hint one', 'Hint two', 'Hint three'], source: 'Test positions', verification: {},
});

async function setup(puzzles: PracticeDefinition[]) {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('modes');
  const boot = () => new PracticeService({ db, time, ids, puzzles });
  return { boot, db, time };
}

it('keeps theme rating history independent and selects within the relevant theme rating band', async () => {
  const { boot } = await setup([
    puzzle('fork-learner', 'fork', 610), puzzle('fork-start', 'fork'), puzzle('fork-next', 'fork', 1005),
    ...[1, 2, 3, 4].map((n) => puzzle(`pin-${n}`, 'pin')),
  ]);
  const practice = boot();
  expect((await practice.themes()).find((theme) => theme.theme === 'fork')).toMatchObject({ rating: null, ratedAttempts: 0 });
  const opening = await practice.next({ theme: 'fork', minRating: 800, maxRating: 800 });
  await practice.submit(opening!.id, ['e2e4']);
  await practice.submit(opening!.id, ['e2e4']);
  for (let index = 0; index < 4; index++) {
    const pin = await practice.next({ theme: 'pin' });
    await practice.submit(pin!.id, ['d2d4']);
  }

  const themes = await boot().themes();
  expect(themes.find((theme) => theme.theme === 'fork')).toMatchObject({ rating: 812, ratedAttempts: 1 });
  expect(themes.find((theme) => theme.theme === 'pin')).toMatchObject({ ratedAttempts: 4 });
  expect(themes.find((theme) => theme.theme === 'skewer')).toMatchObject({ rating: null, ratedAttempts: 0 });
  expect(await boot().rating()).toBeLessThan(805);
  expect(await boot().next({ theme: 'fork' })).toMatchObject({ id: 'fork-next' });
});

it('scores one point per solved puzzle and stores separate rush records by duration', async () => {
  const { boot, time } = await setup([puzzle('a', 'fork'), puzzle('b', 'pin', 801, ['e2e4', 'e7e5', 'g1f3']), puzzle('c', 'fork', 802)]);
  const practice = boot();
  const globalRating = await practice.rating();
  const rush = await practice.startRush(3);
  expect(rush).toMatchObject({ minutes: 3, remainingMs: 180_000, ended: false, attempted: 0, solved: 0, score: 0 });
  const first = (await practice.nextRush(rush.id))!;
  expect(await boot().nextRush(rush.id)).toEqual(first);
  expect(await practice.replyRush(rush.id, first.id, ['e2e4'])).toEqual({ replyUci: 'e7e5', done: false });
  expect(await practice.submitRush(rush.id, first.id, ['e2e4', 'e7e5', 'g1f3'])).toMatchObject({ correct: true });
  await practice.submitRush(rush.id, first.id, ['e2e4', 'e7e5', 'g1f3']);
  const second = (await practice.nextRush(rush.id))!;
  expect(second.id).not.toBe(first.id);
  await expect(practice.submitRush(rush.id, 'c', ['e2e4'])).rejects.toThrow(/current puzzle/i);
  expect(await practice.submitRush(rush.id, second.id, ['d2d4'])).toMatchObject({ correct: false });
  expect(await boot().rushStats()).toMatchObject([{ minutes: 3, runs: 0 }, { minutes: 5, runs: 0 }]);
  const third = (await practice.nextRush(rush.id))!;
  time.ms += 180_000;
  await expect(practice.submitRush(rush.id, third.id, ['e2e4'])).rejects.toThrow(/time is up/i);
  expect(await practice.nextRush(rush.id)).toBeNull();
  expect(await boot().rush(rush.id)).toMatchObject({ attempted: 2, solved: 1, score: 1, ended: true, remainingMs: 0 });
  expect(await boot().rushStats()).toEqual([{ minutes: 3, runs: 1, bestSolved: 1, lastSolved: 1 }, { minutes: 5, runs: 0, bestSolved: 0, lastSolved: null }]);
  expect(await boot().rating()).toBe(globalRating);
  expect((await boot().themes()).every((theme) => theme.ratedAttempts === 0)).toBe(true);
});

it('starts a fresh five-minute rush with solved puzzles and leaves focused practice separate', async () => {
  const { boot } = await setup([puzzle('only', 'fork')]);
  const practice = boot();
  const focus = await practice.startTimed(5);
  const ordinary = await practice.next({ sessionId: focus.id });
  await practice.submit(ordinary!.id, ['e2e4']);
  const rush = await practice.startRush(5);

  expect(rush.remainingMs).toBe(300_000);
  const replay = await practice.nextRush(rush.id);
  expect(replay!.id).toBe(ordinary!.id);
  await practice.submitRush(rush.id, replay!.id, ['e2e4']);
  expect(await practice.nextRush(rush.id)).toBeNull();
  expect(await practice.rush(rush.id)).toMatchObject({ ended: true, attempted: 1, solved: 1, score: 1 });
  expect(await practice.timed(focus.id)).toMatchObject({ ended: false, attempted: 1, solved: 1, score: 100 });
});

it('does not create a global rating or change the rating picked up from later level calibration', async () => {
  const { boot, db } = await setup([puzzle('only', 'fork')]);
  const practice = boot();
  const rush = await practice.startRush(3);
  const started = await practice.nextRush(rush.id);
  await practice.submitRush(rush.id, started!.id, ['e2e4']);
  expect(await db.get('SELECT calibrated_puzzle_rating AS rating FROM player_profile WHERE id = 1')).toEqual({ rating: null });

  await db.run('UPDATE player_profile SET calibrated_puzzle_rating = 1400 WHERE id = 1');
  expect(await boot().rating()).toBe(1400);
});

it('requires the served rush continuation before its final move', async () => {
  const fen = playUci(START_FEN, 'f2f3');
  const known = { ...puzzle('mate-run', 'mateIn2', 800, ['e7e5', 'g2g4', 'd8h4']), fen };
  const cooperativeLine = ['e7e6', 'g2g4', 'd8h4'];
  expect(positionFromFen(cooperativeLine.reduce(playUci, fen)).isCheckmate()).toBe(true);
  const { boot } = await setup([known]);
  const practice = boot();
  const rush = await practice.startRush(3);
  await practice.nextRush(rush.id);

  expect(await practice.submitRush(rush.id, known.id, cooperativeLine)).toMatchObject({ correct: false });
  expect(await practice.rush(rush.id)).toMatchObject({ attempted: 1, solved: 0, score: 0 });
});
