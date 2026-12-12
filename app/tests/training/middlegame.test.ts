// Middlegame Crucible services (FR-MID-01..07).
import { seedContent } from '../../src/data/seedContent';
import * as mg from '../../src/domain/middlegame';
import { assessStability } from '../../src/domain/planGenerator';
import type { AnalysisProvider } from '../../src/shared/ports';
import type { AnalysisResult } from '../../src/shared/types';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertGame, seqIds } from './helpers';
import { legalUciMoves as legalMoves } from '../../src/ui/chess';

const key = (fen: string) => fen.split(' ').slice(0, 4).join(' ');
/** Scripted engine: per position the best move and its eval (side to move). Unlisted positions = 0.00. */
function fakeEngine(table: Record<string, { best: string; cp: number }>): AnalysisProvider & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async analyse(fen): Promise<AnalysisResult> {
      calls.push(fen);
      const e = table[key(fen)] ?? { best: 'a1a1', cp: 0 };
      return { fen, depth: 12, engine: 'STOCKFISH_WASM', lines: [{ moves: [e.best], cp: e.cp, mate: null, depth: 12, multipv: 1 }] };
    },
  };
}

async function setup() {
  const db = await freshDb();
  const time = new FakeTime();
  await seedContent(db, { time });
  return { db, time, ids: seqIds('mg') };
}

describe('exercise selection', () => {
  it('opens the exact linked model position even when it is outside the browse page', async () => {
    const { db } = await setup();
    const browse = await mg.listExercises(db, { kind: 'SOLITAIRE', rating: 1600 });
    const template = browse[0]!;
    const addPosition = `INSERT INTO middlegame_exercises(id, pillar, difficulty_rating, fen, side_to_move, solution_tree, strategic_explanation)
      SELECT ?, pillar, ?, fen, side_to_move, solution_tree, strategic_explanation FROM middlegame_exercises WHERE id=?`;
    await db.transaction(async (tx) => {
      for (let i = 0; i < 50; i++) await tx.run(addPosition, [`similar-${i}`, 1600, template.id]);
      await tx.run(addPosition, ['linked-model', 2800, template.id]);
    });
    const options = { kind: 'SOLITAIRE' as const, rating: 1600 };
    const firstPage = await mg.listExercises(db, options);
    expect(firstPage).toHaveLength(50);
    expect(firstPage.some((entry) => entry.id === 'linked-model')).toBe(false);
    expect((await mg.listExercises(db, { ...options, exerciseId: 'linked-model' })).map((entry) => entry.id)).toEqual(['linked-model']);
    expect(await mg.listExercises(db, { ...options, exerciseId: 'missing-model' })).toEqual([]);
    expect(await mg.listExercises(db, { kind: 'BLIND', rating: 1600, exerciseId: 'linked-model' })).toEqual([]);
  });

  it('by pillar, structure, kind, banded to the rating; assessment = one per pillar', async () => {
    const { db } = await setup();
    const px = await mg.listExercises(db, { kind: 'PILLAR', pillar: 'prophylaxis', rating: 1500 });
    expect(px.length).toBe(8);
    expect(px.every((e) => e.pillar === 'PROPHYLAXIS')).toBe(true);
    expect(px[0]!.difficulty_rating).toBe(1500); // closest to the rating first
    const hi = await mg.listExercises(db, { kind: 'PILLAR', pillar: 'prophylaxis', rating: 1700 });
    expect(hi[0]!.difficulty_rating).toBe(1700);
    const carlsbad = await mg.listExercises(db, { kind: 'STRUCTURE', structure: 'CARLSBAD', rating: 1600 });
    expect(carlsbad.length).toBe(3);
    expect((await mg.listExercises(db, { kind: 'STRUCTURE', rating: 1600 })).every((e) => e.structure_tag)).toBe(true);
    expect((await mg.listExercises(db, { kind: 'PILLAR', pillar: 'prophylaxis', rating: 1600, maxDifficulty: 1500 })).every((e) => e.difficulty_rating <= 1500)).toBe(true);
    const blind = await mg.listExercises(db, { kind: 'BLIND', rating: 1600 });
    expect(blind.every((e) => e.pillar === 'BLIND_VISUALISATION')).toBe(true);
    const solitaire = await mg.listExercises(db, { kind: 'SOLITAIRE', rating: 1600 });
    expect(solitaire.length).toBe(13); // engine self-play games shipped (H-8)
    expect(solitaire.every((e) => e.pillar === 'GM_SOLITAIRE')).toBe(true);
    const weekly = await mg.listExercises(db, { kind: 'ASSESSMENT', rating: 1600 });
    expect(new Set(weekly.map((e) => e.pillar)).size).toBe(weekly.length);
    expect(weekly.length).toBe(7); // 8 pillars minus the Chaos arena
    const progress = await mg.pillarProgress(db);
    expect(progress).toHaveLength(5);
    expect(progress.every((pillar) => pillar.total >= 7)).toBe(true);
  });
});

describe('grading', () => {
  it('solution move, engine-checked alternative inside the near-equal band, rejected alternatives', async () => {
    const { db } = await setup();
    const ex = (await mg.getExercise(db, 'ac-win-a-pawn-and-trade'))!;
    expect((await mg.gradeExercise(ex, ['d1d5'])).acceptedBy).toBe('SOLUTION');
    // No engine: only the verified answer can be accepted.
    const noEngine = await mg.gradeExercise(ex, ['g1h1']);
    expect(noEngine.correct).toBe(false);
    expect(noEngine.note).toMatch(/without the engine/);
    // Engine: Kh1 keeps +6.30 vs best +6.34 → accepted; Qg4 drops to +1.00 → rejected.
    const solve = ex.tree.solve_fen;
    const engine = fakeEngine({ [key(solve)]: { best: 'd1d5', cp: 634 } });
    const kh2Fen = '3r2k1/1pq2pp1/7p/p2p4/P7/5Q1P/1P3PP1/3RR2K b - - 3 37';
    engine.analyse = (async (fen: string) => ({ fen, depth: 12, engine: 'STOCKFISH_WASM' as const, lines: [{ moves: ['c7c2'], cp: key(fen) === key(solve) ? 634 : key(fen) === key(kh2Fen) ? -630 : -100, mate: null, depth: 12, multipv: 1 }] })) as AnalysisProvider['analyse'];
    const alt = await mg.gradeExercise(ex, ['g1h1'], { analysis: engine });
    expect(alt).toMatchObject({ correct: true, acceptedBy: 'ENGINE_NEAR_EQUAL' });
    expect((await mg.gradeExercise(ex, ['f3g4'], { analysis: engine })).correct).toBe(false);
  });

  it('only-move positions accept the single move; listed wrong moves are always wrong', async () => {
    const { db } = await setup();
    const om = (await mg.getExercise(db, 'om-pin-the-queen'))!;
    const nearAll = { analyse: async (fen: string) => ({ fen, depth: 12, engine: 'STOCKFISH_WASM' as const, lines: [{ moves: ['x'], cp: 0, mate: null, depth: 12, multipv: 1 }] }) };
    expect((await mg.gradeExercise(om, ['d1b3'])).correct).toBe(true);
    expect((await mg.gradeExercise(om, ['f2f4'], { analysis: nearAll })).correct).toBe(false);
    const bv = (await mg.getExercise(db, 'bv-long-diagonal-check'))!;
    expect((await mg.gradeExercise(bv, ['b7c8', 'c8c7', 'g3g7'], { analysis: nearAll })).correct).toBe(false);
  });

  it('blind trees: replies come from the solution, the whole line is needed, then graded', async () => {
    const { db, ids, time } = await setup();
    const bv = (await mg.getExercise(db, 'bv-long-diagonal-check'))!;
    expect(mg.requiredSolverMoves(bv)).toBe(2);
    expect(bv.tree.announced_san.length).toBe(6);
    expect(await mg.exerciseReply(bv, ['c5d4'])).toEqual({ replyUci: 'f7g7', done: false });
    expect(await mg.exerciseReply(bv, ['c5d4', 'f7g7', 'g3g7'])).toEqual({ replyUci: null, done: true });
    await expect(mg.submitAttempt(db, ids, time, { exerciseId: bv.id, uciLine: ['c5d4'] })).rejects.toThrow(/whole line/);
    const r = await mg.submitAttempt(db, ids, time, { exerciseId: bv.id, uciLine: ['c5d4', 'f7g7', 'g3g7'], fading: true, timeMs: 42_000 });
    expect(r).toMatchObject({ correct: true, alignment: 1 });
    const row = await db.get<{ blind_mode_used: number; fading_board_used: number; is_passed: number; time_spent_ms: number; submitted_tree: string }>('SELECT * FROM middlegame_attempts WHERE id = ?', [r.attemptId]);
    expect(row).toMatchObject({ blind_mode_used: 1, fading_board_used: 1, is_passed: 1, time_spent_ms: 42_000 });
    expect(JSON.parse(row!.submitted_tree).line).toEqual(['c5d4', 'f7g7', 'g3g7']);
  });

  it('stated plan is stored and scored against the verified explanation (no language model)', async () => {
    const { db, ids, time } = await setup();
    const px = (await mg.getExercise(db, 'px-benoni-stop-b5'))!;
    expect(mg.planScore('Play a4 to stop b5 on the queenside', px)).toBeGreaterThan(0.6);
    expect(mg.planScore('Attack the king with h4', px)).toBeLessThan(0.4);
    const r = await mg.submitAttempt(db, ids, time, { exerciseId: px.id, uciLine: ['a2a4'], plan: 'a4 stops b5 and the queenside space grab' });
    expect(r.correct).toBe(true);
    expect(r.planScore).toBeGreaterThan(0.6);
    expect(r.alignment).toBeGreaterThan(0.85);
    expect(r.explanation).toMatch(/Opponent's idea/);
    expect((await db.get<{ stated_plan: string }>('SELECT stated_plan FROM middlegame_attempts WHERE id = ?', [r.attemptId]))!.stated_plan).toMatch(/a4 stops b5/);
  });
});

describe('weekly assessment → plan (FR-MID-07)', () => {
  it('a weak middlegame week keeps the middlegame boost even when ACPL is stable', async () => {
    const { db, ids, time } = await setup();
    let k = 0;
    for (let w = 0; w < 3; w++) for (let g = 0; g < 2; g++) {
      await insertGame(db, { id: `g${k++}`, completedAt: new Date(time.nowMs() - (w * 7 + 1 + g) * 86_400_000).toISOString(), openingAcpl: 40, middlegameAcpl: 50 });
    }
    expect(await assessStability(db, time)).toEqual({ opening: true, middlegame: true });
    const list = await mg.listExercises(db, { kind: 'PILLAR', pillar: 'prophylaxis', rating: 1600 });
    for (const ex of list.slice(0, 5)) {
      const wrong = legalMoves(ex.tree.solve_fen).find((u) => !ex.tree.accepted_uci.includes(u))!;
      const r = await mg.submitAttempt(db, ids, time, { exerciseId: ex.id, uciLine: [wrong], assessment: true });
      expect(r.correct).toBe(false);
    }
    const a = await mg.weeklyAssessment(db, time);
    expect(a.attempts).toBeGreaterThanOrEqual(5);
    expect(a.needsWork).toBe(true);
    expect(a.weakestPillar).toBe('PROPHYLAXIS');
    expect(await assessStability(db, time)).toEqual({ opening: true, middlegame: false });
  });
});
