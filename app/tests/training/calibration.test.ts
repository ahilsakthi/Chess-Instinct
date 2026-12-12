// FR-PLAY-01, FR-PLAY-03, BRD §3.8
import { describe, expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertGame, insertSparringGame, seqIds } from './helpers';
import {
  completeCalibration, eloExpected, estimatePuzzleRating, estimateRatingFromGames, getProfile, isMonthlyRecalibrationDue, monthlyRecalibration,
  nextAssessmentCap, provisionalRating, puzzleTestK, readSettings, recordAssessmentGame, startCalibration, submitOpeningRecall, submitPuzzleTest, DEFAULT_PROTOCOL,
} from '../../src/domain/calibration';

describe('calibration maths', () => {
  it('game-based estimate solves the prior-regularised Elo performance equation', () => {
    // no games -> seed
    expect(estimateRatingFromGames([], 1608)).toBe(1608);
    // 2 wins + 2 losses vs the seed -> seed
    expect(estimateRatingFromGames([1, 0, 1, 0].map((s) => ({ opponentElo: 1608, score: s as 0 | 1 })), 1608)).toBe(1608);
    // 4 wins vs 1700 -> above 1700 but finite (prior keeps it bounded)
    const r = estimateRatingFromGames(Array(4).fill({ opponentElo: 1700, score: 1 }), 1608);
    expect(r).toBeGreaterThan(1700);
    expect(r).toBeLessThan(2200);
    // the solution satisfies sum E = sum S (+ prior)
    const games = [{ opponentElo: 1500, score: 1 as const }, { opponentElo: 1800, score: 0.5 as const }, { opponentElo: 1650, score: 0 as const }];
    const est = estimateRatingFromGames(games, 1608);
    const lhs = games.reduce((a, g) => a + eloExpected(est, g.opponentElo), 0) + 2 * eloExpected(est, 1608);
    expect(lhs).toBeCloseTo(1.5 + 1, 1);
    expect(nextAssessmentCap([], 1608)).toBe(1600);
  });

  it('adaptive puzzle test: K schedule and staircase', () => {
    expect([puzzleTestK(0), puzzleTestK(10), puzzleTestK(20), puzzleTestK(40)]).toEqual([64, 32, 16, 16]);
    const allRight = estimatePuzzleRating(Array.from({ length: 30 }, () => ({ puzzleRating: 1608, correct: true })), 1608);
    expect(allRight.rating).toBeGreaterThan(1900);
    expect(allRight.score).toBe(1);
    const half = estimatePuzzleRating(Array.from({ length: 30 }, (_, i) => ({ puzzleRating: 1608, correct: i % 2 === 0 })), 1608);
    expect(Math.abs(half.rating - 1608)).toBeLessThan(40);
    expect(DEFAULT_PROTOCOL).toMatchObject({ assessmentGames: 4, puzzleTestCount: 18, openingRecallPerArsenal: 20 });
  });
});

describe('calibration runs', () => {
  it('INITIAL run writes calibration_runs, profile fields, rating history and starts the baseline once', async () => {
    const db = await freshDb(); const time = new FakeTime(); const ids = seqIds();
    const run = await startCalibration(db, ids, time, 'INITIAL');
    expect((await getProfile(db))!).toMatchObject({ calibration_status: 'IN_PROGRESS', reported_lichess_rapid: 1608 });
    for (const [i, res] of ['1-0', '1-0', '1/2-1/2', '0-1'].entries()) {
      await insertGame(db, { id: `cg${i}`, source: 'IN_APP_CALIBRATION', cap: 1600 + i * 50, result: res, completedAt: time.nowIso() });
      await recordAssessmentGame(db, run, `cg${i}`);
    }
    const pt = await submitPuzzleTest(db, ids, time, run, Array.from({ length: 30 }, (_, i) => ({ puzzleRating: 1700, correct: i % 3 !== 0 })));
    expect(pt.score).toBeCloseTo(20 / 30);
    expect(await submitOpeningRecall(db, run, { correct: 15, total: 20 })).toBe(75);
    const res = await completeCalibration(db, ids, time, run);
    expect(res.baselineStarted).toBe(true);
    // D-29: seed prior (2 virtual draws) + the puzzle result as ONE virtual draw vs the puzzle rating + the recorded games.
    expect(res.rating).toBe(provisionalRating(1608, pt.rating, [
      { opponentElo: 1600, score: 1 }, { opponentElo: 1650, score: 1 }, { opponentElo: 1700, score: 0.5 }, { opponentElo: 1750, score: 0 }]));
    const p = (await getProfile(db))!;
    expect(p).toMatchObject({ calibration_status: 'COMPLETE', calibrated_rating: res.rating, calibrated_puzzle_rating: pt.rating, baseline_started_at: time.nowIso() });
    const row = await db.get<{ module_levels: string; completed_at: string; opening_recall_pct: number }>('SELECT * FROM calibration_runs WHERE id = ?', [run]);
    expect(JSON.parse(row!.module_levels)).toMatchObject({ openingRecallPct: 75, woodpeckerBand: [pt.rating - 150, pt.rating + 150] });
    expect((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM rating_history WHERE source IN ('APP_CALIBRATED','APP_PUZZLE')"))!.n).toBe(2);
    expect(await db.get("SELECT 1 FROM audit_log WHERE event = 'CALIBRATION_COMPLETED'")).toBeDefined();
    await expect(submitOpeningRecall(db, run, { correct: 1, total: 1 })).rejects.toThrow(/completed/);

    // monthly: not due yet; after 31 days, trailing games move the rating; baseline start unchanged
    expect(await isMonthlyRecalibrationDue(db, time)).toBe(false);
    const baseline = p.baseline_started_at;
    time.advanceDays(31);
    expect(await isMonthlyRecalibrationDue(db, time)).toBe(true);
    for (let i = 0; i < 4; i++) await insertSparringGame(db, { id: `m${i}`, cap: 1900, result: '1-0', at: time.nowIso() });
    const m = await monthlyRecalibration(db, ids, time);
    expect(m.gamesUsed).toBe(4);
    expect(m.rating).toBeGreaterThan(res.rating);
    expect((await getProfile(db))!.baseline_started_at).toBe(baseline);
    expect((await db.get<{ run_type: string }>('SELECT run_type FROM calibration_runs WHERE id = ?', [m.runId]))!.run_type).toBe('MONTHLY');
  });

  it('monthly carries the rating forward with too few games', async () => {
    const db = await freshDb(); const time = new FakeTime(); const ids = seqIds();
    const run = await startCalibration(db, ids, time, 'INITIAL');
    const res = await completeCalibration(db, ids, time, run, { games: [] });
    time.advanceDays(31);
    await insertGame(db, { id: 'only', cap: 2400, result: '1-0', completedAt: time.nowIso() });
    const m = await monthlyRecalibration(db, ids, time);
    expect(m.rating).toBe(res.rating);
    expect((await readSettings(db)).shock_injection_rate).toBe(0.28);
  });
});
