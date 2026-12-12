import { expect, it } from 'vitest';
import { PracticeService, type PracticeDefinition } from '../../src/domain/practice';
import { START_FEN } from '../../src/domain/srsScheduler';
import { createFromMove, submit as submitJournal } from '../../src/domain/journal';
import { startCalibration, submitPuzzleTest, updateSettings } from '../../src/domain/calibration';
import { playUci } from '../../src/domain/drawRules';
import { recordFailedPuzzle } from '../../src/domain/woodpecker';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { BackupService } from '../../src/services/backup';
import { createRealTraining } from '../../src/integration/realTraining';
import { TrainingServices } from '../../src/services/trainingServices';
import type { Db } from '../../src/shared/platform';
import { MemorySecretStore } from '../data/helpers';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertPuzzle, seqIds } from './helpers';

const authored = (id: string, theme: 'fork' | 'pin', solutionUci: string[]): PracticeDefinition => ({
  id, theme, fen: START_FEN, rating: 800, solutionUci,
  hints: ['Look at the pawn.', 'Look at its target.', 'Play the pawn.'], source: 'Test position', verification: {},
});

async function setup(assertAnalysisAllowed = async () => {}) {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('failed');
  const puzzles = [authored('a', 'fork', ['e2e4']), authored('b', 'pin', ['d2d4', 'd7d5', 'c2c4'])];
  const practice = new PracticeService({ db, time, ids, puzzles, assertAnalysisAllowed });
  const boot = (database = db, failedReplayMutation?: <T>(edit: (tx: Db) => Promise<T>) => Promise<T>) => createRealTraining({
    db: database, time, ids, training: new TrainingServices({ db: database, time, ids }), failedReplayMutation,
    tablebase: { probe: async () => null }, isOnline: async () => false,
    runBenchmark: async () => { throw new Error('not needed'); }, budgets: () => undefined, onCalibrationChanged: async () => {},
    notImplemented: (name) => new Error(name), assertAnalysisAllowed,
  }).tactics.failedReview!;
  return { boot, db, ids, practice, time };
}

it('collects a terminal Practice and Rush miss once per attempt and replays after service restart without changing practice progress', async () => {
  const { boot, db, practice, time } = await setup();
  const first = (await practice.next({ theme: 'fork' }))!;
  const practiceResults = await Promise.all([practice.submit(first.id, ['d2d4']), practice.submit(first.id, ['d2d4'])]);
  expect(practiceResults.map((r) => r.correct)).toEqual([false, false]);
  time.advanceHours(1);

  const rush = await practice.startRush(3);
  const rushFirst = (await practice.nextRush(rush.id))!;
  expect(await practice.submitRush(rush.id, rushFirst.id, ['e2e4'])).toMatchObject({ correct: true });
  const rushSecond = (await practice.nextRush(rush.id))!;
  const rushResults = await Promise.all([practice.submitRush(rush.id, rushSecond.id, ['e2e4']), practice.submitRush(rush.id, rushSecond.id, ['e2e4'])]);
  expect(rushResults.map((r) => r.correct)).toEqual([false, false]);

  const before = await db.get<{ rating: number; practice: string; rush: string }>(
    "SELECT calibrated_puzzle_rating AS rating,json_extract(settings,'$.practice') AS practice,json_extract(settings,'$.practiceRush') AS rush FROM player_profile WHERE id=1");
  const saved = await db.get<{ keys: number; misses: number }>(
    "SELECT count(*) AS keys,sum(json_extract(value,'$.timesFailed')) AS misses FROM player_profile, json_each(settings,'$.failedReplay.entries') WHERE player_profile.id=1");
  expect(saved).toEqual({ keys: 2, misses: 2 });

  const replay = boot();
  const a = (await replay.next())!;
  expect(a).toMatchObject({ themes: ['fork'], moves: 1 });
  expect(await boot().next()).toEqual(a);
  const graded = await Promise.all([replay.submit(a.attemptId, ['e2e4']), boot().submit(a.attemptId, ['e2e4'])]);
  expect(graded).toEqual([{ correct: true, solutionSan: ['e4'] }, { correct: true, solutionSan: ['e4'] }]);

  const b = (await boot().next())!;
  expect(b).toMatchObject({ themes: ['pin'], moves: 2 });
  expect(await replay.reply(b.attemptId, ['d2d4'])).toEqual({ replyUci: 'd7d5', done: false });
  await expect(replay.submit(b.attemptId, ['d2d4', 'd7d5'])).rejects.toThrow(/complete the puzzle/i);
  expect(await boot().next()).toEqual(b);
  expect(await replay.submit(b.attemptId, ['d2d4', 'd7d5', 'c2c4'])).toMatchObject({ correct: true });
  expect(await boot().next()).toMatchObject({ id: a.id });
  expect(await db.get(
    "SELECT calibrated_puzzle_rating AS rating,json_extract(settings,'$.practice') AS practice,json_extract(settings,'$.practiceRush') AS rush FROM player_profile WHERE id=1")).toEqual(before);
});

it('replays an immediate Review miss before its due date, keeps it after mastery, and ignores a hint-assisted correct answer', async () => {
  const { boot, db, ids, practice, time } = await setup();
  const input = { fen: START_FEN, playerColor: 'WHITE', tier: 'BLUNDER', bestLineUci: ['e2e4'] } as const;
  const journal = (await createFromMove(db, ids, time, { ...input, bestLineUci: [...input.bestLineUci] }))!;
  const exercise = (await practice.next({ mistakesOnly: true }))!;
  expect(await practice.submit(exercise.id, ['d2d4'])).toMatchObject({ correct: false });
  expect(await db.get('SELECT count(*) AS attempted FROM journal_attempts')).toEqual({ attempted: 0 });
  const miss = (await boot().next())!;
  expect(miss).toMatchObject({ source: 'JOURNAL', id: `JOURNAL:${journal}` });
  expect(await boot().submit(miss.attemptId, ['e2e4'])).toMatchObject({ correct: true });
  expect(await db.get('SELECT count(*) AS attempted FROM journal_attempts')).toEqual({ attempted: 0 });

  const schedule = async (id: string) => {
    const row = await db.get<{ srs_next_review_at: string }>('SELECT srs_next_review_at FROM mistake_journal WHERE id=?', [id]);
    time.set(row!.srs_next_review_at);
  };
  for (let i = 0; i < 4; i++) {
    await schedule(journal);
    expect(await submitJournal(db, ids, time, journal, ['e2e4'])).toMatchObject({ clean: true });
  }
  const assisted = (await createFromMove(db, ids, time, { ...input, bestLineUci: ['e2e4'] }))!;
  await schedule(assisted);
  expect(await submitJournal(db, ids, time, assisted, ['e2e4'], 0, null, true)).toMatchObject({ clean: false });
  expect(await db.get<{ mastered: number }>('SELECT is_mastered AS mastered FROM mistake_journal WHERE id=?', [journal])).toEqual({ mastered: 1 });
  expect(await boot().next()).toMatchObject({ id: miss.id });
  expect(await db.get("SELECT count(*) AS members FROM player_profile,json_each(settings,'$.failedReplay.entries')")).toEqual({ members: 1 });
});

it('keeps custom replay behind the same live-game gate when opening, progressing or answering it', async () => {
  let allowed = true;
  const { boot, db, practice, time } = await setup(async () => { if (!allowed) throw new Error('Finish the live game first.'); });
  await db.run(`INSERT INTO custom_exercises(id,title,fen,solution_uci,rating,engine_source,analysis_depth,created_at)
    VALUES ('custom-test','Custom exercise',?, ?, 800, 'TEST', 14, ?)`, [START_FEN, JSON.stringify(['e2e4']), time.nowIso()]);
  const exercise = (await practice.next({ customOnly: true }))!;
  await practice.submit(exercise.id, ['d2d4']);
  allowed = false;
  await expect(boot().next()).rejects.toThrow(/live game/);
  allowed = true;
  const miss = (await boot().next())!;
  expect(miss).toMatchObject({ source: 'CUSTOM' });
  allowed = false;
  await expect(boot().reply(miss.attemptId, ['e2e4'])).rejects.toThrow(/live game/);
  await expect(boot().submit(miss.attemptId, ['e2e4'])).rejects.toThrow(/live game/);
  allowed = true;
  expect(await boot().next()).toEqual(miss);
  expect(await boot().submit(miss.attemptId, ['e2e4'])).toMatchObject({ correct: true });
});

it('unifies prior and new calibration misses with pack progression without inflating retry counts', async () => {
  const { boot, db, ids, time } = await setup();
  await insertPuzzle(db, { id: 'old', rating: 1600 });
  await insertPuzzle(db, { id: 'now', rating: 1600, fen: START_FEN, moves: ['e2e4'] });
  await db.run("UPDATE puzzles SET setup_plies=0 WHERE puzzle_id='now'");
  await db.run(`INSERT INTO puzzle_attempts
    (id,puzzle_id,mode,submitted_moves,is_correct,rating_before,rating_after,time_spent_ms,attempted_at)
    VALUES ('prior','old','CALIBRATION','["h5h4"]',0,1600,1590,100,?)`, [time.nowIso()]);
  time.advanceHours(1);
  const run = await startCalibration(db, ids, time, 'INITIAL');
  const answers = [{ puzzleId: 'now', puzzleRating: 1600, correct: false, submittedMoves: ['d2d4'] }];
  const results = await Promise.all([submitPuzzleTest(db, ids, time, run, answers), submitPuzzleTest(db, ids, time, run, answers)]);
  expect(results[1]).toEqual(results[0]);
  expect(await db.get('SELECT times_failed FROM failed_puzzles WHERE puzzle_id=?', ['now'])).toEqual({ times_failed: 1 });
  expect(await db.get("SELECT count(*) AS attempts FROM puzzle_attempts WHERE puzzle_id='now'")).toEqual({ attempts: 1 });

  const first = (await boot().next())!;
  expect(first).toMatchObject({ source: 'PACK', id: 'PACK:old', moves: 1 });
  expect(await boot().reply(first.attemptId, ['h5f7'])).toEqual({ done: true, replyUci: null });
  expect(await boot().submit(first.attemptId, ['h5f7'])).toMatchObject({ correct: true });
  const second = (await boot().next())!;
  expect(second).toMatchObject({ source: 'PACK', id: 'PACK:now', fen: START_FEN, playerColor: 'WHITE' });
  expect(await boot().reply(second.attemptId, ['e2e4'])).toEqual({ done: true, replyUci: null });
  expect(await boot().submit(second.attemptId, ['e2e4'])).toMatchObject({ correct: true });
  expect(await boot().next()).toMatchObject({ id: first.id });
});

it('offers equivalent Lichess pack and Practice copies once, keeping distinct verified continuations', async () => {
  const { boot, db, ids, time } = await setup();
  const start = playUci(START_FEN, 'e2e4');
  const practice = new PracticeService({ db, time, ids, puzzles: [
    { ...authored('lichess-equal', 'fork', ['e7e5']), fen: start },
    { ...authored('lichess-different', 'pin', ['c7c5']), fen: start },
  ] });
  for (const id of ['equal', 'different']) {
    await insertPuzzle(db, { id, rating: 800, fen: START_FEN, moves: ['e2e4', 'e7e5'] });
    await recordFailedPuzzle(db, time, id);
  }
  for (const theme of ['fork', 'pin'] as const) {
    const puzzle = (await practice.next({ theme }))!;
    expect(await practice.submit(puzzle.id, ['e7e6'])).toMatchObject({ correct: false });
  }
  const result: string[] = [];
  for (let index = 0; index < 4; index++) {
    const current = (await boot().next())!;
    result.push(current.id);
    await boot().submit(current.attemptId, [current.id === 'PRACTICE:lichess-different' ? 'c7c5' : 'e7e5']);
  }
  expect(result).toEqual(['PACK:different', 'PACK:equal', 'PRACTICE:lichess-different', 'PACK:different']);
});

it('restores a solved permanent member and a current ticket with a real backup', async () => {
  const { boot, db, ids, practice, time } = await setup();
  const exercise = (await practice.next({ theme: 'fork' }))!;
  await practice.submit(exercise.id, ['d2d4']);
  const first = (await boot().next())!;
  expect(await boot().submit(first.attemptId, ['e2e4'])).toMatchObject({ correct: true });
  const current = (await boot().next())!;
  expect(current).toMatchObject({ id: first.id });
  expect(current.attemptId).not.toBe(first.attemptId);
  const makeBackup = (database = db) => new BackupService({ db: database, time, ids, secretStore: new MemorySecretStore(), openBytes: openSqlJsDb });
  const backup = await makeBackup().exportBackup();
  const restored = await freshDb();
  try {
    await makeBackup(restored).restoreBackup(backup.bytes);
    expect(await boot(restored).next()).toEqual(current);
    expect(await boot(restored).submit(current.attemptId, ['e2e4'])).toMatchObject({ correct: true });
  } finally {
    await restored.close();
  }
});

it('leases one ticket for simultaneous starts through the no-account wrapper', async () => {
  const { boot, db, practice } = await setup();
  const exercise = (await practice.next({ theme: 'fork' }))!;
  await practice.submit(exercise.id, ['d2d4']);
  const local = boot(db, (edit) => edit(db));
  const [a, b] = await Promise.all([local.next(), local.next()]);
  expect(a).toMatchObject({ source: 'PRACTICE' });
  expect(b).toEqual(a);
});

it('keeps an in-flight miss when a training settings update saves concurrently', async () => {
  const { boot, db, practice, time } = await setup();
  const exercise = (await practice.next({ theme: 'fork' }))!;
  let enterWrite!: () => void;
  const enteredWrite = new Promise<void>((resolve) => { enterWrite = resolve; });
  let releaseWrite!: () => void;
  const releasedWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const pauseUnleasedWrite: Db = {
    ...db,
    async run(sql, params) {
      if (sql.startsWith('UPDATE player_profile SET settings')) {
        enterWrite();
        await releasedWrite;
      }
      return db.run(sql, params);
    },
  };
  const configured = updateSettings(pauseUnleasedWrite, time, { shock_injection_rate: 0.17 });
  await Promise.race([configured, enteredWrite]);
  try {
    expect(await practice.submit(exercise.id, ['d2d4'])).toMatchObject({ correct: false });
  } finally {
    releaseWrite();
  }
  expect(await configured).toMatchObject({ shock_injection_rate: 0.17 });
  expect(await boot().next()).toMatchObject({ source: 'PRACTICE' });
});
