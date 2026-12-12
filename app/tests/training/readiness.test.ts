// BRD §1.3 (BO-01..BO-10), §3.8 baseline, D-06, §6.3 Readiness Index
import { describe, expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertGame, seqIds } from './helpers';
import { completeCalibration, startCalibration } from '../../src/domain/calibration';
import { createRepertoire, getRepertoireNodes, importRepertoirePgn, reviewNode } from '../../src/domain/srsScheduler';
import {
  acceptDay30Targets, baselineStatus, computeKpis, currentTargets, KPI_SPECS, kpiScore, proposeDay30Targets, proposeTarget, readinessIndex,
  readinessReport, seedSpecDefaults, slopePer30Days,
} from '../../src/domain/readinessEngine';

async function calibrated() {
  const db = await freshDb(); const time = new FakeTime(); const ids = seqIds();
  const run = await startCalibration(db, ids, time, 'INITIAL');
  await completeCalibration(db, ids, time, run, { games: [] });
  return { db, time, ids, start: time.nowIso() };
}

describe('KPI computation', () => {
  it('computes BO-01/02/03/06/10 from tables', async () => {
    const { db, time, ids, start } = await calibrated();
    const rep = await createRepertoire(db, ids, time, { name: 'r', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
    await importRepertoirePgn(db, ids, time, rep, '1. e4 e5 2. Nf3 *');
    const [e4, , nf3] = await getRepertoireNodes(db, rep);
    await db.run('UPDATE repertoire_nodes SET last_reviewed_at = ?', [time.nowIso()]); // already taught before the recall measurement
    time.advanceDays(1);
    await reviewNode(db, ids, time, e4!.id, 'e2e4');
    await reviewNode(db, ids, time, nf3!.id, 'b1c3');
    await insertGame(db, { id: 'a', completedAt: time.nowIso(), eval15: 0.2, clock15: 70, middlegameBlunders: 2,active:true });
    await insertGame(db, { id: 'b', completedAt: time.nowIso(), eval15: -1.2, clock15: 70, middlegameBlunders: 0 });
    await db.run("INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san, time_flag) VALUES ('m1', 'a', 1, 'WHITE', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', 'e2e4', 'e4', 'IMPULSIVE_BLITZ')");
    await db.run("UPDATE games SET status='COMPLETED' WHERE id='a'");
    for (const [i, r] of [1600, 1610, 1630].entries()) await db.run("INSERT INTO rating_history (id, source, rating, recorded_at) VALUES (?, 'LICHESS_RAPID', ?, ?)", [`r${i}`, r, new Date(time.nowMs() - (20 - i * 10) * 86_400_000).toISOString()]);
    const k = Object.fromEntries((await computeKpis(db, { fromIso: start, toIso: time.nowIso() })).map((x) => [x.kpiId, x]));
    expect(k['BO-01']).toMatchObject({ value: 50, sampleSize: 2 });
    expect(k['BO-02']).toMatchObject({ value: 50, sampleSize: 2 });
    expect(k['BO-03']!.value).toBe(1);
    expect(k['BO-06']!.value).toBe(0.5);
    expect(k['BO-08']!.value).toBe(0);
    expect(k['BO-10']!.value).toBeCloseTo(45, 0);
    expect(slopePer30Days([{ tMs: 0, y: 1 }])).toBeNull();
  });
});

describe('baseline & Day-30 recalibration', () => {
  it('days 1-30 are baseline; Day-30 proposals are written to kpi_targets (DAY30_RECALIBRATION) with audit', async () => {
    const { db, time, ids } = await calibrated();
    expect(await seedSpecDefaults(db, ids, time)).toBe(10);
    expect(await seedSpecDefaults(db, ids, time)).toBe(0);
    expect(await baselineStatus(db, time)).toMatchObject({ started: true, day: 1, inBaseline: true });
    await expect(proposeDay30Targets(db, time)).rejects.toThrow(/Baseline still running/);

    time.advanceDays(2);
    await insertGame(db, { id: 'g1', completedAt: time.nowIso(), eval15: 0, clock15: 80, middlegameBlunders: 3 });
    await insertGame(db, { id: 'g2', completedAt: time.nowIso(), eval15: -2, clock15: 80, middlegameBlunders: 1 });
    time.advanceDays(29);
    expect((await baselineStatus(db, time)).day30Reached).toBe(true);
    const proposals = await proposeDay30Targets(db, time);
    const p = Object.fromEntries(proposals.map((x) => [x.kpiId, x]));
    expect(p['BO-02']).toMatchObject({ baseline: 50, proposedTarget: 57.5 });      // +15% bounded by 70
    expect(p['BO-03']).toMatchObject({ baseline: 2, proposedTarget: 1.2 });        // -40%
    expect(p['BO-01']).toMatchObject({ baseline: null, proposedTarget: 90, rule: 'NO_BASELINE_SPEC_DEFAULT' });
    expect(p['BO-08']!.rule).toBe('FIXED_SPEC_TARGET');

    const written = await acceptDay30Targets(db, ids, time, proposals, { acceptedIds: ['BO-02', 'BO-03'], targetOverrides: { 'BO-03': 1.5 } });
    expect(written).toHaveLength(2);
    const rows = await db.all<{ kpi_id: string; set_by: string; status: string; target_value: number; baseline_value: number }>(
      "SELECT * FROM kpi_targets WHERE set_by = 'DAY30_RECALIBRATION' ORDER BY kpi_id");
    expect(rows).toMatchObject([
      { kpi_id: 'BO-02', status: 'ACTIVE', target_value: 57.5, baseline_value: 50 },
      { kpi_id: 'BO-03', status: 'ACTIVE', target_value: 1.5, baseline_value: 2 },
    ]);
    expect((await db.get<{ status: string }>("SELECT status FROM kpi_targets WHERE kpi_id = 'BO-02' AND set_by = 'SPEC_DEFAULT'"))!.status).toBe('SUPERSEDED');
    expect((await db.get<{ status: string }>("SELECT status FROM kpi_targets WHERE kpi_id = 'BO-01'"))!.status).toBe('ACTIVE');
    const audit = await db.get<{ detail: string }>("SELECT detail FROM audit_log WHERE event = 'KPI_DAY30_RECALIBRATION'");
    expect(JSON.parse(audit!.detail).rejected).toContain('BO-01');
    expect((await currentTargets(db))['BO-03']!.target_value).toBe(1.5);
  });

  it('Day-30 rule holds when already past the bound', () => {
    expect(proposeTarget(KPI_SPECS['BO-01'], 95)).toBe(95);
    expect(proposeTarget(KPI_SPECS['BO-01'], 85)).toBe(90);
    expect(proposeTarget(KPI_SPECS['BO-09'], 3)).toBe(3.75);
  });
});

describe('Readiness Index', () => {
  it('0-100 weighted attainment over KPIs with data', async () => {
    expect(readinessIndex([], {})).toBeNull();
    expect(readinessIndex([{ kpiId: 'BO-01', value: 90, sampleSize: 1 }, { kpiId: 'BO-08', value: 0, sampleSize: 0 }], {})).toBe(100);
    expect(readinessIndex([{ kpiId: 'BO-01', value: 45, sampleSize: 1 }], {})).toBe(50);
    expect(kpiScore(KPI_SPECS['BO-06'], 1, 0)).toBe(0.5);
    expect(kpiScore(KPI_SPECS['BO-10'], -25, 0)).toBe(0.25);
    const { db, time } = await calibrated();
    const rep = await readinessReport(db, time);
    expect(rep.readinessIndex).toBeNull(); // a fixed guarantee is not a measured skill
    expect(rep.baseline.inBaseline).toBe(true);
  });
});
