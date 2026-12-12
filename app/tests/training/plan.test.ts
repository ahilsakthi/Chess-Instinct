// FR-PLAN-01..03, FR-TOUR-04
import { describe, expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertGame, seqIds } from './helpers';
import {
  assessStability, buildWeeklyPlan, completeSession, countdownDay, generateWeeklyPlan, isPhaseStable, PLAN_MODULES, phaseWeights, setTournament,
  todaySession, weekStartOf, type PlanModule,
} from '../../src/domain/planGenerator';

const top2 = (w: Record<PlanModule, number>) => [...PLAN_MODULES].sort((a, b) => w[b] - w[a]).slice(0, 2).sort();

describe('weekly weights', () => {
  it('balanced practice responds to weak phases without crowding out tactics', () => {
    const unstable = phaseWeights({ openingStable: false, middlegameStable: false });
    expect(top2(unstable)).toEqual(['MIDDLEGAME', 'TACTICS']);
    expect(unstable.OPENING + unstable.MIDDLEGAME).toBeLessThan(0.5);
    expect(PLAN_MODULES.reduce((a, m) => a + unstable[m], 0)).toBeCloseTo(1, 2);
    const openingOnly = phaseWeights({ openingStable: false, middlegameStable: true });
    expect(openingOnly.OPENING).toBeGreaterThan(phaseWeights({ openingStable: true, middlegameStable: true }).OPENING);
    const stable = phaseWeights({ openingStable: true, middlegameStable: true });
    expect(stable.OPENING).toBeLessThan(unstable.OPENING);
    expect(stable.TACTICS).toBeGreaterThan(unstable.TACTICS);
  });

  it('stability definition: 3 windows with data and spread <= 15%', () => {
    expect(isPhaseStable([40, 42, 44])).toBe(true);
    expect(isPhaseStable([40, 60, 44])).toBe(false);
    expect(isPhaseStable([null, 42, 44])).toBe(false);
    expect(isPhaseStable([42, 44])).toBe(false);
  });

  it('stability from games table', async () => {
    const db = await freshDb(); const time = new FakeTime();
    expect(await assessStability(db, time)).toEqual({ opening: false, middlegame: false });
    let k = 0;
    for (let w = 0; w < 3; w++) for (let g = 0; g < 2; g++) {
      await insertGame(db, { id: `g${k++}`, completedAt: new Date(time.nowMs() - (w * 7 + 1 + g) * 86_400_000).toISOString(), openingAcpl: 40 + g, middlegameAcpl: w === 1 ? 90 : 50 });
    }
    expect(await assessStability(db, time)).toEqual({ opening: true, middlegame: false });
  });
});

describe('daily session & plan persistence', () => {
  it('daily order is warm-up -> focused module -> sparring -> review; one rest day; plan stored', async () => {
    const db = await freshDb(); const time = new FakeTime(); time.set('2026-12-02T08:00:00.000Z'); const ids = seqIds();
    const { plan, planId } = await generateWeeklyPlan(db, ids, time);
    expect(plan.weekStart).toBe('2026-11-30'); // Monday
    expect(plan.days.filter((d) => d.rest)).toHaveLength(1);
    for (const d of plan.days.filter((x) => !x.rest)) {
      expect(d.items.map((i) => i.type)).toEqual(['WARMUP', 'FOCUSED_MODULE', 'SPARRING', 'REVIEW']);
      expect(d.items[0]!.minutes).toBe(15);
      expect(d.items.reduce((a, i) => a + i.minutes, 0)).toBe(75);
    }
    const focus = plan.days.filter((d) => d.focus).map((d) => d.focus);
    expect(focus.filter((f) => f === 'TACTICS' || f === 'ENDGAME').length).toBeGreaterThanOrEqual(3);
    const again = await generateWeeklyPlan(db, ids, time);
    expect(again.planId).toBe(planId); // regenerated in place (week_start UNIQUE)
    const s = await todaySession(db, ids, time);
    expect(s.day.date).toBe('2026-12-02');
    expect((await todaySession(db, ids, time)).sessionId).toBe(s.sessionId);
    await completeSession(db, time, s.sessionId, [{ ok: true }]);
    expect((await db.get<{ completed: number }>('SELECT completed FROM training_sessions WHERE id = ?', [s.sessionId]))!.completed).toBe(1);
    expect(weekStartOf('2026-12-06')).toBe('2026-11-30');
  });
});

describe('Tournament Countdown', () => {
  it('phases taper volume, emphasise opening prep and add rest days', () => {
    expect(countdownDay(40, false).phase).toBe('NONE');
    expect(countdownDay(20, false)).toMatchObject({ phase: 'BUILD', volumeFactor: 1 });
    expect(countdownDay(10, false)).toMatchObject({ phase: 'SHARPEN', rest: true });
    expect(countdownDay(5, false)).toMatchObject({ phase: 'TAPER', volumeFactor: 0.6 });
    expect(countdownDay(2, false).phase).toBe('LIGHT');
    expect(countdownDay(1, false)).toMatchObject({ phase: 'REST', rest: true });
    expect(countdownDay(0, false).phase).toBe('EVENT');
  });

  it('adding a tournament date switches Countdown on for the week', async () => {
    const db = await freshDb(); const time = new FakeTime(); time.set('2026-11-30T08:00:00.000Z'); const ids = seqIds();
    const normal = await generateWeeklyPlan(db, ids, time);
    expect(normal.plan.days.every((d) => d.countdown === 'NONE')).toBe(true);
    const plan = await setTournament(db, ids, time, { name: 'Nationals', date: '2026-12-06' });
    expect(plan.tournament?.name).toBe('Nationals');
    const byDate = Object.fromEntries(plan.days.map((d) => [d.date, d]));
    expect(byDate['2026-12-02']).toMatchObject({ countdown: 'TAPER', rest: true });   // 4 days out
    expect(byDate['2026-12-01']!.minutes).toBe(45);                                     // 60% of 75
    expect(byDate['2026-12-04']).toMatchObject({ countdown: 'LIGHT' });
    expect(byDate['2026-12-04']!.items[0]!.module).toBe('OPENING_LIGHT_REVIEW');
    expect(byDate['2026-12-05']).toMatchObject({ countdown: 'REST', rest: true });
    expect(byDate['2026-12-06']).toMatchObject({ countdown: 'EVENT', rest: true });
    expect(plan.weights.OPENING).toBeGreaterThan(normal.plan.weights.OPENING);
    const prep = plan.days.flatMap((d) => d.items).filter((i) => i.module === 'OPENING_PREP_KILL_DOSSIER');
    expect(prep.length).toBeGreaterThanOrEqual(1);
    for (const d of plan.days.filter((x) => x.countdown === 'TAPER' && x.focus === 'OPENING')) expect(d.items[1]!.module).toBe('OPENING_PREP_KILL_DOSSIER');
    const row = await db.get<{ tournament_name: string; tournament_target_date: string }>('SELECT * FROM training_plans WHERE week_start = ?', ['2026-11-30']);
    expect(row).toMatchObject({ tournament_name: 'Nationals', tournament_target_date: '2026-12-06' });
  });

  it('pure builder: SHARPEN week reduces volume to 85%', () => {
    const p = buildWeeklyPlan({ weekStart: '2026-11-30', stability: { opening: true, middlegame: true }, dailyMinutes: 80, tournament: { name: 'T', date: '2026-12-14' } });
    expect(p.days[0]).toMatchObject({ countdown: 'SHARPEN', minutes: 68 });
  });
});

it('shares a canonical plan and session across concurrent first opens', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds();
  time.set('2026-12-02T08:00:00.000Z');
  const [a, b, one, two] = await Promise.all([
    generateWeeklyPlan(db, ids, time), generateWeeklyPlan(db, ids, time),
    todaySession(db, ids, time), todaySession(db, ids, time),
  ]);
  expect(a.planId).toBe(b.planId);
  expect(one.sessionId).toBe(two.sessionId);
  expect(await db.all('SELECT plan_id FROM training_sessions')).toEqual([{ plan_id: a.planId }]);
});

it('updates untouched sessions on tournament changes and preserves started tasks', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds();
  time.set('2026-12-02T08:00:00.000Z');
  const original = await todaySession(db, ids, time);
  await setTournament(db, ids, time, { name: 'Open', date: '2026-12-04' });
  const light = await todaySession(db, ids, time);
  expect(light.sessionId).toBe(original.sessionId);
  expect(light.day.countdown).toBe('LIGHT');
  await db.run('UPDATE training_sessions SET item_results = ? WHERE id = ?', ['["FOCUS"]', light.sessionId]);
  const changed = await setTournament(db, ids, time, { name: 'Later', date: '2026-12-05' });
  expect(changed.days[2]).toEqual(light.day);
  expect(changed.days[3]?.countdown).toBe('LIGHT');
  expect(await db.get('SELECT items, item_results FROM training_sessions WHERE id = ?', [light.sessionId]))
    .toEqual({ items: JSON.stringify(light.day.items), item_results: '["FOCUS"]' });
});
