import { expect, it } from 'vitest';
import { PracticeService, type PracticeDefinition } from '../../src/domain/practice';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';

const base: PracticeDefinition = { id: 'qa-daily', theme: 'mateIn1', fen: '7k/5Q2/6K1/8/8/8/8/8 w - - 0 1',
  rating: 800, solutionUci: ['f7f8'], hints: ['Queen', 'f8', 'Qf8#'], source: 'Synthetic QA composition', verification: {} };
async function setup(bank = [base]) {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('qa-daily');
  return { db, time, boot: () => new PracticeService({ db, time, ids, puzzles: bank }) };
}

it.each(['survival', 'timed'] as const)('keeps hints but leaves %s scoring behind when opening Daily', async mode => {
  const { db, time, boot } = await setup();
  try {
    const s = boot();
    const run = mode === 'timed' ? await s.startTimed(5) : await s.startSurvival();
    expect((await s.next(mode === 'timed' ? { sessionId: run.id } : { survivalId: run.id }))?.id).toBe(base.id);
    await s.hint(base.id);
    time.advanceHours(1);
    const today = await boot().daily();
    expect(today.id).toBe(base.id);
    expect(await s.reply(today.id, base.solutionUci)).toMatchObject({ done: true });
    expect(await s.submit(today.id, base.solutionUci)).toMatchObject({ correct: true, points: 70 });
    expect(mode === 'timed' ? await s.timed(run.id) : await s.survival(run.id)).toMatchObject({ attempted: 0, score: 0 });
  } finally { await db.close(); }
});

it('credits a new daily attempt after yesterday ordinary solve and a service restart', async () => {
  const { db, time, boot } = await setup();
  try {
    const s = boot(); await s.next(); await s.submit(base.id, base.solutionUci); time.advanceDays(1);
    const reopened = boot(); await reopened.daily(); await reopened.submit(base.id, base.solutionUci);
    expect(await boot().streak()).toMatchObject({ count: 2, lastPlayedDate: '2026-12-02' });
    expect((await db.get<{ n: number }>('SELECT COUNT(*) n FROM rating_history'))?.n).toBe(2);
  } finally { await db.close(); }
});

it('keeps same-day retries idempotent across route changes and service restarts', async () => {
  const { db, boot } = await setup();
  try {
    const s = boot(); await s.next(); const first = await s.submit(base.id, base.solutionUci);
    expect(await boot().daily()).toMatchObject({ dailyResult: first });
    await boot().daily(); expect(await boot().submit(base.id, base.solutionUci)).toEqual(first);
    await boot().daily(); expect(await boot().submit(base.id, base.solutionUci)).toEqual(first);
    expect((await db.get<{ n: number }>('SELECT COUNT(*) n FROM rating_history'))?.n).toBe(1);
    expect(await boot().streak()).toMatchObject({ count: 1, lastPlayedDate: '2026-12-01' });
  } finally { await db.close(); }
});

it('keeps a yesterday Daily submitted after midnight idempotent when today cycles to the same puzzle', async () => {
  const { db, time, boot } = await setup();
  try {
    await boot().daily(); await boot().hint(base.id);
    time.advanceDays(1);
    const first = await boot().submit(base.id, base.solutionUci); expect(first.points).toBe(70);
    await boot().daily(); expect(await boot().submit(base.id, base.solutionUci)).toEqual(first);
    await boot().daily(); expect(await boot().submit(base.id, base.solutionUci)).toEqual(first);
    expect((await db.get<{ n: number }>('SELECT COUNT(*) n FROM rating_history'))?.n).toBe(1);
    expect(await boot().streak()).toMatchObject({ count: 1, lastPlayedDate: '2026-12-02' });
  } finally { await db.close(); }
});

it('does not refund same-day open-puzzle hints or the completed hint deduction', async () => {
  const { db, boot } = await setup();
  try {
    await boot().next(); expect(await boot().hint(base.id)).toMatchObject({ level: 1, costPct: 30 });
    await boot().daily(); expect(await boot().hint(base.id)).toMatchObject({ level: 2, costPct: 50 });
    const first = await boot().submit(base.id, base.solutionUci); expect(first.points).toBe(50);
    await boot().daily(); expect(await boot().submit(base.id, base.solutionUci)).toEqual(first);
    expect((await db.get<{ n: number }>('SELECT COUNT(*) n FROM rating_history'))?.n).toBe(1);
  } finally { await db.close(); }
});

it('refreshes a dated old daily result even when a different puzzle earned today credit', async () => {
  const bank: PracticeDefinition[] = [{ ...base, id: 'a', theme: 'fork' }, { ...base, id: 'b', theme: 'pin' }, { ...base, id: 'c', theme: 'mateIn1' }];
  const { db, time, boot } = await setup(bank);
  try {
    const dailyIndex = Math.floor(Date.parse('2026-12-02T00:00:00Z') / 86400000) % bank.length;
    const old = bank[dailyIndex]!, other = bank[(dailyIndex + 1) % bank.length]!;
    await boot().next({ theme: old.theme as 'fork' }); await boot().submit(old.id, old.solutionUci);
    time.advanceDays(1); await boot().next({ theme: other.theme as 'pin' }); await boot().submit(other.id, other.solutionUci);
    expect((await boot().daily()).id).toBe(old.id); const again = await boot().submit(old.id, old.solutionUci);
    expect(again.ratingBefore).not.toBe(800);
    expect((await db.get<{ n: number }>('SELECT COUNT(*) n FROM rating_history'))?.n).toBe(3);
  } finally { await db.close(); }
});

it('recovers an undated legacy ordinary receipt without losing earlier progress', async () => {
  const { db, time, boot } = await setup();
  try {
    await boot().next(); await boot().submit(base.id, base.solutionUci);
    await db.run("UPDATE player_profile SET settings=json_remove(settings,'$.practice.served.qa-daily.resultDate') WHERE id=1");
    time.advanceDays(1); await boot().daily(); await boot().submit(base.id, base.solutionUci);
    expect(await boot().streak()).toMatchObject({ count: 2, lastPlayedDate: '2026-12-02' });
    expect(await boot().completedPuzzleIds()).toEqual(['qa-daily']);
  } finally { await db.close(); }
});

it('preserves an undated legacy same-day result and paid hints', async () => {
  const { db, boot } = await setup();
  try {
    await boot().next(); await boot().hint(base.id); const original = await boot().submit(base.id, base.solutionUci);
    await db.run("UPDATE player_profile SET settings=json_remove(settings,'$.practice.served.qa-daily.resultDate') WHERE id=1");
    await boot().daily(); expect(await boot().submit(base.id, base.solutionUci)).toEqual(original);
    expect((await db.get<{ n: number }>('SELECT COUNT(*) n FROM rating_history'))?.n).toBe(1);
  } finally { await db.close(); }
});
