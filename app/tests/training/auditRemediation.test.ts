import { afterEach, describe, expect, it, vi } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertGame, insertPuzzle, insertPuzzles, insertSparringGame, seqIds } from './helpers';
import { ensureProfile, monthlyRecalibration,updateSettings } from '../../src/domain/calibration';
import { MIN_OFFSET, OFFSET_DELTA, START_OFFSET, opponentFor } from '../../src/domain/adaptiveOpponent';
import { failedPuzzles, motifWeightsFromMisses, submitPuzzleAttempt, cyclePace, createSet, startSet } from '../../src/domain/woodpecker';
import { dateOnly, dailyItems, phaseWeights } from '../../src/domain/planGenerator';
import { acceptDay30Targets, computeKpis, currentTargets, KPI_SPECS, kpiScore, proposeTarget, readinessIndex, seedSpecDefaults, slopePer30Days } from '../../src/domain/readinessEngine';
import { cachedExplorerLookup, createRepertoire, getRepertoireNodes, importRepertoirePgn, reviewNode, START_FEN } from '../../src/domain/srsScheduler';
import { createFromMove, due } from '../../src/domain/journal';
import { TrainingServices } from '../../src/services/trainingServices';
import { createRealTraining, createRealPlans } from '../../src/integration/realTraining';
import { pickTodaySession } from '../../src/domain/todaySession';

afterEach(() => vi.unstubAllEnvs());
async function setup() {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('audit');
  await ensureProfile(db, time);
  const core = new TrainingServices({ db, time, ids });
  const boot = () => createRealTraining({ db, time, ids, training: core, tablebase: { probe: async () => null }, isOnline: async () => false,
    runBenchmark: async () => { throw new Error('not needed'); }, budgets: () => undefined, onCalibrationChanged: async () => {},
    notImplemented: (name) => new Error(name) });
  return { db, time, ids, core, boot };
}

describe('audit regression: honest training loop', () => {
  it('rejects impossible or past new event dates and removes an expired event from the current countdown',async()=>{
    const {db,time,ids,core}=await setup();time.set('2026-12-10T08:00:00Z');
    const plans=createRealPlans({db,time,ids,training:core});
    await expect(plans.setTournament('Spring','2027-02-30')).rejects.toThrow(/date/i);
    await expect(plans.setTournament('Old event','2026-12-09')).rejects.toThrow(/past|today/i);
    await updateSettings(db,time,{tournament:{name:'Today',date:'2026-12-10'}});
    expect(await plans.tournament()).toMatchObject({daysLeft:0,phase:'EVENT_WEEK'});
    time.advanceDays(1);expect(await plans.tournament()).toBeNull();
  });
  it('routes planned tactics to an active round without claiming the entire deadline workload fits its minutes',async()=>{
    const {db,time,ids,core}=await setup();
    const puzzleIds=await insertPuzzles(db,300),id=await createSet(db,ids,time,{title:'My round',puzzleIds});await startSet(db,ids,time,id);
    const plans=createRealPlans({db,time,ids,training:core});
    const day=await plans.today(),warmup=day.steps.find((x)=>x.kind==='WARMUP')!;
    expect(warmup.targetTab).toBe('woodpecker');expect(warmup.title).toMatch(/round/i);
    expect(pickTodaySession({restDay:false,steps:day.steps,journalDue:0,openingsDue:0}).tab).toBe('woodpecker');
    expect(warmup.targetCount).toBeLessThanOrEqual(Math.max(1,Math.floor(warmup.minutes/3)));
  });
  it('uses the approved learning-zone difficulty', () => {
    expect({ START_OFFSET, MIN_OFFSET, OFFSET_DELTA }).toEqual({ START_OFFSET: 150, MIN_OFFSET: 0, OFFSET_DELTA: { WIN: 50, DRAW: 20, LOSS: -50 } });
  });
  it('computes required round pace from remaining unique attempts and its real deadline', () => {
    const time = new FakeTime(), cycle = { started_at:time.nowIso(),target_duration_days:28,total_puzzles:500 };
    expect(cyclePace(cycle,0,time)).toMatchObject({daysLeft:28,targetToday:18,behindBy:0});
    time.advanceDays(28);
    expect(cyclePace(cycle,100,time)).toMatchObject({daysLeft:0,targetToday:400,behindBy:400});
  });
  it('does not bypass the engine rating ceiling in the new low-offset band', () => {
    expect(opponentFor(3000, 150).strengthCap).toBeUndefined();
  });

  it('rotates the permanent failed set after attempts and survives service restart', async () => {
    const { db, time, ids, boot } = await setup();
    for (const id of ['a', 'b']) {
      await insertPuzzle(db, { id, rating: 1600 });
      await submitPuzzleAttempt(db, ids, time, { puzzleId: id, mode: 'LADDER', submittedMoves: ['h5h4'], timeSpentMs: 1 });
      time.advanceHours(1);
    }
    const first = (await boot().tactics.nextPuzzle('FAILED'))!;
    await boot().tactics.submit(first.id, ['h5f7'], 100);
    expect((await boot().tactics.nextPuzzle('FAILED'))!.id).not.toBe(first.id);
    expect(await failedPuzzles(db)).toHaveLength(2);
  });

  it('does not convert an unserved puzzle into a rated ladder submission', async () => {
    const { db, boot } = await setup();
    await insertPuzzle(db, { id: 'a', rating: 1600 });
    await expect(boot().tactics.submit('a', ['h5f7'], 10)).rejects.toThrow(/start|served|choose/i);
  });

  it('keeps warm-up unrated across service restart and enforces its 15 minute cap', async () => {
    const { db, time, boot } = await setup();
    await insertPuzzle(db, { id: 'a', rating: 1600 });
    const p = (await boot().tactics.nextPuzzle('WARMUP'))!;
    await boot().tactics.submit(p.id, ['h5f7'], 100);
    expect(await db.get<{ mode: string }>('SELECT mode FROM puzzle_attempts ORDER BY rowid DESC LIMIT 1')).toMatchObject({ mode: 'WARMUP' });
    time.advanceHours(1);
    expect(await boot().tactics.nextPuzzle('WARMUP')).toBeNull();
  });

  it('ignores non-motif puzzle tags in missed-theme selection', async () => {
    const { db, time, ids } = await setup();
    await insertPuzzle(db, { id: 'a', rating: 1600, themes: ['fork', 'short', 'middlegame', 'crushing'] });
    await submitPuzzleAttempt(db, ids, time, { puzzleId: 'a', mode: 'LADDER', submittedMoves: ['h5h4'], timeSpentMs: 1 });
    expect(await motifWeightsFromMisses(db)).toEqual({ fork: 1 });
  });

  it('uses only real rapid normal Sparring evidence in monthly calibration', async () => {
    const { db, time, ids } = await setup();
    await db.run('UPDATE player_profile SET calibrated_rating = 1600 WHERE id = 1');
    for (let i = 0; i < 4; i++) await insertSparringGame(db, { id: `ok${i}`, at: time.nowIso(), cap: 1600, result: '1/2-1/2' });
    await insertSparringGame(db, { id: 'short', at: time.nowIso(), cap: 2100, result: '0-1', playerMoves: 1 });
    await insertSparringGame(db, { id: 'special', at: time.nowIso(), cap: 2100, result: '0-1', source: 'IN_APP_SWINDLE' });
    await insertSparringGame(db, { id: 'blitz', at: time.nowIso(), cap: 2100, result: '0-1' });
    await db.run("UPDATE games SET time_control_initial_sec = 180 WHERE id = 'blitz'");
    const r = await monthlyRecalibration(db, ids, time);
    expect(r.gamesUsed).toBe(4);
    expect(r.rating).toBe(1600);
  });

  it('delays new journal items until the next day', async () => {
    const { db, time, ids } = await setup();
    await createFromMove(db, ids, time, { fen: START_FEN, playerColor: 'WHITE', tier: 'BLUNDER', bestLineUci: ['e2e4'] });
    expect(await due(db, time)).toHaveLength(0);
    time.advanceDays(1);
    expect(await due(db, time)).toHaveLength(1);
  });

  it('introduces unseen repertoire cards without recording recall errors', async () => {
    const { db, time, ids } = await setup();
    const rep = await createRepertoire(db, ids, time, { name: 'test', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
    await importRepertoirePgn(db, ids, time, rep, '1. e4 e5 *');
    const node = (await getRepertoireNodes(db, rep))[0]!;
    await reviewNode(db, ids, time, node.id, 'd2d4');
    expect((await db.all('SELECT * FROM srs_review_log'))).toHaveLength(0);
    expect((await getRepertoireNodes(db, rep))[0]!.srs_repetitions).toBe(0);
  });

  it('reads actual four-field Explorer cache keys from a six-field position', async () => {
    const { db, time } = await setup();
    const result = { moves: [{ uci: 'e2e4', san: 'e4', white: 5, draws: 1, black: 4 }], white: 5, draws: 1, black: 4 };
    await db.run('INSERT INTO explorer_cache (cache_key, db, response_json, fetched_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      [JSON.stringify({ fen: START_FEN.split(' ').slice(0, 4).join(' ') }), 'lichess', JSON.stringify(result), time.nowIso(), '2030-01-01T00:00:00Z']);
    expect(await cachedExplorerLookup(db, START_FEN)).not.toBeNull();
  });
});

describe('audit regression: calendar, budgets and readiness', () => {
  it('uses the local day at 00:30 India time', () => {
    vi.stubEnv('TZ', 'Asia/Kolkata');
    expect(dateOnly('2026-12-09T19:00:00.000Z')).toBe('2026-12-10');
  });
  it('balances tactics and endgames without locking 75% in openings/middlegame', () => {
    const w = phaseWeights({ openingStable: false, middlegameStable: false });
    expect(w.OPENING + w.MIDDLEGAME).toBeLessThan(0.5);
    expect(w.TACTICS).toBeGreaterThan(w.OPENING);
  });
  it('never prints a full rapid game as a twenty-minute task', () => {
    const items = dailyItems('TACTICS', 75);
    const game = items.find((i) => i.type === 'SPARRING');
    expect(game?.minutes ?? 0).toBeGreaterThanOrEqual(45);
    expect(dailyItems('OPENING', 10).reduce((a, x) => a + x.minutes, 0)).toBeLessThanOrEqual(10);
  });
  it('does not award readiness for an unchangeable guarantee', () => {
    expect(readinessIndex([{ kpiId: 'BO-08', value: 0, sampleSize: 0 }], {})).toBeNull();
    expect(readinessIndex([{ kpiId: 'BO-08', value: 0, sampleSize: 0 }, { kpiId: 'BO-01', value: 45, sampleSize: 10 }], {})).toBe(50);
  });
  it('uses useful nonzero targets for zero higher-is-better baselines', () => {
    expect(proposeTarget(KPI_SPECS['BO-01'], 0)).toBeGreaterThan(0);
    expect(kpiScore(KPI_SPECS['BO-10'], 0, 0)).toBeLessThan(1);
  });
  it('does not extrapolate hours of rating change into a 30-day trend', () => {
    expect(slopePer30Days([{ tMs: 0, y: 1600 }, { tMs: 3600000, y: 1610 }])).toBeNull();
  });
  it('resolves declined Day-30 targets to the active existing defaults', async () => {
    const { db, time, ids } = await setup();
    await seedSpecDefaults(db, ids, time);
    await acceptDay30Targets(db, ids, time, [{ kpiId: 'BO-01', baseline: 50, proposedTarget: 57.5, rule: 'test' }], { acceptedIds: [] });
    expect((await currentTargets(db))['BO-01']!.status).toBe('ACTIVE');
  });
  it('does not penalize a day-one completed plan with 30 days of denominator', async () => {
    const { db, time } = await setup();
    await db.run('UPDATE player_profile SET baseline_started_at = ? WHERE id = 1', [time.nowIso()]);
    await db.run("INSERT INTO training_sessions (id, session_date, items, completed) VALUES ('s', ?, '[]', 1)", [dateOnly(time.nowIso())]);
    const k = (await computeKpis(db, { fromIso: new Date(time.nowMs() - 30 * 86400000).toISOString(), toIso: time.nowIso() })).find((x) => x.kpiId === 'BO-09')!;
    expect(k.value).toBeGreaterThanOrEqual(1);
  });
});
