import { expect, it } from 'vitest';
import { ensureProfile, updateSettings } from '../../src/domain/calibration';
import { createSet, listCompletedCycles, startNextCycle, startSet, submitWoodpeckerAttempt } from '../../src/domain/woodpecker';
import { createRealTraining } from '../../src/integration/realTraining';
import { TrainingServices } from '../../src/services/trainingServices';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertPuzzles, seqIds } from './helpers';

async function fixture() {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('history');
  await ensureProfile(db, time);
  const puzzles = await insertPuzzles(db, 301);
  const members = puzzles.slice(0, 300);
  const setId = await createSet(db, ids, time, { title: 'Original set', puzzleIds: members });
  const boot = () => createRealTraining({ db, time, ids, training: new TrainingServices({ db, time, ids }),
    tablebase: { probe: async () => null }, isOnline: async () => false, runBenchmark: async () => { throw new Error('not needed'); },
    budgets: () => undefined, onCalibrationChanged: async () => {}, notImplemented: (name) => new Error(name) });
  const seedAttempts = async (cycleId: string) => {
    await db.transaction(async (tx) => {
      for (const [index, id] of members.slice(0, -1).entries()) {
        await tx.run(`INSERT INTO woodpecker_attempts (id,cycle_id,puzzle_id,submitted_moves,is_correct,time_spent_ms)
          VALUES (?,?,?,'[]',?,?)`, [ids.newId(), cycleId, id, index ? 1 : 0, index ? 1000 : 0]);
      }
    });
  };
  const finish = () => submitWoodpeckerAttempt(db, ids, time, { setId, puzzleId: members.at(-1)!, submittedMoves: ['h5f7'], timeSpentMs: 2000 });
  return { db, time, ids, setId, puzzles, boot, seedAttempts, finish };
}

it('retains an audited final round after a service restart and replacement set', async () => {
  const { db, time, ids, setId, puzzles, boot, seedAttempts, finish } = await fixture();
  await db.run('UPDATE woodpecker_sets SET initial_cycle_days=1 WHERE id=?', [setId]);
  const cycleId = await startSet(db, ids, time, setId);
  expect(await listCompletedCycles(db)).toEqual([]);
  await seedAttempts(cycleId);
  time.advanceHours(8);
  expect(await finish()).toMatchObject({ setCompleted: true, cooldownUntil: null });
  expect(await boot().woodpecker.state()).toMatchObject({ setId: null });
  expect(await boot().tactics.nextPuzzle('ROUND')).toBeNull();
  const history = await boot().woodpecker.history!();
  expect(history).toEqual([expect.objectContaining({ cycleId, setId, title: 'Original set', cycle: 1, cycleDays: 1, final: true,
    totalPuzzles: 300, attempted: 300, correct: 299, timedAttempts: 300, puzzleTimeMs: 300_000, elapsedMs: 28_800_000 })]);
  const next = await createSet(db, ids, time, { title: 'Replacement', puzzleIds: puzzles.slice(0, 300) });
  expect(await boot().woodpecker.state()).toMatchObject({ setId: next, status: 'DRAFT' });
  expect(await boot().woodpecker.history!()).toEqual(history);
});

it('shows only verifiable attempts and elapsed time for a sparse historical round', async () => {
  const { db, time, ids, setId, puzzles } = await fixture();
  const cycleId = await startSet(db, ids, time, setId);
  await db.run("UPDATE woodpecker_cycles SET completed_at=?,started_at='unreadable',solved_correct=280,total_time_ms=9000 WHERE id=?", [time.nowIso(), cycleId]);
  expect(await listCompletedCycles(db)).toEqual([expect.objectContaining({ totalPuzzles: 300, attempted: 0, correct: 0, timedAttempts: 0,
    elapsedMs: null, puzzleTimeMs: null })]);
  for (const [puzzleId, duration] of [[puzzles[0]!, -1], [puzzles[1]!, 2500], [puzzles[300]!, 4500]] as const) {
    await db.run(`INSERT INTO woodpecker_attempts (id,cycle_id,puzzle_id,submitted_moves,is_correct,time_spent_ms)
      VALUES (?,?,?,'[]',1,?)`, [ids.newId(), cycleId, puzzleId, duration]);
  }
  expect(await listCompletedCycles(db)).toEqual([expect.objectContaining({ totalPuzzles: 300, attempted: 2, correct: 2, timedAttempts: 1,
    elapsedMs: null, puzzleTimeMs: 2500 })]);
});

it('recovers a malformed older preference and applies a new cooldown only when a future round finishes', async () => {
  const { db, time, ids, setId, seedAttempts, finish } = await fixture();
  const first = await startSet(db, ids, time, setId);
  await db.run("UPDATE player_profile SET settings=json_set(settings,'$.woodpecker_cooldown_hours','invalid') WHERE id=1");
  await seedAttempts(first);
  const completed = await finish();
  expect(Date.parse(completed.cooldownUntil!) - time.nowMs()).toBe(48 * 3600_000);
  await updateSettings(db, time, { woodpecker_cooldown_hours: 72 });
  expect(await db.get('SELECT cooldown_until FROM woodpecker_sets WHERE id=?', [setId])).toEqual({ cooldown_until: completed.cooldownUntil });
  time.advanceHours(47);
  await expect(startNextCycle(db, ids, time, setId)).rejects.toMatchObject({ code: 'COOLDOWN_ACTIVE' });
  time.advanceHours(1);
  const second = await startNextCycle(db, ids, time, setId);
  expect(await db.get("SELECT 1 FROM audit_log WHERE event='WOODPECKER_COOLDOWN_OVERRIDE'")).toBeUndefined();
  await seedAttempts(second);
  expect(Date.parse((await finish()).cooldownUntil!) - time.nowMs()).toBe(72 * 3600_000);
  const earlyThird = await startNextCycle(db, ids, time, setId, { override: true });
  await seedAttempts(earlyThird);
  await finish();
  expect(await listCompletedCycles(db)).toContainEqual(expect.objectContaining({ cycleId: earlyThird, cooldownOverridden: true }));
  expect(await db.all("SELECT 1 FROM audit_log WHERE event='WOODPECKER_COOLDOWN_OVERRIDE'")).toHaveLength(1);
});
