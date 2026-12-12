import { describe, expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';
import { PracticeService, type PracticeDefinition } from '../../src/domain/practice';
import { createFromMove } from '../../src/domain/journal';

const bank: PracticeDefinition[] = ['a', 'b', 'c'].map((id, i) => ({ id, theme: 'mateIn1',
  fen: ['7k/5Q2/6K1/8/8/8/8/8 w - - 0 1','k7/2Q5/1K6/8/8/8/8/8 w - - 0 1','8/8/8/8/8/6k1/5q2/7K b - - 0 1'][i]!,
  rating: 800, solutionUci: [['f7f8'], ['c7c8'], ['f2f1']][i]!, hints: ['Use your queen.', 'Look at the last row.', 'Finish with the queen.'], source: 'Original test composition', verification: {} }));
async function setup() { const db = await freshDb(), time = new FakeTime(), ids = seqIds(); const boot = () => new PracticeService({ db, time, ids, puzzles: bank }); return { db, time, boot }; }

describe('R19 practice and R20 daily progress', () => {
  it('counts only correctly completed source-bank puzzle identities for earned milestones',async()=>{
    const db=await freshDb(),time=new FakeTime(),ids=seqIds('milestone'),rated={...bank[0]!,id:'lichess-A1234'},p=new PracticeService({db,time,ids,puzzles:[rated]});
    expect(await p.completedPuzzleIds()).toEqual([]);
    const first=(await p.next())!;await p.submit(first.id,rated.solutionUci);
    await createFromMove(db,ids,time,{fen:rated.fen,playerColor:'WHITE',tier:'BLUNDER',bestLineUci:rated.solutionUci});
    const own=(await p.next({mistakesOnly:true}))!;await p.submit(own.id,rated.solutionUci);
    expect(await p.completedPuzzleIds()).toEqual(['A1234']);
  });
  it('does not refund hints when the daily puzzle was already opened through another practice route',async()=>{
    const db=await freshDb(),time=new FakeTime(),ids=seqIds('daily'),p=new PracticeService({db,time,ids,puzzles:[bank[0]!]});
    const chosen=(await p.next())!;await p.hint(chosen.id);await p.daily();
    expect(await p.hint(chosen.id)).toMatchObject({level:2,costPct:50});
  });
  it('ends survival on the first wrong answer and never lowers the next puzzle difficulty', async () => {
    const { boot } = await setup(), s = boot(), run = await s.startSurvival();
    const first = (await s.next({ survivalId:run.id }))!;
    await s.submit(first.id,bank.find((p)=>p.id===first.id)!.solutionUci);
    const second = (await s.next({ survivalId:run.id }))!;
    expect(second.rating).toBeGreaterThanOrEqual(first.rating);
    await s.submit(second.id,['a1a8']);
    expect(await s.survival(run.id)).toMatchObject({active:false,attempted:2,solved:1});
    expect(await s.next({survivalId:run.id})).toBeNull();
  });
  it('offers a fresh game blunder immediately without counting the preview as spaced recall', async () => {
    const { db, time, boot } = await setup(), s = boot();
    await createFromMove(db, seqIds('journal'), time, { fen: bank[0]!.fen, playerColor: 'WHITE', tier: 'BLUNDER', bestLineUci: bank[0]!.solutionUci });
    expect(await s.mistakes()).toHaveLength(1);
    const p = (await s.next({ mistakesOnly: true }))!;
    expect(p.theme).toBe('mistake');
    await s.submit(p.id, bank[0]!.solutionUci);
    expect(await s.mistakes()).toHaveLength(0);
    expect(await db.get('SELECT consecutive_clean_solves FROM mistake_journal')).toMatchObject({ consecutive_clean_solves: 0 });
    time.advanceDays(1);
    expect((await s.due()).some((x) => x.id === p.id)).toBe(true);
    await s.next({ dueOnly: true });
    await s.hint(p.id);
    await s.submit(p.id, bank[0]!.solutionUci);
    expect(await db.get('SELECT consecutive_clean_solves FROM mistake_journal')).toMatchObject({ consecutive_clean_solves: 0 });
  });
  it('offers an eligible inaccuracy or mistake in the modern game-mistake practice', async () => {
    const { db, time, boot } = await setup();
    const ids = seqIds('eligible');
    for (const tier of ['INACCURACY', 'MISTAKE'] as const) {
      await createFromMove(db, ids, time, { fen: bank[0]!.fen, playerColor: 'WHITE', tier, winProbDrop: 8,
        bestLineUci: bank[0]!.solutionUci });
    }
    const s = boot();
    expect(await s.mistakes()).toHaveLength(2);
    expect((await s.next({ mistakesOnly: true }))?.theme).toBe('mistake');
  });
  it('provides five legal lines per opening and catches the first wrong move', async () => {
    const { boot } = await setup(), s = boot();
    for (const course of s.openings()) expect(course.lines).toHaveLength(5);
    const line = s.openings()[0]!.lines[0]!;
    expect(await s.openingReply(line.id, ['d2d4'])).toMatchObject({ correct: false, expectedSan: 'e4', done: true });
    expect(await s.openingReply(line.id, ['e2e4'])).toMatchObject({ correct: true, replyUci: 'e7e5', done: false });
  });
  it('provides the five named beginner endings as legal playable positions', async () => {
    const { boot } = await setup();
    expect(boot().endgameDrills().map((d) => d.id)).toEqual(['queen-king','rook-king','pawn-king','lucena','philidor']);
  });
  it('keeps hints and answers private, deducts the advertised total hint cost and counts a helped solve', async () => {
    const { boot } = await setup(), s = boot(); const p = (await s.next())!;
    expect(p).not.toHaveProperty('solutionUci'); expect(p).not.toHaveProperty('hints');
    expect(await s.hint(p.id)).toMatchObject({ level: 1, costPct: 30 });
    expect((await s.next())!.id).toBe(p.id); // reopening a puzzle cannot refund a paid hint
    expect(await boot().hint(p.id)).toMatchObject({ level: 2, costPct: 50 });
    expect(await s.hint(p.id)).toMatchObject({ level: 3, costPct: 100 });
    const r = await s.submit(p.id, bank.find((x) => x.id === p.id)!.solutionUci);
    expect(r).toMatchObject({ correct: true, points: 0 });
    expect((await s.themes()).find((x) => x.theme === 'mateIn1')!.done).toBe(1);
  });
  it('returns wrong puzzles after1/3/7/21 days and stops after four clean solves', async () => {
    const { time, boot } = await setup(), s = boot(), p = (await s.next())!;
    await s.submit(p.id, ['f7f6']); expect(await s.due()).toHaveLength(0);
    time.advanceDays(1); expect((await boot().due()).map((x) => x.id)).toContain(p.id);
    for (const [i, interval] of [3, 7, 21, 0].entries()) {
      const x = (await s.next({ dueOnly: true }))!; expect(x.id).toBe(p.id);
      const r = await s.submit(x.id, bank.find((b) => b.id === x.id)!.solutionUci);
      expect(r.graduated).toBe(i === 3);
      if (interval) time.advanceDays(interval);
    }
    expect(await s.due()).toHaveLength(0);
  });
  it('ends a timed session at zero and persists genuine summary counts without duplicate scoring', async () => {
    const { time, boot } = await setup(), s = boot(), session = await s.startTimed(5), p = (await s.next({ sessionId: session.id }))!;
    const line = bank.find((b) => b.id === p.id)!.solutionUci;
    await s.submit(p.id, line); await s.submit(p.id, line);
    expect(await boot().timed(session.id)).toMatchObject({ attempted: 1, solved: 1, score: 100 });
    time.advanceHours(1);
    expect(await s.timed(session.id)).toMatchObject({ remainingMs: 0, ended: true });
    expect(await s.next({ sessionId: session.id })).toBeNull();
  });
  it('chooses a deterministic daily puzzle and breaks a missed local-date streak kindly', async () => {
    const { time, boot } = await setup(), s = boot(), p = await s.daily();
    expect((await boot().daily()).id).toBe(p.id);
    await s.submit(p.id, bank.find((b) => b.id === p.id)!.solutionUci);
    expect((await s.streak()).count).toBe(1);
    time.advanceDays(1); const p2 = await s.daily(); await s.submit(p2.id, bank.find((b) => b.id === p2.id)!.solutionUci);
    expect((await s.streak()).count).toBe(2);
    time.advanceDays(2); expect(await boot().streak()).toMatchObject({ count: 0, missed: true });
  });
});

it('mixes fresh themes while respecting a focused request', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds();
  const service = new PracticeService({ db, time, ids, puzzles: [bank[0]!,bank[1]!,{...bank[2]!,theme:'backRankMate'}] });
  expect((await service.next())?.id).toBe('a');
  await service.submit('a',bank[0]!.solutionUci);
  expect((await service.next())?.id).toBe('c');
  expect((await service.next({theme:'mateIn1'}))?.id).toBe('b');
});
