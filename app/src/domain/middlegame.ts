// Middlegame Crucible (FR-MID-01..07): exercise selection by pillar / structure / difficulty, grading against the
// build-verified solution tree (+ engine check for alternative first moves inside the near-equal band, FR-COACH-06),
// blind / fading flags, stated-plan capture and scoring, middlegame_attempts rows and the weekly assessment that feeds
// the plan generator (FR-MID-07).
//
// PROPOSED (documented, tunable):
//  * difficulty band: exercises within ±300 of the working rating come first, closest first; unattempted / last-failed first.
//  * required answer: BLIND exercises need the whole solver line of the solution (3-to-6-move trees, FR-MID-03);
//    every other kind is graded on the first move (later moves are shown as the solution line).
//  * alternative first moves: accepted when the engine (device budget) puts them within ΔW < 3% of the best line and the
//    exercise is not an only-move position (FR-MID-05 only accepts the single move).
//  * plan score (GM Solitaire, FR-MID-02): keyword overlap (squares, pieces, strategic terms) between the stated plan and
//    the verified explanation; alignment = 0.7 × move score + 0.3 × plan score when a plan is stated.
//  * weekly assessment: trailing 7 days of attempts; "needs work" when ≥ 5 attempts and pass rate < 60%.
import type { Db, IdSource, TimeSource } from '../shared/platform';
import type { AnalysisProvider } from '../shared/ports';
import type { Color, SearchLimits } from '../shared/types';
import { isNearEqual, lineCp } from './complexityIndex';
import { positionFromFen, uciLineToSan, uciToMove } from './featureExtractor';
import { makeFen } from 'chessops/fen';
import { localDate } from './calibration';
import { STANDARD_START_FEN } from './startPosition';
import { stdUci } from './srsScheduler';
import { publicModelCheckpoint, type ModelAssessment, type ModelCheckpoint, type PackedModelCheckpoint } from './modelReplay';

export type MgKind = 'PILLAR' | 'BLIND' | 'SOLITAIRE' | 'ONLY_MOVE' | 'STRUCTURE' | 'CHAOS' | 'ASSESSMENT';
export type MgPillar = 'PROPHYLAXIS' | 'PAWN_STRUCTURE' | 'DYNAMIC_IMBALANCE' | 'PIECE_IMPROVEMENT' | 'ADVANTAGE_CONVERSION'
  | 'BLIND_VISUALISATION' | 'ONLY_MOVE_GAUNTLET' | 'GM_SOLITAIRE' | 'CHAOS_IMBALANCE' | 'WEEKLY_ASSESSMENT';

/** FR-MID-04: the 5 Elite Pillars (UI ids are lower-case). */
export const ELITE_PILLARS: ReadonlyArray<{ id: string; pillar: MgPillar; name: string; plain: string }> = [
  { id: 'prophylaxis', pillar: 'PROPHYLAXIS', name: 'Prophylaxis', plain: 'Ask "what does my opponent want?" and stop it before it happens.' },
  { id: 'pawn_structure', pillar: 'PAWN_STRUCTURE', name: 'Pawn structures & breaks', plain: 'Know which pawn move opens the position for you, and when.' },
  { id: 'dynamic_imbalance', pillar: 'DYNAMIC_IMBALANCE', name: 'Dynamic imbalances & sacrifices', plain: 'Give up material when activity and attack are worth more.' },
  { id: 'piece_improvement', pillar: 'PIECE_IMPROVEMENT', name: 'Piece improvement & weak squares', plain: 'Find your worst piece, give it a better square, avoid bad trades.' },
  { id: 'advantage_conversion', pillar: 'ADVANTAGE_CONVERSION', name: 'Conversion & attack vs defence', plain: 'Turn an advantage into a win without giving counterplay.' },
];

const KIND_PILLAR: Partial<Record<MgKind, MgPillar>> = {
  BLIND: 'BLIND_VISUALISATION', ONLY_MOVE: 'ONLY_MOVE_GAUNTLET', SOLITAIRE: 'GM_SOLITAIRE', CHAOS: 'CHAOS_IMBALANCE',
};

const isScored = (alias: 'a' | 'a2' | 'b' | 'c') => `COALESCE(json_extract(${alias}.submitted_tree, '$.modelMove'), '') <> 'UNSCORED'`;

export const DIFFICULTY_BAND = 300;
export const NEEDS_WORK_MIN_ATTEMPTS = 5;
export const NEEDS_WORK_PASS_RATE = 0.6;
const DAY_MS = 86_400_000;

export interface SolutionTree {
  format: string; start_fen: string; announced_san: string[]; announced_uci: string[]; solve_fen: string; solver_side: Color;
  best_move_san: string; best_move_uci: string; accepted_uci: string[]; mainline_san: string[]; mainline_uci: string[];
  wrong_uci: string[]; only_move: boolean;
}
export interface ExerciseRow {
  id: string; pillar: MgPillar; structure_tag: string | null; eco_code: string | null; difficulty_rating: number; calc_depth_plies: number | null;
  fen: string; side_to_move: Color; prophylaxis_prompt: string | null; prophylaxis_answer: string | null; solution_tree: string;
  strategic_explanation: string; content_item_id: string | null;
}
export interface Exercise extends Omit<ExerciseRow, 'solution_tree'> { tree: SolutionTree; title: string; prompt: string; model?: ModelCheckpoint }

const parseTree = (s: string): SolutionTree => JSON.parse(s) as SolutionTree;
const contentBody = (s: string | null): { prompt?: string; model_checkpoint?: PackedModelCheckpoint } => {
  try { return JSON.parse(s ?? '{}') ?? {}; } catch { return {}; }
};

/** Number of solver moves the player must give before grading. */
export function requiredSolverMoves(ex: Pick<Exercise, 'pillar' | 'tree'>): number {
  if (ex.pillar !== 'BLIND_VISUALISATION') return 1;
  return Math.max(1, Math.ceil(ex.tree.mainline_uci.length / 2));
}

async function loadRows(db: Db, where: string, params: unknown[]): Promise<Exercise[]> {
  const rows = await db.all<ExerciseRow & { title: string | null; body: string | null }>(
    `SELECT e.*, c.title AS title, c.body AS body FROM middlegame_exercises e
     LEFT JOIN content_items c ON c.id = e.content_item_id
     WHERE (e.content_item_id IS NULL OR c.published = 1) AND ${where}`, params);
  return rows.map((r) => {
    const body = contentBody(r.body), model = r.pillar === 'GM_SOLITAIRE' ? body.model_checkpoint : undefined;
    const { solution_tree, body: _b, title, ...rest } = r;
    return { ...rest, tree: parseTree(solution_tree), title: model?.gameTitle ?? title ?? r.id,
      prompt: model ? 'Choose your plan, then play your move.' : String(body.prompt ?? ''),
      ...(model ? { model: publicModelCheckpoint(model), prophylaxis_prompt: null } : {}) };
  });
}

export async function getExercise(db: Db, id: string): Promise<Exercise | null> {
  return (await loadRows(db, 'e.id = ?', [id]))[0] ?? null;
}

/** ECO codes of the player's repertoire (structures his repertoire produces come first, FR-MID-01). */
async function repertoireEcos(db: Db): Promise<Set<string>> {
  const rows = await db.all<{ eco_code: string }>('SELECT DISTINCT n.eco_code FROM repertoire_nodes n JOIN repertoires r ON r.id = n.repertoire_id WHERE r.is_active = 1 AND n.eco_code IS NOT NULL');
  return new Set(rows.map((r) => r.eco_code.toUpperCase()));
}

export interface ListOptions { kind: MgKind; pillar?: string; structure?: string; rating: number; minDifficulty?: number; maxDifficulty?: number; limit?: number; now?: string; exerciseId?: string }

/** Exercises for a UI section, banded to the player's rating. */
export async function listExercises(db: Db, o: ListOptions): Promise<Exercise[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (o.kind === 'PILLAR') {
    const p = ELITE_PILLARS.find((x) => x.id === o.pillar || x.pillar === o.pillar);
    if (p) { where.push('e.pillar = ?'); params.push(p.pillar); } else { where.push(`e.pillar IN (${ELITE_PILLARS.map(() => '?').join(',')})`); params.push(...ELITE_PILLARS.map((x) => x.pillar)); }
  } else if (o.kind === 'STRUCTURE') {
    where.push('e.structure_tag IS NOT NULL');
  } else if (o.kind === 'ASSESSMENT') {
    where.push(`e.pillar NOT IN ('CHAOS_IMBALANCE', 'GM_SOLITAIRE')`);
  } else {
    where.push('e.pillar = ?'); params.push(KIND_PILLAR[o.kind]!);
  }
  if (o.structure) { where.push('e.structure_tag = ?'); params.push(o.structure); }
  if (o.minDifficulty !== undefined) { where.push('e.difficulty_rating >= ?'); params.push(o.minDifficulty); }
  if (o.maxDifficulty !== undefined) { where.push('e.difficulty_rating <= ?'); params.push(o.maxDifficulty); }
  // A model link identifies a single published exercise independently of the browse ranking.
  if (o.exerciseId !== undefined) {
    where.push('e.id = ?'); params.push(o.exerciseId);
    return loadRows(db, where.join(' AND '), params);
  }
  const all = await loadRows(db, where.join(' AND '), params);
  const last = new Map((await db.all<{ exercise_id: string; is_passed: number; n: number }>(
    `SELECT a.exercise_id, a.is_passed, (SELECT COUNT(*) FROM middlegame_attempts b WHERE b.exercise_id = a.exercise_id AND ${isScored('b')}) AS n
     FROM middlegame_attempts a WHERE ${isScored('a')} AND a.rowid =
       (SELECT MAX(rowid) FROM middlegame_attempts c WHERE c.exercise_id = a.exercise_id AND ${isScored('c')})`)).map((r) => [r.exercise_id, r]));
  const ecos = o.kind === 'STRUCTURE' ? await repertoireEcos(db) : new Set<string>();
  const score = (e: Exercise) => {
    const a = last.get(e.id);
    const freshness = !a ? 0 : a.is_passed ? 2 : 1; // unseen first, then last-failed, then passed
    const inBand = Math.abs(e.difficulty_rating - o.rating) <= DIFFICULTY_BAND ? 0 : 1;
    const fromRepertoire = e.eco_code && ecos.has(e.eco_code.toUpperCase()) ? 0 : 1;
    return [fromRepertoire, freshness, inBand, Math.abs(e.difficulty_rating - o.rating)];
  };
  const sorted = all.map((e) => ({ e, k: score(e) })).sort((a, b) => {
    for (let i = 0; i < a.k.length; i++) if (a.k[i] !== b.k[i]) return a.k[i]! - b.k[i]!;
    return a.e.id < b.e.id ? -1 : 1;
  }).map((x) => x.e);
  if (o.kind === 'ASSESSMENT') {
    // One exercise per pillar near the player's level (weekly check, FR-MID-07).
    const seen = new Set<string>();
    return sorted.filter((e) => (seen.has(e.pillar) ? false : (seen.add(e.pillar), true))).slice(0, o.limit ?? 8);
  }
  return sorted.slice(0, o.limit ?? 50);
}

// ------------------------------------------------------------------------------------------------ grading
export interface GradeOptions { analysis?: AnalysisProvider | null; limits?: SearchLimits; beforeModelWrite?: () => Promise<void> }
export interface GradeResult {
  correct: boolean; complete: boolean; acceptedBy: 'SOLUTION' | 'ENGINE_NEAR_EQUAL' | null; failedAtPly: number | null;
  solverMovesMatched: number; solverMovesRequired: number; expectedSan: string; solutionSan: string[]; note: string | null;
  verificationUnavailable?: boolean;
}
const NEAR_EQUAL_NOTE = 'Your move is not the book answer, but the engine rates it as just as good.';
const UNSCORED_NOTE = 'Only the verified answer can be accepted without the engine.';

function playLine(fen: string, line: readonly string[]): string[] | null {
  const pos = positionFromFen(fen);
  const fens = [fen];
  for (const u of line) {
    const mv = uciToMove(pos, u);
    if (!mv || !pos.isLegal(mv)) return null;
    pos.play(mv);
    fens.push(makeFen(pos.toSetup()));
  }
  return fens;
}

const isMate = (fen: string) => positionFromFen(fen).isCheckmate();

/** Engine near-equal check (FR-COACH-06 band) for an alternative move at `fen`. null = no engine available. */
async function nearEqual(fen: string, uci: string, o: GradeOptions): Promise<boolean | null> {
  if (!o.analysis) return null;
  const limits = o.limits ?? { depth: 14 };
  const before = await o.analysis.analyse(fen, { ...limits, multiPv: 1 });
  const best = before.lines[0];
  if (!best) return null;
  if (limits.history && (before.fen !== fen || before.engine === 'LICHESS_CLOUD' || !best.moves[0]
    || !uciToMove(positionFromFen(fen), best.moves[0]) || (best.cp === null && best.mate === null))) return null;
  if (best.moves[0] === uci) return true;
  const after = playLine(fen, [uci]);
  if (!after) return false;
  if (isMate(after[1]!)) return true;
  const history = limits.history ? { ...limits.history, moves: [...limits.history.moves, uci] } : undefined;
  const res = await o.analysis.analyse(after[1]!, { ...limits, multiPv: 1, ...(history ? { history } : {}) });
  const l = res.lines[0];
  if (!l) return null;
  if (limits.history && (res.fen !== after[1] || res.engine !== before.engine || best.depth !== l.depth || !l.moves[0]
    || !uciToMove(positionFromFen(after[1]!), l.moves[0]) || (l.cp === null && l.mate === null))) return null;
  return isNearEqual(lineCp(best), -lineCp(l));
}

/** Grades a submitted line (from solve_fen: solver, reply, solver, …). */
export async function gradeExercise(ex: Exercise, submitted: readonly string[], o: GradeOptions = {}): Promise<GradeResult> {
  const t = ex.tree;
  const required = requiredSolverMoves(ex);
  const base = {
    solverMovesRequired: required, expectedSan: t.best_move_san, solutionSan: t.mainline_san.length ? t.mainline_san : [t.best_move_san],
  };
  const fens = playLine(t.solve_fen, submitted);
  if (!fens || submitted.length === 0) return { ...base, correct: false, complete: submitted.length > 0, acceptedBy: null, failedAtPly: 0, solverMovesMatched: 0, note: submitted.length ? 'Illegal move in the submitted line.' : null };
  const solverGiven = Math.ceil(submitted.length / 2);
  if (solverGiven < required) {
    return { ...base, correct: false, complete: false, acceptedBy: null, failedAtPly: submitted.length, solverMovesMatched: 0, note: 'Give the whole line before it is graded (blind exercise).' };
  }
  let acceptedBy: GradeResult['acceptedBy'] = null;
  let onMainline = true;
  let matched = 0;
  let note: string | null = null;
  for (let i = 0; i < submitted.length && Math.floor(i / 2) < required; i += 2) {
    const uci = submitted[i]!;
    const fen = fens[i]!;
    if (i > 0 && submitted[i - 1] !== t.mainline_uci[i - 1]) onMainline = false;
    if (i === 0) {
      if (t.wrong_uci.includes(uci)) return { ...base, correct: false, complete: true, acceptedBy: null, failedAtPly: 0, solverMovesMatched: 0, note: null };
      if (t.accepted_uci.includes(uci)) { acceptedBy = 'SOLUTION'; if (uci !== t.mainline_uci[0]) onMainline = false; matched++; continue; }
      if (t.only_move) return { ...base, correct: false, complete: true, acceptedBy: null, failedAtPly: 0, solverMovesMatched: 0, note: 'Only one move works here.' };
      const ok = await nearEqual(fen, uci, o);
      if (ok) { acceptedBy = 'ENGINE_NEAR_EQUAL'; onMainline = false; matched++; note = NEAR_EQUAL_NOTE; continue; }
      return { ...base, correct: false, complete: true, acceptedBy: null, failedAtPly: 0, solverMovesMatched: 0,
        note: ok === null ? UNSCORED_NOTE : null,
        ...(ok === null ? { verificationUnavailable: true } : {}) };
    }
    if (onMainline && uci === t.mainline_uci[i]) { matched++; continue; }
    if (isMate(fens[i + 1]!)) { matched++; continue; }
    const ok = await nearEqual(fen, uci, o);
    if (ok) { matched++; onMainline = false; continue; }
    return { ...base, correct: false, complete: true, acceptedBy, failedAtPly: i, solverMovesMatched: matched, note };
  }
  return { ...base, correct: true, complete: true, acceptedBy, failedAtPly: null, solverMovesMatched: matched, note };
}

/** Opponent reply for multi-move (blind) exercises: the solution reply while on the mainline, else the engine's move. */
export async function exerciseReply(ex: Exercise, line: readonly string[], o: GradeOptions = {}): Promise<{ replyUci: string | null; done: boolean }> {
  const fens = playLine(ex.tree.solve_fen, line);
  if (!fens) throw new Error('Illegal move');
  if (line.length % 2 === 0) return { replyUci: null, done: false };
  if (Math.ceil(line.length / 2) >= requiredSolverMoves(ex)) return { replyUci: null, done: true };
  const fen = fens[fens.length - 1]!;
  const pos = positionFromFen(fen);
  if (pos.isEnd()) return { replyUci: null, done: true };
  const onMain = line.every((u, i) => ex.tree.mainline_uci[i] === u);
  const main = ex.tree.mainline_uci[line.length];
  if (onMain && main) return { replyUci: main, done: false };
  if (o.analysis) {
    const r = await o.analysis.analyse(fen, { ...(o.limits ?? { depth: 12 }), multiPv: 1 });
    const mv = r.bestMove ?? r.lines[0]?.moves[0];
    if (mv) return { replyUci: mv, done: false };
  }
  for (const [from, dests] of pos.allDests()) for (const to of dests) return { replyUci: uciOf(from, to, pos), done: false };
  return { replyUci: null, done: true };
}

function uciOf(from: number, to: number, pos: ReturnType<typeof positionFromFen>): string {
  const f = (s: number) => 'abcdefgh'[s & 7]! + String((s >> 3) + 1);
  const piece = pos.board.get(from);
  const promo = piece?.role === 'pawn' && ((to >> 3) === 7 || (to >> 3) === 0) ? 'q' : '';
  return f(from) + f(to) + promo;
}

// ------------------------------------------------------------------------------------------------ plan score
const PIECES = ['king', 'queen', 'rook', 'bishop', 'knight', 'pawn'];
const TERMS = ['attack', 'defend', 'defence', 'defense', 'trade', 'exchange', 'break', 'outpost', 'castle', 'file', 'diagonal', 'blockade', 'prevent',
  'stop', 'space', 'centre', 'center', 'kingside', 'queenside', 'majority', 'minority', 'passed', 'isolated', 'weak', 'sacrifice', 'pressure', 'push',
  'open', 'close', 'improve', 'reroute', 'activate', 'endgame', 'mate', 'king safety', 'counterplay', 'initiative', 'pin', 'fork'];

export function planKeywords(text: string): Set<string> {
  const t = text.toLowerCase();
  const out = new Set<string>();
  for (const m of t.matchAll(/\b[a-h][1-8]\b/g)) out.add(m[0]);
  for (const m of t.matchAll(/\b[a-h]-?pawn\b|\b[a-h]-file\b/g)) out.add(m[0].replace('-', ''));
  for (const p of PIECES) if (t.includes(p)) out.add(p);
  for (const w of TERMS) if (t.includes(w)) out.add(w === 'defense' || w === 'defence' ? 'defend' : w === 'center' ? 'centre' : w);
  return out;
}

/** 0..1 overlap between the stated plan and the verified explanation (deterministic; no language model). */
export function planScore(plan: string, ex: Pick<Exercise, 'strategic_explanation' | 'prophylaxis_answer'>): number {
  const mine = planKeywords(plan);
  const ref = planKeywords(`${ex.strategic_explanation} ${ex.prophylaxis_answer ?? ''}`);
  if (!mine.size || !ref.size) return 0;
  let hit = 0;
  for (const k of mine) if (ref.has(k)) hit++;
  return Math.min(1, hit / Math.min(3, ref.size));
}

// ------------------------------------------------------------------------------------------------ attempts
export interface SubmitInput {
  exerciseId: string; uciLine: string[]; plan?: string; planChoiceId?: string; receiptId?: string; blind?: boolean; fading?: boolean; timeMs?: number; assessment?: boolean;
}
export interface SubmitOutput extends GradeResult { attemptId: string; alignment: number | null; planScore: number | null; explanation: string; exercise: Exercise; modelAssessment?: ModelAssessment }

function sameModelMove(fen: string, chosenUci: string, recordedUci: string): boolean {
  const pos = positionFromFen(fen), chosen = uciToMove(pos, chosenUci), recorded = uciToMove(pos, recordedUci);
  return !!chosen && !!recorded && chosen.from === recorded.from && chosen.to === recorded.to && chosen.promotion === recorded.promotion;
}

function modelChoice(ex: Exercise, model: PackedModelCheckpoint, input: SubmitInput): { choiceId: string; uci: string } {
  const choice = model.planChoices.find((plan) => plan.id === input.planChoiceId);
  if (!choice) throw new Error('Choose the plan you would follow before playing your move.');
  const pos = positionFromFen(ex.tree.solve_fen), uci = input.uciLine[0];
  const move = uci && uciToMove(pos, uci);
  if (input.uciLine.length !== 1 || !move) throw new Error('Choose one legal move from this position.');
  return { choiceId: choice.id, uci: stdUci(pos, move) };
}

function modelVerdict(ex: Exercise, model: PackedModelCheckpoint, choiceId: string, uci: string, grade: GradeResult): ModelAssessment {
  return {
    move: grade.acceptedBy === 'SOLUTION' ? 'VERIFIED_SOLUTION' : grade.acceptedBy === 'ENGINE_NEAR_EQUAL' ? 'ENGINE_NEAR_EQUAL'
      : grade.verificationUnavailable ? 'UNSCORED' : 'OUTSIDE_VERIFIED_BAND',
    planMatched: choiceId === model.acceptedPlanId,
    referencePlan: model.planChoices.find(({ id }) => id === model.acceptedPlanId)!.label,
    evidence: model.evidence,
    recorded: model.recorded ? { san: model.recorded.san, status: sameModelMove(ex.tree.solve_fen, uci, model.recorded.uci) ? 'MATCH' : 'DIFFERENT' } : { status: 'UNAVAILABLE' },
    nextExerciseId: model.nextExerciseId, replay: model.replay,
  };
}

async function assessModel(ex: Exercise, model: PackedModelCheckpoint, input: SubmitInput, o: GradeOptions): Promise<{ grade: GradeResult; assessment: ModelAssessment }> {
  const { choiceId, uci } = modelChoice(ex, model, input);
  const history = { startingFen: STANDARD_START_FEN, moves: model.originUci };
  let grade: GradeResult;
  try { grade = await gradeExercise(ex, [uci], { ...o, limits: { ...(o.limits ?? { depth: 14 }), history } }); }
  catch { grade = await gradeExercise(ex, [uci]); }
  await o.beforeModelWrite?.();
  return { grade, assessment: modelVerdict(ex, model, choiceId, uci, grade) };
}

function attemptOutput(ex: Exercise, grade: GradeResult, attemptId: string, alignment: number | null, planScore: number | null, modelAssessment?: ModelAssessment): SubmitOutput {
  const parts = modelAssessment ? [modelAssessment.referencePlan, ...modelAssessment.evidence] : [ex.strategic_explanation];
  if (!modelAssessment && ex.prophylaxis_answer) parts.unshift(`Opponent's idea: ${ex.prophylaxis_answer}`);
  if (grade.note) parts.unshift(grade.note);
  if (!modelAssessment && planScore !== null) parts.push(`Plan match: ${Math.round(planScore * 100)}%.`);
  return { ...grade, attemptId, alignment, planScore, explanation: parts.join(' '), exercise: ex, ...(modelAssessment ? { modelAssessment } : {}) };
}

async function existingModelReceipt(db: Db, ex: Exercise, model: PackedModelCheckpoint, input: SubmitInput, attemptId: string): Promise<SubmitOutput | null> {
  const saved = await db.get<{ exercise_id: string; alignment_score: number | null; submitted_tree: string }>(
    'SELECT exercise_id, alignment_score, submitted_tree FROM middlegame_attempts WHERE id=?', [attemptId]);
  if (!saved) return null;
  const { choiceId, uci } = modelChoice(ex, model, input);
  const body = JSON.parse(saved.submitted_tree) as { planChoiceId?: string; line?: string[]; modelMove?: ModelAssessment['move'] };
  const move = body.modelMove;
  if (saved.exercise_id !== ex.id || body.planChoiceId !== choiceId || body.line?.length !== 1 || !sameModelMove(ex.tree.solve_fen, body.line[0]!, uci)
    || !move || !['VERIFIED_SOLUTION', 'ENGINE_NEAR_EQUAL', 'OUTSIDE_VERIFIED_BAND', 'UNSCORED'].includes(move)) {
    throw new Error('This model answer receipt was already used for a different choice.');
  }
  const acceptedBy = move === 'VERIFIED_SOLUTION' ? 'SOLUTION' : move === 'ENGINE_NEAR_EQUAL' ? 'ENGINE_NEAR_EQUAL' : null;
  const grade: GradeResult = { correct: acceptedBy !== null, complete: true, acceptedBy, failedAtPly: acceptedBy ? null : 0,
    solverMovesMatched: Number(acceptedBy !== null), solverMovesRequired: 1,
    expectedSan: ex.tree.best_move_san, solutionSan: ex.tree.mainline_san.length ? ex.tree.mainline_san : [ex.tree.best_move_san],
    note: move === 'UNSCORED' ? UNSCORED_NOTE : move === 'ENGINE_NEAR_EQUAL' ? NEAR_EQUAL_NOTE : null,
    ...(move === 'UNSCORED' ? { verificationUnavailable: true } : {}) };
  const assessment = modelVerdict(ex, model, choiceId, uci, grade);
  return attemptOutput(ex, grade, attemptId, saved.alignment_score, Number(assessment.planMatched), assessment);
}

export async function submitAttempt(db: Db, ids: IdSource, time: TimeSource, input: SubmitInput, o: GradeOptions = {}): Promise<SubmitOutput> {
  const ex = await getExercise(db, input.exerciseId);
  if (!ex) throw new Error('Unknown exercise');
  const blindRequired = ex.pillar === 'BLIND_VISUALISATION';
  const row = ex.model && await db.get<{ body: string }>('SELECT body FROM content_items WHERE id=? AND published=1', [ex.content_item_id]);
  const model = row ? contentBody(row.body).model_checkpoint : undefined;
  if (ex.model && !model) throw new Error('This model position is unavailable. Open it again.');
  if (model && input.receiptId !== undefined && !/^[a-zA-Z0-9-]{1,80}$/.test(input.receiptId)) throw new Error('This model answer has an invalid receipt. Open the position again.');
  const receipt = model && input.receiptId ? `model-${input.receiptId}` : null;
  if (receipt && model) {
    const existing = await existingModelReceipt(db, ex, model, input, receipt);
    if (existing) { await o.beforeModelWrite?.(); return existing; }
  }
  const assessed = model ? await assessModel(ex, model, input, o) : null;
  const g = assessed?.grade ?? await gradeExercise(ex, input.uciLine, o);
  if (!g.complete && blindRequired) throw new Error('Blind exercises are graded only after you give the whole line.');
  const moveScore = g.solverMovesRequired ? g.solverMovesMatched / g.solverMovesRequired : 0;
  const ps = assessed ? Number(assessed.assessment.planMatched) : input.plan && input.plan.trim() ? planScore(input.plan, ex) : null;
  const alignment = assessed?.assessment.move === 'UNSCORED' ? null : Math.round((ps === null ? moveScore : 0.7 * moveScore + 0.3 * ps) * 1000) / 1000;
  const attemptId = receipt ?? ids.newId();
  const week = weekStartOf(time.nowIso());
  const write = await db.run(
    `INSERT INTO middlegame_attempts (id, exercise_id, blind_mode_used, fading_board_used, submitted_tree, stated_plan, is_passed, alignment_score, time_spent_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${receipt ? ' ON CONFLICT(id) DO NOTHING' : ''}`,
    [attemptId, ex.id, input.blind || blindRequired ? 1 : 0, input.fading ? 1 : 0,
      JSON.stringify({ line: input.uciLine, acceptedBy: g.acceptedBy, ...(input.assessment ? { assessmentWeek: week } : {}),
        ...(assessed ? { planChoiceId: input.planChoiceId, modelRubricVersion: 1, modelMove: assessed.assessment.move, planMatched: assessed.assessment.planMatched,
          recordedMatch: assessed.assessment.recorded.status } : {}) }),
      model?.planChoices.find((choice) => choice.id === input.planChoiceId)?.label ?? (input.plan?.trim() || null), g.correct ? 1 : 0, alignment, Math.max(0, Math.round(input.timeMs ?? 0)), time.nowIso()]);
  if (receipt && model && write.changes === 0) {
    const existing = await existingModelReceipt(db, ex, model, input, receipt);
    if (!existing) throw new Error('The saved model answer could not be read. Try again.');
    await o.beforeModelWrite?.();
    return existing;
  }
  return attemptOutput(ex, g, attemptId, alignment, ps, assessed?.assessment);
}

export async function pillarProgress(db: Db): Promise<Array<{ id: string; name: string; plain: string; done: number; total: number }>> {
  const out = [];
  for (const p of ELITE_PILLARS) {
    const total = Number((await db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM middlegame_exercises e LEFT JOIN content_items c ON c.id = e.content_item_id WHERE e.pillar = ? AND (e.content_item_id IS NULL OR c.published = 1)`, [p.pillar]))?.c ?? 0);
    const done = Number((await db.get<{ c: number }>(
      'SELECT COUNT(DISTINCT a.exercise_id) AS c FROM middlegame_attempts a JOIN middlegame_exercises e ON e.id = a.exercise_id WHERE e.pillar = ? AND a.is_passed = 1', [p.pillar]))?.c ?? 0);
    out.push({ id: p.id, name: p.name, plain: p.plain, done, total });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ weekly assessment
export function weekStartOf(iso: string): string {
  const d = new Date(`${localDate(iso)}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - dow * DAY_MS).toISOString().slice(0, 10);
}

export interface WeeklyAssessment {
  since: string; attempts: number; passed: number; passRate: number | null;
  byPillar: Array<{ pillar: string; attempts: number; passRate: number }>; weakestPillar: string | null; needsWork: boolean;
  blindAccuracy: number | null; avgAlignment: number | null;
}

/** FR-MID-07: trailing-7-day middlegame assessment (feeds planGenerator.assessStability). */
export async function weeklyAssessment(db: Db, time: TimeSource): Promise<WeeklyAssessment> {
  const since = new Date(time.nowMs() - 7 * DAY_MS).toISOString();
  const rows = await db.all<{ pillar: string; is_passed: number; blind_mode_used: number; alignment_score: number | null }>(
    `SELECT e.pillar, a.is_passed, a.blind_mode_used, a.alignment_score FROM middlegame_attempts a JOIN middlegame_exercises e ON e.id = a.exercise_id
     WHERE a.created_at >= ? AND ${isScored('a')} AND a.rowid = (SELECT a2.rowid FROM middlegame_attempts a2
       WHERE a2.exercise_id = a.exercise_id AND ${isScored('a2')} ORDER BY a2.created_at, a2.rowid LIMIT 1)`, [since]);
  const by = new Map<string, { n: number; p: number }>();
  for (const r of rows) { const s = by.get(r.pillar) ?? { n: 0, p: 0 }; s.n++; s.p += r.is_passed; by.set(r.pillar, s); }
  const byPillar = [...by.entries()].map(([pillar, s]) => ({ pillar, attempts: s.n, passRate: s.p / s.n })).sort((a, b) => a.passRate - b.passRate || b.attempts - a.attempts);
  const passed = rows.reduce((a, r) => a + r.is_passed, 0);
  const blind = rows.filter((r) => r.blind_mode_used === 1);
  const al = rows.filter((r) => r.alignment_score !== null);
  const passRate = rows.length ? passed / rows.length : null;
  return {
    since, attempts: rows.length, passed, passRate, byPillar, weakestPillar: byPillar.find((b) => b.attempts >= 2)?.pillar ?? null,
    needsWork: rows.length >= NEEDS_WORK_MIN_ATTEMPTS && (passRate ?? 1) < NEEDS_WORK_PASS_RATE,
    blindAccuracy: blind.length ? blind.reduce((a, r) => a + r.is_passed, 0) / blind.length : null,
    avgAlignment: al.length ? al.reduce((a, r) => a + r.alignment_score!, 0) / al.length : null,
  };
}

export function solutionSanFrom(fen: string, uci: string[]): string[] { return uciLineToSan(fen, uci); }
