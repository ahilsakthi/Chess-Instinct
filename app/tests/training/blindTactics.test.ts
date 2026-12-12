import { expect, it, vi } from 'vitest';
import { audit, ensureProfile, localDate, updateSettings } from '../../src/domain/calibration';
import { playUci } from '../../src/domain/drawRules';
import { createSet, startSet } from '../../src/domain/woodpecker';
import { createRealTraining } from '../../src/integration/realTraining';
import { TrainingServices } from '../../src/services/trainingServices';
import type { AnalysisProvider } from '../../src/shared/ports';
import { freshDb } from '../shared/testDb';
import { deferred } from '../lichess/helpers';
import { FakeTime, insertPuzzle, insertPuzzles, seqIds } from './helpers';

const mateFen = '7k/5Q2/6K1/8/8/8/8/8 w - - 0 1';
const authorMate = ['f7f6', 'h8g8', 'f6g7'];
const standard = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

async function setup(options: { analysis?: AnalysisProvider; assertAnalysisAllowed?(what: string): Promise<void> } = {}) {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('blind');
  await ensureProfile(db, time);
  const training = new TrainingServices({ db, time, ids });
  const boot = () => createRealTraining({ db, time, ids, training, tablebase: { probe: async () => null }, isOnline: async () => false,
    runBenchmark: async () => { throw new Error('not needed'); }, budgets: () => undefined, onCalibrationChanged: async () => {},
    notImplemented: (name) => new Error(name), ...options });
  const compact = async (id: string, fen = mateFen, moves = authorMate, rating = 2200) => {
    await insertPuzzle(db, { id, rating, fen, moves });
    await db.run('UPDATE puzzles SET setup_plies=0 WHERE puzzle_id=?', [id]);
  };
  return { boot, compact, db, time, ids };
}

it('grades a legal shorter mate once across retries, and rejects live partial or illegal answers without a write', async () => {
  const { boot, compact, db } = await setup();
  await compact('early-mate');
  const tactics = boot().tactics, puzzle = (await tactics.nextPuzzle('LADDER'))!;
  expect(puzzle).toMatchObject({ blind: true, moves: 2 });
  await expect(tactics.submit(puzzle.id, ['f7f6'], 10)).rejects.toThrow(/full line/i);
  await expect(tactics.submit(puzzle.id, ['f7f8', 'h8g8', 'f8f7'], 10)).rejects.toThrow(/illegal|ended/i);
  expect(await db.get('SELECT 1 FROM puzzle_attempts')).toBeUndefined();
  expect(await tactics.reply(puzzle.id, ['f7f8'])).toEqual({ done: true, replyUci: null });
  const [result, duplicate] = await Promise.all([tactics.submit(puzzle.id, ['f7f8'], 10), boot().tactics.submit(puzzle.id, ['f7f8'], 10)]);
  expect(result).toMatchObject({ correct: true });
  expect(duplicate).toEqual(result);
  expect(await db.all('SELECT blind_submission,is_correct FROM puzzle_attempts')).toEqual([{ blind_submission: 1, is_correct: 1 }]);
});

it('runs a legal engine reply after an off-line choice and finishes after an early opponent terminal move', async () => {
  const analyse = vi.fn<AnalysisProvider['analyse']>(async (fen) => ({ fen, lines: [], depth: 8, engine: 'STOCKFISH_WASM', bestMove: 'h8g8' }));
  const { boot, compact, db } = await setup({ analysis: { analyse } });
  await compact('early-draw');
  const tactics = boot().tactics, puzzle = (await tactics.nextPuzzle('LADDER'))!;
  expect(await tactics.reply(puzzle.id, ['f7g8'])).toEqual({ done: true, replyUci: 'h8g8' });
  expect(analyse).toHaveBeenCalledWith(playUci(mateFen, 'f7g8'), expect.objectContaining({ multiPv: 1 }));
  expect(await db.get('SELECT 1 FROM puzzle_attempts')).toBeUndefined();
  expect(await tactics.submit(puzzle.id, ['f7g8', 'h8g8'], 10)).toMatchObject({ correct: false });
  expect(await db.all('SELECT times_failed FROM failed_puzzles')).toEqual([{ times_failed: 1 }]);
});

it('validates blind tickets against exact puzzle and mode and keeps receipt retries after a restart', async () => {
  const { boot, compact, db } = await setup();
  await compact('shared');
  await db.run('UPDATE player_profile SET calibrated_puzzle_rating=2200 WHERE id=1');
  const warm = (await boot().tactics.nextPuzzle('WARMUP'))!;
  const ladder = (await boot().tactics.nextPuzzle('LADDER'))!;
  const warmTicket = { mode: 'WARMUP' as const, attemptId: warm.attemptId! };
  const restarted = boot().tactics;
  await expect(restarted.reply(warm.id, ['f7f8'], { attempt: { ...warmTicket, mode: 'LADDER' } })).rejects.toThrow(/open|match/i);
  await expect(restarted.submit(warm.id, ['f7f8'], 1, { ...warmTicket, attemptId: 'missing' })).rejects.toThrow(/open|match/i);
  await compact('other');
  await expect(restarted.submit('other', ['f7f8'], 1, warmTicket)).rejects.toThrow(/open|match/i);
  await expect(restarted.submit(warm.id, ['f7f8'], 1)).rejects.toThrow(/open|choose/i);
  expect(await db.get('SELECT 1 FROM puzzle_attempts')).toBeUndefined();
  expect(await restarted.reply(warm.id, ['f7f8'], { attempt: warmTicket })).toEqual({ done: true, replyUci: null });
  const warmResult = await restarted.submit(warm.id, ['f7f8'], 1, warmTicket);
  expect(await boot().tactics.submit(warm.id, ['f7f8'], 1, warmTicket)).toEqual(warmResult);
  await restarted.submit(ladder.id, ['f7f8'], 1, { attemptId: ladder.attemptId!, mode: 'LADDER' });
  expect(await db.all('SELECT id,mode FROM puzzle_attempts ORDER BY rowid')).toEqual([
    { id: warm.attemptId, mode: 'WARMUP' }, { id: ladder.attemptId, mode: 'LADDER' },
  ]);
});

it('keeps an old Warm-up ticket tied to its original clock', async () => {
  const { boot, compact, db, time } = await setup();
  await compact('clock');
  await db.run('UPDATE player_profile SET calibrated_puzzle_rating=2200 WHERE id=1');
  const warm = (await boot().tactics.nextPuzzle('WARMUP'))!;
  time.advanceHours(24);
  const restarted = boot().tactics, newDay = (await restarted.nextPuzzle('WARMUP'))!;
  expect(newDay.id).toBe(warm.id);
  await expect(restarted.submit(warm.id, ['f7f8'], 1, { attemptId: warm.attemptId!, mode: 'WARMUP' })).rejects.toThrow(/warm-up has ended/i);
  await restarted.submit(newDay.id, ['f7f8'], 1, { attemptId: newDay.attemptId!, mode: 'WARMUP' });
  expect(await db.all('SELECT id,mode FROM puzzle_attempts')).toEqual([{ id: newDay.attemptId, mode: 'WARMUP' }]);
  time.advanceHours(1);
  expect(await boot().tactics.submit(newDay.id, ['f7f8'], 1, { attemptId: newDay.attemptId!, mode: 'WARMUP' })).toMatchObject({ correct: true });
});

it('recovers an older Warm-up serve from its original session record', async () => {
  const { boot, compact, db, ids, time } = await setup();
  await compact('answered-legacy');
  await compact('unanswered-legacy');
  const startedAt = time.nowIso();
  await audit(db, ids, time, 'WARMUP_SESSION', { date: localDate(startedAt), startedAt, puzzleIds: ['answered-legacy', 'unanswered-legacy'] });
  await audit(db, ids, time, 'PUZZLE_SERVED', { puzzleId: 'answered-legacy', mode: 'WARMUP', blind: true });
  await audit(db, ids, time, 'PUZZLE_SERVED', { puzzleId: 'unanswered-legacy', mode: 'WARMUP', blind: true });
  const recorded = await boot().tactics.submit('answered-legacy', ['f7f8'], 1);
  time.advanceHours(24);
  await expect(boot().tactics.submit('unanswered-legacy', ['f7f8'], 1)).rejects.toThrow(/warm-up has ended/i);
  expect(await boot().tactics.submit('answered-legacy', ['f7f8'], 1)).toEqual(recorded);
  expect(await db.all('SELECT puzzle_id FROM puzzle_attempts')).toEqual([{ puzzle_id: 'answered-legacy' }]);
});

it('rejects a superseded Round ticket after the next cycle opens and retains the original receipt', async () => {
  const { boot, compact, db, ids, time } = await setup();
  await compact('round-clock');
  const remaining = await insertPuzzles(db, 299);
  const setId = await createSet(db, ids, time, { title: 'Clocked round', puzzleIds: ['round-clock', ...remaining] });
  const cycleId = await startSet(db, ids, time, setId);
  const { tactics, woodpecker } = boot();
  const oldAuditId = await audit(db, ids, time, 'PUZZLE_SERVED', { puzzleId: 'round-clock', mode: 'ROUND', blind: true, setId });
  const old = (await tactics.nextPuzzle('ROUND'))!;
  const finishing = (await tactics.nextPuzzle('ROUND'))!;
  await db.transaction(async (tx) => {
    for (const id of remaining) await tx.run("INSERT INTO woodpecker_attempts (id,cycle_id,puzzle_id,submitted_moves,is_correct,time_spent_ms) VALUES (?,?,?,'[]',1,1)", [ids.newId(), cycleId, id]);
  });
  const receipt = await tactics.submit(finishing.id, ['f7f8'], 1, { attemptId: finishing.attemptId!, mode: 'ROUND' });
  time.advanceHours(49);
  await woodpecker.startCycle();
  await expect(boot().tactics.submit(old.id, ['f7f8'], 1, { attemptId: old.attemptId!, mode: 'ROUND' })).rejects.toThrow(/round/i);
  await expect(boot().tactics.submit(old.id, ['f7f8'], 1, { attemptId: oldAuditId, mode: 'ROUND' })).rejects.toThrow(/round/i);
  expect(await boot().tactics.submit(finishing.id, ['f7f8'], 1, { attemptId: finishing.attemptId!, mode: 'ROUND' })).toEqual(receipt);
  expect(await db.all('SELECT cycle_id FROM woodpecker_attempts WHERE puzzle_id=?', [old.id])).toEqual([{ cycle_id: cycleId }]);
});

it('completes the authored final opponent ply for both stored start encodings', async () => {
  const { boot, compact, db } = await setup();
  await compact('compact-even', standard, ['e2e4', 'e7e5', 'g1f3', 'b8c6']);
  await insertPuzzle(db, { id: 'legacy-even', fen: standard, rating: 2200, moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5'] });
  const tactics = boot().tactics;
  expect(await tactics.reply('compact-even', ['e2e4', 'e7e5', 'g1f3'])).toEqual({ done: true, replyUci: 'b8c6' });
  expect(await tactics.reply('legacy-even', ['e7e5', 'g1f3', 'b8c6'])).toEqual({ done: true, replyUci: 'f1b5' });
});

it('grades a shorter legal ending during a blind level check without changing normal calibration semantics', async () => {
  const { boot, compact, db } = await setup();
  await compact('blind-check');
  const calibration = boot().calibration;
  await calibration.start('INITIAL');
  expect((await calibration.puzzleTest())[0]).toMatchObject({ id: 'blind-check', blind: true });
  await calibration.submitPuzzleTest([{ puzzleId: 'blind-check', uciLine: ['f7f8'], timeMs: 10 }]);
  expect(await db.all("SELECT is_correct FROM puzzle_attempts WHERE mode='CALIBRATION'")).toEqual([{ is_correct: 1 }]);
});

it('exposes only a recoverable message when a branch engine fails or returns an illegal reply', async () => {
  const analyse = vi.fn<AnalysisProvider['analyse']>(async (fen) => ({ fen, lines: [], depth: 8, engine: 'STOCKFISH_WASM', bestMove: 'a1a8' }));
  const { boot, compact, db } = await setup({ analysis: { analyse } });
  await compact('offline-branch');
  const tactics = boot().tactics;
  await expect(tactics.reply('offline-branch', ['f7g8'])).rejects.toThrow(/try again/i);
  analyse.mockRejectedValueOnce(new Error('Engine failed internally'));
  await expect(tactics.reply('offline-branch', ['f7g8'])).rejects.toThrow(/try again/i);
  expect(await db.get('SELECT 1 FROM puzzle_attempts')).toBeUndefined();
});

it('reuses a served blind threshold across profile changes and falls back to 2200 for corrupt older values', async () => {
  const { boot, compact, db, time } = await setup();
  await compact('threshold', mateFen, authorMate, 1800);
  await updateSettings(db, time, { blind_submission_threshold: 1800 });
  expect(await boot().tactics.nextPuzzle('LADDER')).toMatchObject({ id: 'threshold', blind: true });
  await updateSettings(db, time, { blind_submission_threshold: 2500 });
  await expect(boot().tactics.submit('threshold', ['f7f6'], 10)).rejects.toThrow(/full line/i);
  await boot().tactics.submit('threshold', ['f7f8'], 10);
  await compact('corrupt');
  await db.run("UPDATE player_profile SET settings=json_set(settings,'$.blind_submission_threshold', 'old invalid text') WHERE id=1");
  expect(await boot().tactics.nextPuzzle('LADDER')).toMatchObject({ id: 'corrupt', blind: true });
});

it('grades the early terminal line through repeat rounds and the permanent replay without changing replay rating', async () => {
  const { boot, compact, db, ids, time } = await setup();
  await compact('first');
  const remaining = await insertPuzzles(db, 299);
  const setId = await createSet(db, ids, time, { title: 'Blind round', puzzleIds: ['first', ...remaining] });
  await startSet(db, ids, time, setId);
  const tactics = boot().tactics;
  expect(await tactics.nextPuzzle('ROUND')).toMatchObject({ id: 'first', blind: true });
  const [round, duplicate] = await Promise.all([tactics.submit('first', ['f7f8'], 10), boot().tactics.submit('first', ['f7f8'], 10)]);
  expect(round).toMatchObject({ correct: true });
  expect(duplicate).toEqual(round);
  expect(await db.all('SELECT blind_submission,is_correct FROM woodpecker_attempts')).toEqual([{ blind_submission: 1, is_correct: 1 }]);
  await db.run("INSERT INTO failed_puzzles(puzzle_id) VALUES('first')");
  const failed = tactics.failedReview!, replay = (await failed.next())!, rating = await tactics.rating();
  expect(replay).toMatchObject({ id: 'PACK:first', blind: true });
  expect(await failed.submit(replay.attemptId, ['f7f8'])).toMatchObject({ correct: true });
  expect(await tactics.rating()).toBe(rating);
});

it('does not open or grade a blind puzzle while the fair-play service locks analysis', async () => {
  let locked = true;
  const { boot, compact, db } = await setup({ assertAnalysisAllowed: async () => { if (locked) throw new Error('Locked for fair play'); } });
  await compact('fair-play');
  const tactics = boot().tactics;
  await expect(tactics.nextPuzzle('LADDER')).rejects.toThrow(/fair play/i);
  locked = false;
  expect(await tactics.nextPuzzle('LADDER')).toMatchObject({ blind: true });
  locked = true;
  await expect(tactics.reply('fair-play', ['f7f8'])).rejects.toThrow(/fair play/i);
  await expect(tactics.submit('fair-play', ['f7f8'], 1)).rejects.toThrow(/fair play/i);
  expect(await db.get('SELECT 1 FROM puzzle_attempts')).toBeUndefined();
  await db.run("INSERT INTO failed_puzzles(puzzle_id) VALUES('fair-play')");
  const replay = tactics.failedReview!;
  await expect(replay.next()).rejects.toThrow(/fair play/i);
  locked = false;
  const missed = (await replay.next())!;
  locked = true;
  await expect(replay.reply(missed.attemptId, ['f7f8'])).rejects.toThrow(/fair play/i);
  await expect(replay.submit(missed.attemptId, ['f7f8'])).rejects.toThrow(/fair play/i);
  locked = false;
  expect(await replay.submit(missed.attemptId, ['f7f8'])).toMatchObject({ correct: true });
});

it('withholds an engine branch if a live game starts before analysis returns', async () => {
  let locked = false;
  const started = deferred<void>(), finish = deferred<void>();
  const analysis: AnalysisProvider = { async analyse(fen) {
    started.resolve();
    await finish.promise;
    return { fen, lines: [], depth: 8, engine: 'STOCKFISH_WASM', bestMove: 'h8g8' };
  } };
  const { boot, compact, db } = await setup({ analysis, assertAnalysisAllowed: async () => { if (locked) throw new Error('Locked for fair play'); } });
  await compact('racing-lock');
  const tactics = boot().tactics;
  await tactics.nextPuzzle('LADDER');
  const answer = tactics.reply('racing-lock', ['f7g8']);
  await started.promise;
  locked = true;
  finish.resolve();
  await expect(answer).rejects.toThrow(/fair play/i);
  expect(await db.get('SELECT 1 FROM puzzle_attempts')).toBeUndefined();
});
