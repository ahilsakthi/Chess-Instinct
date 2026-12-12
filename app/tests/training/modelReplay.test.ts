import { afterEach, expect, it, vi } from 'vitest';
import { seedContent } from '../../src/data/seedContent';
import { listExercises, submitAttempt, weeklyAssessment } from '../../src/domain/middlegame';
import type { Db } from '../../src/shared/platform';
import type { SearchLimits } from '../../src/shared/types';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from '../data/helpers';

const first = 'gms-ruy-lopez-closed-m15-e5-wedge';
const second = 'gms-ruy-lopez-closed-m18-kick-the-rook';
const dbs: Db[] = [];
afterEach(async () => { await Promise.all(dbs.splice(0).map((db) => db.close())); });

async function fixture() {
  const db = await freshDb(); dbs.push(db);
  await seedContent(db);
  return { db, ids: seqIds('model'), time: new FakeTime() };
}

it('opens the exact linked checkpoint with plan choices and no future move', async () => {
  const { db } = await fixture();
  const [exercise] = await listExercises(db, { kind: 'SOLITAIRE', rating: 1600, exerciseId: second });
  expect(exercise).toMatchObject({ id: second, side_to_move: 'BLACK', model: { gameId: 'gms-ruy-lopez-closed', moveNumber: 18 } });
  expect(exercise).toMatchObject({ title: exercise?.model?.gameTitle, prompt: 'Choose your plan, then play your move.' });
  expect(exercise?.model?.planChoices.length).toBeGreaterThan(1);
  expect(exercise?.model).not.toHaveProperty('recordedSan');
});

it('scores a legal accepted alternative and its structured objective independently of the recorded move', async () => {
  const { db, ids, time } = await fixture();
  const analyse = vi.fn(async (fen: string, _limits: SearchLimits) => ({ fen, engine: 'STOCKFISH_WASM' as const, depth: 16,
    lines: [{ moves: ['h3h4'], cp: 10, mate: null, depth: 16, multipv: 1 }] }));
  const result = await submitAttempt(db, ids, time, { exerciseId: first, uciLine: ['h3h4'], planChoiceId: 'wedge' }, { analysis: { analyse } });
  expect(result.modelAssessment).toMatchObject({ move: 'ENGINE_NEAR_EQUAL', planMatched: true, recorded: { status: 'DIFFERENT', san: 'e5' }, nextExerciseId: second });
  expect(analyse.mock.calls[0]?.[1].history?.moves).toEqual(expect.arrayContaining(['e1g1','e8g8']));
  expect(analyse.mock.calls[0]?.[1].history?.moves).not.toEqual(expect.arrayContaining(['e1h1','e8h8']));
  expect(result.modelAssessment?.replay.map((step) => step.san).at(0)).toBe('e5');
  expect(result.modelAssessment?.replay.at(-1)?.fen).toBe((await listExercises(db, { kind: 'SOLITAIRE', rating: 1600, exerciseId: second }))[0]?.fen);
  expect(await db.get<{ plan: string }>("SELECT json_extract(submitted_tree,'$.planChoiceId') plan FROM middlegame_attempts")).toEqual({ plan: 'wedge' });
});

it('distinguishes an unavailable recorded move from a correct verified continuation', async () => {
  const { db, ids, time } = await fixture();
  const [exercise] = await listExercises(db, { kind: 'SOLITAIRE', rating: 1600, exerciseId: second });
  if (!exercise) throw new Error('Missing test checkpoint');
  const result = await submitAttempt(db, ids, time, { exerciseId: second, uciLine: [exercise.tree.best_move_uci], planChoiceId: 'trade' });
  expect(result.modelAssessment).toMatchObject({ move: 'VERIFIED_SOLUTION', planMatched: false,
    recorded: { status: 'UNAVAILABLE' }, nextExerciseId: null, replay: [] });
});

it('reports an unverified legal alternative honestly when local analysis is unavailable', async () => {
  const { db, ids, time } = await fixture();
  const result = await submitAttempt(db, ids, time, { exerciseId: first, uciLine: ['h3h4'], planChoiceId: 'wedge' });
  expect(result.modelAssessment).toMatchObject({ move: 'UNSCORED', planMatched: true, recorded: { status: 'DIFFERENT' } });
});

it('requires a known plan choice before saving an attempt', async () => {
  const { db, ids, time } = await fixture();
  const [exercise] = await listExercises(db, { kind: 'SOLITAIRE', rating: 1600, exerciseId: first });
  await expect(submitAttempt(db, ids, time, { exerciseId: first, uciLine: [exercise!.tree.best_move_uci], planChoiceId: 'unexpected' })).rejects.toThrow(/choose.*plan/i);
  expect(await db.get('SELECT COUNT(*) n FROM middlegame_attempts')).toEqual({ n: 0 });
});

it('keeps an unscored model move out of weekly totals without masking the first verified attempt', async () => {
  const { db, ids, time } = await fixture();
  await submitAttempt(db, ids, time, { exerciseId: first, uciLine: ['h3h4'], planChoiceId: 'wedge' });
  expect(await weeklyAssessment(db, time)).toMatchObject({ attempts: 0, passed: 0, passRate: null });
  time.advance(1000);
  await submitAttempt(db, ids, time, { exerciseId: first, uciLine: ['e4e5'], planChoiceId: 'wedge' });
  expect(await weeklyAssessment(db, time)).toMatchObject({ attempts: 1, passed: 1, passRate: 1, avgAlignment: 1 });
});

it('returns the first accepted receipt snapshot on retry and rejects a conflicting answer', async () => {
  const { db, ids, time } = await fixture();
  const attempt = { exerciseId: first, uciLine: ['h3h4'], planChoiceId: 'wedge', receiptId: 'screen-attempt-1' };
  const a = await submitAttempt(db, ids, time, attempt);
  const analyse = vi.fn(async (fen: string) => ({ fen, engine: 'STOCKFISH_WASM' as const, depth: 16,
    lines: [{ moves: ['h3h4'], cp: 10, mate: null, depth: 16, multipv: 1 }] }));
  const b = await submitAttempt(db, ids, time, attempt, { analysis: { analyse } });
  expect(b).toEqual(a);
  expect(analyse).not.toHaveBeenCalled();
  await expect(submitAttempt(db, ids, time, { ...attempt, uciLine: ['e4e5'] })).rejects.toThrow(/already used/i);
  expect(await db.get('SELECT COUNT(*) n FROM middlegame_attempts')).toEqual({ n: 1 });
});

it('stores at most one answer when the same model receipt is submitted concurrently', async () => {
  const { db, ids, time } = await fixture();
  const attempt = { exerciseId: first, uciLine: ['e4e5'], planChoiceId: 'wedge', receiptId: 'screen-attempt-2' };
  const [a,b] = await Promise.all([submitAttempt(db, ids, time, attempt), submitAttempt(db, ids, time, attempt)]);
  expect(b).toEqual(a);
  expect(await db.get('SELECT COUNT(*) n FROM middlegame_attempts')).toEqual({ n: 1 });
});
