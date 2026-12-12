// FR-TAC-01..05, D-04, BRD §3.7
import { describe, expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, MATE_MOVES, insertPuzzle, insertPuzzles, seqIds } from './helpers';
import { ensureProfile, mulberry32, updateSettings } from '../../src/domain/calibration';
import {
  buildWarmup, createSet, cycleSchedule, failedPuzzles, gradePuzzleLine, ladderK, motifWeightsFromMisses, nextCycleDays, nextMotifPuzzle,
  nextSetPuzzle, selectSetPuzzles, startNextCycle, startSet, submitPuzzleAttempt, submitWoodpeckerAttempt, TrainingError, WARMUP_CAP_MS,
} from '../../src/domain/woodpecker';
import { START_FEN } from '../../src/domain/srsScheduler';

async function setup() {
  const db = await freshDb(); const time = new FakeTime(); const ids = seqIds();
  await ensureProfile(db, time);
  await db.run('UPDATE player_profile SET calibrated_puzzle_rating = 1600 WHERE id = 1');
  return { db, time, ids };
}

describe('schedule', () => {
  it('halves 28 -> 14 -> 7 -> 4 -> 2 -> 1', () => {
    expect(cycleSchedule()).toEqual([28, 14, 7, 4, 2, 1]);
    expect(nextCycleDays(1)).toBe(1);
    expect(nextCycleDays(7)).toBe(4);
  });
});

describe('grading', () => {
  it('accepts the solution, rejects wrong lines, accepts an alternative final mate', () => {
    expect(gradePuzzleLine('r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3', MATE_MOVES, ['h5f7']).correct).toBe(true);
    expect(gradePuzzleLine('r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3', MATE_MOVES, ['c4f7']).correct).toBe(false);
    // Back rank: listed answer Ra8#, Rb8# is an equally mating alternative
    const fen = '6k1/5ppp/8/8/8/8/5PPP/RR4K1 b - - 0 1';
    expect(gradePuzzleLine(fen, ['g8h8', 'a1a8'], ['b1b8']).correct).toBe(true);
    expect(gradePuzzleLine(fen, ['g8h8', 'a1a8'], ['b1b7']).correct).toBe(false);
  });
});

describe('Woodpecker DB lock & size (D-04)', () => {
  it('rejects locking a 299-puzzle set and any change after locking', async () => {
    const { db, time, ids } = await setup();
    const pz = await insertPuzzles(db, 301);
    const small = await createSet(db, ids, time, { title: 'small', puzzleIds: pz.slice(0, 299) });
    await expect(startSet(db, ids, time, small)).rejects.toThrow(/300-800/);
    expect((await db.get<{ locked_at: string | null }>('SELECT locked_at FROM woodpecker_sets WHERE id = ?', [small]))!.locked_at).toBeNull();
    expect(await db.get('SELECT 1 FROM woodpecker_cycles WHERE set_id = ?', [small])).toBeUndefined(); // rolled back

    const ok = await createSet(db, ids, time, { title: 'ok', puzzleIds: pz.slice(0, 300) });
    await startSet(db, ids, time, ok);
    await expect(db.run('INSERT INTO woodpecker_set_puzzles (set_id, puzzle_id, position) VALUES (?, ?, 999)', [ok, pz[300]])).rejects.toThrow(/locked/);
    await expect(db.run('DELETE FROM woodpecker_set_puzzles WHERE set_id = ?', [ok])).rejects.toThrow(/locked/);
    await expect(db.run('UPDATE woodpecker_set_puzzles SET position = 5 WHERE set_id = ? AND position = 0', [ok])).rejects.toThrow(/locked/);
    await expect(db.run("UPDATE woodpecker_sets SET locked_at = '2030-01-01T00:00:00Z' WHERE id = ?", [ok])).rejects.toThrow(/cannot be changed/);
    await expect(db.run("INSERT INTO woodpecker_cycles (id, set_id, cycle_number, target_duration_days, total_puzzles) VALUES ('c', ?, 1, 28, 299)", [small])).rejects.toThrow(/locked set/);
  });

  it('selects 300-800 puzzles in the ±150 band with motif over-weighting', async () => {
    const { db } = await setup();
    await insertPuzzles(db, 700, { rating: (i) => 1300 + i, themes: (i) => (i % 10 === 0 ? ['fork'] : ['mateIn1']) });
    const sel = await selectSetPuzzles(db, { title: 't', size: 300, motifWeights: { fork: 1 } });
    expect(sel.ids).toHaveLength(300);
    expect(new Set(sel.ids).size).toBe(300);
    expect([sel.min, sel.max]).toEqual([1450, 1750]);
    const forks = sel.ids.filter((id) => Number(id.slice(1)) % 10 === 0).length;
    expect(forks).toBeGreaterThanOrEqual(30); // all 30 fork puzzles in band (~10% base rate) are taken
    await expect(selectSetPuzzles(db, { title: 't', size: 299 })).rejects.toThrow(TrainingError);
  });
});

describe('Woodpecker cycles, cooldown & override', () => {
  it('completes a cycle, blocks Cycle 2 during cooldown unless overridden (override logged), halves duration', async () => {
    const { db, time, ids } = await setup();
    const pz = await insertPuzzles(db, 300);
    const setId = await createSet(db, ids, time, { title: 'S', puzzleIds: pz });
    await startSet(db, ids, time, setId);
    let res;
    for (let i = 0; i < 300; i++) {
      const p = (await nextSetPuzzle(db, setId))!;
      res = await submitWoodpeckerAttempt(db, ids, time, { setId, puzzleId: p.puzzle_id, submittedMoves: i === 0 ? ['c4f7'] : ['h5f7'], timeSpentMs: 1000 });
    }
    expect(res!.cycleCompleted).toBe(true);
    const c1 = await db.get<{ solved_correct: number; completed_at: string }>('SELECT * FROM woodpecker_cycles WHERE set_id = ? AND cycle_number = 1', [setId]);
    expect(c1!.solved_correct).toBe(299);
    expect((await failedPuzzles(db)).map((f) => f.puzzle_id)).toEqual([pz[0]]);
    const set = await db.get<{ status: string; cooldown_until: string }>('SELECT * FROM woodpecker_sets WHERE id = ?', [setId]);
    expect(set!.status).toBe('COOLDOWN');
    expect(Date.parse(set!.cooldown_until) - time.nowMs()).toBe(48 * 3_600_000);
    // re-attempt in the same cycle is impossible
    await expect(submitWoodpeckerAttempt(db, ids, time, { setId, puzzleId: pz[1]!, submittedMoves: ['h5f7'], timeSpentMs: 1 })).rejects.toThrow(/COOLDOWN/);

    time.advanceHours(24);
    await expect(startNextCycle(db, ids, time, setId)).rejects.toMatchObject({ code: 'COOLDOWN_ACTIVE' });
    expect(await db.get("SELECT 1 FROM audit_log WHERE event = 'WOODPECKER_COOLDOWN_OVERRIDE'")).toBeUndefined();
    await startNextCycle(db, ids, time, setId, { override: true });
    const c2 = await db.get<{ target_duration_days: number; cooldown_overridden: number }>('SELECT * FROM woodpecker_cycles WHERE set_id = ? AND cycle_number = 2', [setId]);
    expect(c2).toMatchObject({ target_duration_days: 14, cooldown_overridden: 1 });
    const log = await db.get<{ detail: string }>("SELECT detail FROM audit_log WHERE event = 'WOODPECKER_COOLDOWN_OVERRIDE'");
    expect(JSON.parse(log!.detail)).toMatchObject({ setId, cycleNumber: 2 });
  });

  it('cooldown hours come from settings (clamped 48-72) and expire normally', async () => {
    const { db, time, ids } = await setup();
    await updateSettings(db, time, { woodpecker_cooldown_hours: 100 });
    const pz = await insertPuzzles(db, 300);
    const setId = await createSet(db, ids, time, { title: 'S', puzzleIds: pz });
    await startSet(db, ids, time, setId);
    // fast-complete cycle 1 by direct inserts of 299 attempts, then the last via the API
    const cycle = (await db.get<{ id: string }>('SELECT id FROM woodpecker_cycles WHERE set_id = ?', [setId]))!.id;
    await db.transaction(async (tx) => {
      for (const p of pz.slice(0, 299)) await tx.run("INSERT INTO woodpecker_attempts (id, cycle_id, puzzle_id, submitted_moves, is_correct, time_spent_ms) VALUES (?, ?, ?, '[]', 1, 1)", [`a${p}`, cycle, p]);
    });
    const r = await submitWoodpeckerAttempt(db, ids, time, { setId, puzzleId: pz[299]!, submittedMoves: ['h5f7'], timeSpentMs: 1 });
    expect(Date.parse(r.cooldownUntil!) - time.nowMs()).toBe(72 * 3_600_000);
    time.advanceHours(73);
    await startNextCycle(db, ids, time, setId);
    expect(await db.get("SELECT 1 FROM audit_log WHERE event = 'WOODPECKER_COOLDOWN_OVERRIDE'")).toBeUndefined();
  });
});

describe('blind submission (FR-TAC-04)', () => {
  it('puzzles at/above the threshold accept only a full submitted line', async () => {
    const { db, time, ids } = await setup();
    await insertPuzzle(db, { id: 'blind', rating: 2300, fen: START_FEN, moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6'] });
    await expect(submitPuzzleAttempt(db, ids, time, { puzzleId: 'blind', mode: 'LADDER', submittedMoves: ['e7e5'], timeSpentMs: 1 }))
      .rejects.toMatchObject({ code: 'BLIND_FULL_LINE_REQUIRED' });
    expect(await db.get('SELECT 1 FROM puzzle_attempts')).toBeUndefined();
    const r = await submitPuzzleAttempt(db, ids, time, { puzzleId: 'blind', mode: 'LADDER', submittedMoves: ['e7e5', 'g1f3', 'b8c6'], timeSpentMs: 1 });
    expect(r).toMatchObject({ correct: true, blind: true });
    expect((await db.get<{ blind_submission: number }>('SELECT blind_submission FROM puzzle_attempts'))!.blind_submission).toBe(1);
    // below threshold: partial interactive line is graded (wrong), not rejected
    await insertPuzzle(db, { id: 'easy', rating: 1500, fen: START_FEN, moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6'] });
    expect((await submitPuzzleAttempt(db, ids, time, { puzzleId: 'easy', mode: 'MOTIF', submittedMoves: ['d7d5'], timeSpentMs: 1 })).correct).toBe(false);
  });
});

describe('ladder, motif drilling, warm-up', () => {
  it('ladder rating moves after attempts and is stored in puzzle_attempts + profile', async () => {
    const { db, time, ids } = await setup();
    await insertPuzzle(db, { id: 'x1', rating: 1700 });
    await insertPuzzle(db, { id: 'x2', rating: 1500 });
    const win = await submitPuzzleAttempt(db, ids, time, { puzzleId: 'x1', mode: 'LADDER', submittedMoves: ['h5f7'], timeSpentMs: 1 });
    expect(win.ratingAfter).toBeGreaterThan(win.ratingBefore);
    const loss = await submitPuzzleAttempt(db, ids, time, { puzzleId: 'x2', mode: 'LADDER', submittedMoves: ['c4f7'], timeSpentMs: 1 });
    expect(loss.ratingAfter).toBeLessThan(loss.ratingBefore);
    const rows = await db.all<{ rating_before: number; rating_after: number }>('SELECT rating_before, rating_after FROM puzzle_attempts ORDER BY attempted_at, rowid');
    expect(rows[0]).toEqual({ rating_before: 1600, rating_after: win.ratingAfter });
    expect((await db.get<{ r: number }>('SELECT calibrated_puzzle_rating AS r FROM player_profile'))!.r).toBe(loss.ratingAfter);
    expect((await failedPuzzles(db)).map((f) => f.puzzle_id)).toEqual(['x2']);
    expect(ladderK(0)).toBe(32);
    expect(ladderK(30)).toBe(16);
  });

  it('motif drilling over-weights the top missed themes', async () => {
    const { db, time, ids } = await setup();
    await insertPuzzles(db, 40, { prefix: 'f', themes: () => ['fork'] });
    await insertPuzzles(db, 40, { prefix: 'p', themes: () => ['pin'] });
    await insertPuzzles(db, 40, { prefix: 'm', themes: () => ['mateIn1'] });
    for (const id of ['f00000', 'f00001', 'f00002', 'p00000']) await submitPuzzleAttempt(db, ids, time, { puzzleId: id, mode: 'MOTIF', submittedMoves: ['c4f7'], timeSpentMs: 1 });
    const w = await motifWeightsFromMisses(db);
    expect(w).toEqual({ fork: 0.75, pin: 0.25 });
    const rng = mulberry32(7);
    const picks: string[] = [];
    for (let i = 0; i < 200; i++) picks.push((await nextMotifPuzzle(db, rng, w))!.puzzle.puzzle_id[0]!);
    const share = (c: string) => picks.filter((x) => x === c).length / picks.length;
    expect(share('f')).toBeGreaterThan(share('p'));
    expect(share('f')).toBeGreaterThan(share('m'));
    expect(share('f')).toBeGreaterThan(0.45);
  });

  it('daily warm-up is capped at 15 minutes and includes failed puzzles first', async () => {
    const { db, time, ids } = await setup();
    await insertPuzzles(db, 30);
    await submitPuzzleAttempt(db, ids, time, { puzzleId: 'p00003', mode: 'LADDER', submittedMoves: ['c4f7'], timeSpentMs: 1 });
    const w = await buildWarmup(db, ids, time);
    expect(w.puzzles.length).toBeLessThanOrEqual(15);
    expect(w.puzzles[0]!.puzzle_id).toBe('p00003');
    await w.submit(['h5f7'], 1000);
    time.ms += WARMUP_CAP_MS;
    expect(w.isOver()).toBe(true);
    await expect(w.submit(['h5f7'], 1000)).rejects.toMatchObject({ code: 'WARMUP_TIME_UP' });
    expect((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM puzzle_attempts WHERE mode = 'WARMUP'"))!.n).toBe(1);
    // failed puzzles stay in the permanent set even after a later correct solve
    expect((await failedPuzzles(db)).map((f) => f.puzzle_id)).toContain('p00003');
  });
});
