// Real adapters for the UI's training / plans / analytics contracts over TRAINING's domain modules.
// Methods without a backend throw the injected NotImplementedError (never fake data).
import type { Db, IdSource, TimeSource } from '../shared/platform';
import { APP_NAME } from '../shared/branding';
import type { Color, DeviceBudgets, MistakeTier, Phase, SearchLimits, TimeFlag } from '../shared/types';
import type { AnalysisProvider, ExplorerPort, TablebasePort } from '../shared/ports';
import * as mg from '../domain/middlegame';
import { checkClockPressureMove, checkPublishedPressureExercise, listClockPressurePositions, listPublishedPressureExercises } from '../domain/clockPressure';
import * as eg from '../domain/endgames';
import * as lab from '../domain/openingsLab';
import { playableKillPrep, storedKillPrep } from '../domain/dossier';
import { ecoInSpec } from '../data/seedContent';
import type { BackgroundJobs } from './backgroundJobs';
import { NoveltyJobs } from './noveltyJobs';
import { attachOpeningBriefings } from '../data/seedContent';
import { buildPdf, type PdfBlock } from '../services/pdfWriter';
import * as cal from '../domain/calibration';
import * as wp from '../domain/woodpecker';
import { isCorrectJournalAnswer, journalReply } from '../domain/journal';
import { createFailedReplay } from '../domain/failedReplay';
import * as plan from '../domain/planGenerator';
import { KPI_SPECS } from '../domain/readinessEngine';
import { STANDARD_START_SQL } from '../domain/startPosition';
import { getWeeklyPlan } from '../domain/planGenerator';
import { addShockToRepertoire, bridgeTailForCard, getNode, type SrsSession, type SessionItem } from '../domain/srsScheduler';
import { detectPhase, uciLineToSan } from '../domain/featureExtractor';
import { positionKey } from '../domain/drawRules';
import { readStoredOpeningDebriefs } from './openingDebrief';
import type { TrainingServices as CoreTraining } from '../services/trainingServices';
import type {
  AnalyticsService, ArsenalSummary, CalibrationStatus, DrillReply, EndgamePosition, JournalItem, MiddlegameExercise, MiddlegameKind, OpeningDebrief,
  PlansService, Puzzle, SessionStepKind, SrsCard, TodayPlan, Tournament, TrainingServices, WarRoomData, WoodpeckerState, RouteName, TacticsPuzzleAttempt, TacticsPuzzleMode, TrendPoint,
} from '../ui/services';

type NotImpl = (method: string, why: string) => Error;
const turnOf = (fen: string): Color => (fen.split(' ')[1] === 'b' ? 'BLACK' : 'WHITE');
const fullmove = (fen: string) => Number(fen.split(' ')[5] ?? '1') || 1;
const json = <T>(t: unknown, fb: T): T => { try { return t == null ? fb : (JSON.parse(String(t)) as T); } catch { return fb; } };
const SHOCK_SAVE_THRESHOLD = 7;

function toPuzzle(p: wp.PuzzleRow, blindThreshold: number): Puzzle {
  const { fen, solution } = wp.puzzleStart(p);
  return {
    id: p.puzzle_id, fen, rating: p.rating, themes: json<string[]>(p.themes, []), playerColor: turnOf(fen), blind: wp.isBlindPuzzle(p.rating, blindThreshold),
    moves: Math.ceil(solution.length / 2),
  };
}

/**
 * Multi-move puzzle driver (FR-TAC-04, §3.7): after each player move, the solution's forced reply is auto-played.
 * Normal puzzles stop as soon as the player leaves the solution (immediate feedback). Silent mode (blind submissions at
 * or above the threshold, and the calibration test) never reveals correctness: off the solution the engine answers
 * ("branching engine replies") and the whole line is graded at the end.
 */
export async function puzzleReply(p: wp.PuzzleRow, line: readonly string[], silent: boolean, analysis: AnalysisProvider | null, limits: SearchLimits): Promise<DrillReply> {
  const { fen: start, solution } = wp.puzzleStart(p);
  const { fen, terminal } = wp.replayPuzzleLine(start, line);
  if (terminal || line.length >= solution.length) return { replyUci: null, done: true };
  if (line.length % 2 === 0) return { replyUci: null, done: false };
  const onTrack = line.every((u, i) => u === solution[i]);
  if (!onTrack && !silent) return { replyUci: null, done: true };
  const retry = () => new Error('The next move could not be prepared. Try again.');
  let replyUci = onTrack ? solution[line.length] : undefined;
  try {
    if (!replyUci && analysis) {
      const r = await analysis.analyse(fen, { ...limits, history: { startingFen: start, moves: [...line] }, multiPv: 1 });
      replyUci = r.bestMove ?? r.lines[0]?.moves[0];
    }
    if (replyUci) {
      const reply = wp.replayPuzzleLine(start, [...line, replyUci]);
      return { replyUci, done: !!reply.terminal || line.length + 1 >= solution.length };
    }
  } catch {
    throw retry();
  }
  throw retry();
}

function exerciseView(e: mg.Exercise, kind: MiddlegameKind): MiddlegameExercise {
  const side = e.tree.solver_side === 'WHITE' ? 'White' : 'Black';
  const announced = e.tree.announced_san;
  let prompt = e.prompt || `${side} to move. Find the best move.`;
  if (announced.length) prompt += ` First play these moves in your head: ${lab.formatSanLine(e.tree.start_fen, announced, 20)}. Then give ${side}'s best line.`;
  if (e.prophylaxis_prompt) prompt = `${e.prophylaxis_prompt} ${prompt}`;
  return {
    id: e.id, kind, title: e.title, fen: e.fen, prompt, playerColor: e.tree.solver_side,
    pillar: mg.ELITE_PILLARS.find((p) => p.pillar === e.pillar)?.id ?? e.pillar.toLowerCase(),
    ...(e.calc_depth_plies !== null ? { plies: e.calc_depth_plies } : {}), difficulty: e.difficulty_rating, structure: e.structure_tag, eco: e.eco_code,
    announcedSan: announced, solveFen: e.tree.solve_fen, requiredMoves: mg.requiredSolverMoves(e), onlyMove: e.tree.only_move,
    prophylaxisPrompt: e.prophylaxis_prompt,
    ...(kind === 'SOLITAIRE' && e.model ? { model: e.model } : {}),
  };
}

function endgameView(p: eg.CurriculumPosition, mastery?: eg.EndgameMastery): EndgamePosition {
  return { id: p.id, title: p.title, fen: p.fen, playerColor: p.playerColor, goal: p.goal, verification: p.verification, pieces: p.pieces,
    explanation: p.explanation, level: p.level, theme: p.theme, ...(mastery ? { mastery } : {}) };
}

export interface RealTrainingDeps {
  db: Db; time: TimeSource; ids: IdSource; training: CoreTraining; tablebase: TablebasePort;
  /** Optional account-owned transaction for new repertoire edits, including the cloud outbox request. */
  repertoireMutation?<T>(edit: (tx: Db) => Promise<T>): Promise<T>;
  /** Optional account-owned transaction for a permanent replay ticket or answer. */
  failedReplayMutation?<T>(edit: (tx: Db) => Promise<T>): Promise<T>;
  /** Read private clock practice within the active account and fair-play fences. */
  clockPressureRead?<T>(read: (source: Db) => Promise<T>): Promise<T>;
  /** On-device engine (grading alternatives, blind replies, novelty soundness). */
  analysis?: AnalysisProvider | null;
  explorer?: ExplorerPort | null;
  /** True when a Lichess token is present (Explorer needs it). */
  hasLichessToken?(): Promise<boolean>;
  /** Downloads an opponent's recent games as PGN through the Lichess queue (games export endpoint). */
  fetchOpponentPgn?(username: string): Promise<string>;
  /** Throws while a live game (in-app tournament game or Lichess bot game) forbids engine output (Invariant 5, FR-LICH-09). */
  assertAnalysisAllowed?(what: string, opts?: { allowEndgameGameId?: string }): Promise<void>;
  isOnline(): Promise<boolean>;
  /** Progress-notification wrapper for long jobs (Novelty Lab); optional. */
  jobs?: BackgroundJobs | null;
  /** Shared Novelty Lab job (the integration layer exposes its start/status/cancel); created here when absent. */
  novelty?: NoveltyJobs;
  runBenchmark(): Promise<DeviceBudgets>;
  budgets(): DeviceBudgets | undefined;
  onCalibrationChanged(): Promise<void>;
  notImplemented: NotImpl;
}

/** Members realServices.ts adds on top of the facade built here (Novelty job, trap alerts, model-game links, Day-30). */
export type OpeningsExtras = 'noveltyStart' | 'noveltyStatus' | 'noveltyCancel' | 'trapAlerts' | 'modelGames';
export type RealTrainingFacade = Omit<TrainingServices, 'openings'> & { openings: Omit<TrainingServices['openings'], OpeningsExtras> };
export type RealAnalyticsFacade = Omit<AnalyticsService, 'day30Proposals' | 'acceptDay30' | 'maintenance'>;

export function createRealTraining(d: RealTrainingDeps): RealTrainingFacade {
  const { db, time, ids, training } = d;
  const repertoireMutation = <T>(edit: (tx: Db) => Promise<T>): Promise<T> => d.repertoireMutation ? d.repertoireMutation(edit) : edit(db);
  let session: SrsSession | null = null;
  let sessionLeaves: readonly string[] | undefined;
  const allowed = async (what: string) => { await d.assertAnalysisAllowed?.(what); };
  const readClockPractice = async <T>(read: (source: Db) => Promise<T>): Promise<T> => {
    if (d.clockPressureRead) return d.clockPressureRead(read);
    await allowed('Clock practice');
    const result = await read(db);
    await allowed('Clock practice');
    return result;
  };
  /** Engine for grading, or null while a live game forbids engine use. */
  const engineIfAllowed = async (): Promise<AnalysisProvider | null> => {
    if (!d.analysis) return null;
    try { await allowed('Engine checks'); return d.analysis; } catch { return null; }
  };
  const limits = (): SearchLimits => d.budgets()?.perMode.COACH_LIVE ?? { depth: 14 };
  const novelty = d.novelty ?? new NoveltyJobs({
    db, time, explorer: d.explorer, analysis: d.analysis, isOnline: d.isOnline, hasLichessToken: d.hasLichessToken,
    assertAnalysisAllowed: (what) => allowed(what), budgets: d.budgets, jobs: d.jobs ?? null,
  });
  type ServedMode = Exclude<TacticsPuzzleMode, 'FAILED'> | 'FAILED_SET';
  type ServedPuzzle = { puzzleId: string; mode: ServedMode; setId?: string; cycle?: number; warmupStartedAt?: string; blind?: boolean };
  const modeKey = (mode: TacticsPuzzleMode): ServedMode => mode === 'FAILED' ? 'FAILED_SET' : mode;
  const servedPuzzle = async (id: string, attempt?: TacticsPuzzleAttempt): Promise<(ServedPuzzle & { attemptId: string }) | null> => {
    type AuditRow = { id: string; detail: string; created_at: string };
    const reopen = () => new Error('Open this puzzle again before answering.');
    let row: AuditRow | undefined;
    if (attempt !== undefined) {
      if (!attempt || typeof attempt.attemptId !== 'string' || !attempt.attemptId.trim() ||
          !['LADDER', 'WARMUP', 'FAILED', 'ROUND'].includes(attempt.mode)) throw reopen();
      row = await db.get<AuditRow>(`SELECT id,detail,created_at FROM audit_log WHERE id=? AND event='PUZZLE_SERVED'
        AND json_extract(detail,'$.puzzleId')=? AND json_extract(detail,'$.mode')=?`, [attempt.attemptId, id, modeKey(attempt.mode)]);
      if (!row) throw reopen();
    } else {
      // Older callers can answer a single unambiguous serve. The newest row cannot identify an older open board.
      const rows = await db.all<AuditRow>(`SELECT id,detail,created_at FROM audit_log WHERE event='PUZZLE_SERVED'
        AND json_extract(detail,'$.puzzleId')=? ORDER BY rowid DESC LIMIT 2`, [id]);
      if (rows.length > 1) throw reopen();
      row = rows[0];
    }
    if (!row) return null;
    const context = json<ServedPuzzle | null>(row.detail, null);
    if (!context || !['LADDER', 'WARMUP', 'FAILED_SET', 'ROUND'].includes(context.mode)) throw reopen();
    // Early audit rows lack timing fields. Bind them only when one recorded session covers the serve.
    if (context.mode === 'WARMUP' && !context.warmupStartedAt && Number.isFinite(Date.parse(row.created_at))) {
      const [match, other] = await db.all<{ startedAt: string }>(`SELECT DISTINCT json_extract(detail,'$.startedAt') AS startedAt
        FROM audit_log WHERE event='WARMUP_SESSION' AND created_at <= ?
        AND json_extract(detail,'$.startedAt') > ? AND json_extract(detail,'$.startedAt') <= ?
        AND EXISTS (SELECT 1 FROM json_each(audit_log.detail,'$.puzzleIds') WHERE value=?) LIMIT 2`,
      [row.created_at, cal.addMs(row.created_at, -wp.WARMUP_CAP_MS), row.created_at, id]);
      if (match && !other) context.warmupStartedAt = match.startedAt;
    }
    if (context.mode === 'ROUND' && context.cycle === undefined && context.setId) {
      const [match, other] = await db.all<{ cycle_number: number }>(`SELECT cycle_number FROM woodpecker_cycles WHERE set_id=?
        AND started_at<=? AND (completed_at IS NULL OR completed_at>=?) LIMIT 2`, [context.setId, row.created_at, row.created_at]);
      if (match && !other) context.cycle = match.cycle_number;
    }
    return { ...context, attemptId: row.id };
  };
  const warmup = async (renew: boolean): Promise<{ startedAt: string; puzzleIds: string[] }> => {
    const date = cal.localDate(time.nowIso());
    const existing = await db.get<{ detail: string }>("SELECT detail FROM audit_log WHERE event = 'WARMUP_SESSION' AND json_extract(detail, '$.date') = ? ORDER BY rowid DESC LIMIT 1", [date]);
    if (existing) {
      const previous = json<{ startedAt: string; puzzleIds: string[] }>(existing.detail, { startedAt: time.nowIso(), puzzleIds: [] });
      // Resume a live session without resetting its cap. Only a deliberate start may renew it.
      if (!renew) return previous;
      if (previous.puzzleIds.length && time.nowMs() - Date.parse(previous.startedAt) < wp.WARMUP_CAP_MS) {
        const remaining = await db.get(`SELECT 1 FROM json_each(?) AS ids JOIN puzzles p ON p.puzzle_id = ids.value
          WHERE NOT EXISTS (SELECT 1 FROM puzzle_attempts a WHERE a.puzzle_id = p.puzzle_id AND a.mode = 'WARMUP' AND a.attempted_at >= ?) LIMIT 1`,
        [JSON.stringify(previous.puzzleIds), previous.startedAt]);
        if (remaining) return previous;
      }
    }
    const session = await training.tactics.warmup();
    const state = { date, startedAt: new Date(session.startedAtMs).toISOString(), puzzleIds: session.puzzles.map((p) => p.puzzle_id) };
    if (state.puzzleIds.length) await cal.audit(db, ids, time, 'WARMUP_SESSION', state);
    return state;
  };

  const openRun = () => cal.dedupeOpenRuns(db);
  const puzzleRow = (id: string) => db.get<wp.PuzzleRow>('SELECT * FROM puzzles WHERE puzzle_id = ?', [id]);
  const blindThreshold = async (source = db) => wp.normalizeBlindSubmissionThreshold((await cal.readSettings(source)).blind_submission_threshold);
  const checkBlindAccess = async (blind: boolean) => { if (blind) await allowed('Blind tactics'); };
  const packReply = async (row: wp.PuzzleRow, line: string[], silent: boolean): Promise<DrillReply> => {
    await checkBlindAccess(silent);
    const reply = await puzzleReply(row, line, silent, silent ? d.analysis ?? null : null, limits());
    await checkBlindAccess(silent);
    return reply;
  };
  const failedReview = createFailedReplay({
    db, time, ids, ensureProfile: (tx) => cal.ensureProfile(tx, time), mutate: d.failedReplayMutation,
    assertCustomAllowed: async () => {
      if (!d.assertAnalysisAllowed) throw new Error('Custom analysis exercises are unavailable until the live-game safety check is connected.');
      await d.assertAnalysisAllowed('Using a custom analysis exercise');
    },
    pack: {
      async assertAllowed(id) {
        const row = await puzzleRow(id);
        if (row) await checkBlindAccess(wp.isBlindPuzzle(row.rating, await blindThreshold()));
      },
      async view(tx, id) {
        const row = await tx.get<wp.PuzzleRow>('SELECT * FROM puzzles WHERE puzzle_id = ?', [id]);
        return row ? toPuzzle(row, await blindThreshold(tx)) : null;
      },
      async matches(tx, id, exercise) {
        const row = await tx.get<wp.PuzzleRow>('SELECT * FROM puzzles WHERE puzzle_id = ?', [id]);
        if (!row) return false;
        const { fen, solution } = wp.puzzleStart(row);
        return fen === exercise.fen && solution.length === exercise.solutionUci.length && solution.every((move, index) => move === exercise.solutionUci[index]);
      },
      async reply(id, line) {
        const row = await puzzleRow(id);
        if (!row) throw new Error('The saved puzzle is unavailable.');
        return packReply(row, line, wp.isBlindPuzzle(row.rating, await blindThreshold()));
      },
      async grade(tx, id, line) {
        const row = await tx.get<wp.PuzzleRow>('SELECT * FROM puzzles WHERE puzzle_id = ?', [id]);
        if (!row) throw new Error('The saved puzzle is unavailable.');
        const blind = wp.isBlindPuzzle(row.rating, await blindThreshold(tx));
        const { fen } = wp.puzzleStart(row);
        const { correct, complete, solution } = wp.gradePuzzleSubmission(row, line, blind);
        if (!line.length || !complete || line.length > solution.length) throw new Error('Complete the puzzle before sending an answer.');
        if (!blind) wp.replayPuzzleLine(fen, line);
        return { correct, solutionSan: uciLineToSan(fen, solution) };
      },
    },
    exercise: {
      reply: (puzzle, line) => journalReply(puzzle.fen, puzzle.solutionUci, line),
      grade(puzzle, line) {
        const step = journalReply(puzzle.fen, puzzle.solutionUci, line);
        if (!line.length || !step.done || step.replyUci || line.length > puzzle.solutionUci.length) throw new Error('Complete the puzzle before sending an answer.');
        return { correct: isCorrectJournalAnswer(puzzle.fen, puzzle.solutionUci, line), solutionSan: uciLineToSan(puzzle.fen, puzzle.solutionUci) };
      },
    },
  });

  const status = async (): Promise<CalibrationStatus> => {
    const p = await cal.ensureProfile(db, time);
    const a = await cal.sparringAssessment(db);
    const initial = await db.get<cal.CalibrationRunRow>("SELECT * FROM calibration_runs WHERE run_type = 'INITIAL' ORDER BY rowid DESC LIMIT 1");
    const b = d.budgets();
    const seed = p.reported_lichess_rapid ?? cal.SEED_LICHESS_RAPID;
    return {
      benchmarkDone: !!b, ...(b ? { budgets: b } : {}),
      assessmentGamesPlayed: a.counted, assessmentGamesRequired: cal.MIN_ASSESSMENT_GAMES, provisional: a.counted < cal.MIN_ASSESSMENT_GAMES,
      puzzleTestDone: initial?.puzzle_test_score != null, levelCheckDone: !!initial?.completed_at,
      levelCheckSkipped: !!(await db.get("SELECT 1 FROM audit_log WHERE event = 'LEVEL_CHECK_SKIPPED' LIMIT 1")),
      rating: p.calibrated_rating ?? seed,
      calibratedRating: p.calibrated_rating, puzzleRating: p.calibrated_puzzle_rating, baselineStartedAt: p.baseline_started_at,
      seedRating: seed,
    };
  };

  const repertoireSummaries = async (): Promise<ArsenalSummary[]> => {
    const reps = await training.repertoire.list();
    const now = cal.endOfLocalDay(time.nowIso());
    const out: ArsenalSummary[] = [];
    for (const r of reps) {
      const leaves = await db.get<{ c: number }>(
        'SELECT COUNT(*) AS c FROM repertoire_nodes n WHERE n.repertoire_id = ? AND NOT EXISTS (SELECT 1 FROM repertoire_nodes c WHERE c.parent_id = n.id)', [r.id]);
      const due = await db.all<{ fen_before:string }>(
        'SELECT fen_before FROM repertoire_nodes WHERE repertoire_id = ? AND is_player_move = 1 AND srs_next_review_at <= ?', [r.id, now]);
      out.push({ id: r.id, name: r.name, color: r.color, coverage: r.coverage, arsenalType: r.arsenal_type, lineCount: Number(leaves?.c ?? 0),
        retentionPct: r.retention_pct, dueCount: new Set(due.map((n)=>positionKey(n.fen_before))).size, version: r.version });
    }
    return out;
  };

  const woodpeckerState = async (source: Db = db): Promise<WoodpeckerState> => {
    const set = await source.get<wp.WoodpeckerSetRow>("SELECT * FROM woodpecker_sets WHERE status != 'COMPLETED' ORDER BY created_at DESC, rowid DESC LIMIT 1");
    if (!set) return { setId: null, size: 0, cycle: 0, cycleDays: wp.INITIAL_CYCLE_DAYS, solved: 0, cooldownUntil: null, locked: false, overrideAllowed: true };
    const size = Number((await source.get<{ c: number }>('SELECT COUNT(*) AS c FROM woodpecker_set_puzzles WHERE set_id = ?', [set.id]))?.c ?? 0);
    const cyc = set.locked_at ? await wp.currentCycle(source, set.id) : undefined;
    const attempted = cyc ? Number((await source.get<{ c: number }>('SELECT COUNT(*) AS c FROM woodpecker_attempts WHERE cycle_id = ?', [cyc.id]))?.c ?? 0) : 0;
    return {
      setId: set.id, size, cycle: cyc?.cycle_number ?? 0, cycleDays: cyc?.target_duration_days ?? set.initial_cycle_days,
      solved: cyc?.solved_correct ?? 0, cooldownUntil: set.cooldown_until, locked: !!set.locked_at, overrideAllowed: true,
      status: set.status === 'DRAFT' || set.status === 'COOLDOWN' ? set.status : 'ACTIVE', attempted,
      ...(cyc ? wp.cyclePace(cyc,attempted,time) : {}),
    };
  };

  return {
    calibration: {
      status,
      async runBenchmark() { return d.runBenchmark(); },
      async start(type) {
        await training.calibration.start(type); // reuses the open run (one at a time)
        return status();
      },
      async skip() {
        if (!(await db.get("SELECT 1 FROM audit_log WHERE event = 'LEVEL_CHECK_SKIPPED' LIMIT 1"))) await cal.audit(db, ids, time, 'LEVEL_CHECK_SKIPPED', {});
        return status();
      },
      async puzzleTest() {
        const rating = await cal.currentPuzzleRating(db);
        const rows = await db.all<wp.PuzzleRow>('SELECT * FROM puzzles ORDER BY ABS(rating - ?), puzzle_id LIMIT ?', [rating, cal.DEFAULT_PROTOCOL.puzzleTestCount]);
        if (!rows.length) throw new Error('No puzzles are installed yet, so the puzzle test cannot run.');
        const th = await blindThreshold();
        const puzzles = rows.sort((a, b) => a.rating - b.rating).map((p) => toPuzzle(p, th));
        await checkBlindAccess(puzzles.some((p) => p.blind));
        return puzzles;
      },
      async submitPuzzleTest(answers) {
        const open = await openRun();
        const run = open?.run_type === 'INITIAL' ? open.id : await training.calibration.start('INITIAL');
        const graded: cal.PuzzleTestAnswer[] = [];
        const threshold = await blindThreshold();
        let includesBlind = false;
        for (const a of answers) {
          const p = await puzzleRow(a.puzzleId);
          if (!p) continue;
          const blind = wp.isBlindPuzzle(p.rating, threshold);
          if (blind && !includesBlind) await checkBlindAccess(true);
          includesBlind ||= blind;
          // The whole line is graded (your moves + the auto-played replies); a lone first move only solves one-move puzzles.
          const sub = a.uciLine ?? (a.uci ? [a.uci] : []);
          graded.push({ puzzleId: p.puzzle_id, puzzleRating: p.rating, correct: wp.gradePuzzleSubmission(p, sub, blind).correct, submittedMoves: sub, timeSpentMs: a.timeMs });
        }
        await training.calibration.submitPuzzleTest(run, graded);
        await checkBlindAccess(includesBlind);
        return status();
      },
      async complete() {
        const run = await openRun();
        if (!run) throw new Error('Start a calibration first');
        await training.calibration.complete(run.id);
        await d.onCalibrationChanged();
        return status();
      },
    },
    repertoire: {
      list: repertoireSummaries,
      tree: (arsenalId) => lab.repertoireTree(db, arsenalId),
      addMove: (arsenalId, input) => repertoireMutation((tx) => lab.addTreeMove(tx, ids, time, arsenalId, input)),
      saveNote: (arsenalId, nodeId, note) => repertoireMutation((tx) => lab.saveTreeNote(tx, time, arsenalId, nodeId, note)),
      saveTrap: (arsenalId, nodeId, alerts) => repertoireMutation((tx) => lab.saveTreeTrap(tx, time, arsenalId, nodeId, alerts)),
      pruneLeaf: (arsenalId, nodeId) => repertoireMutation((tx) => lab.pruneTreeLeaf(tx, ids, time, arsenalId, nodeId)),
      async lines(arsenalId) {
        return (await training.openings.lineRetention(arsenalId))
          .sort((a, b) => (a.retentionPct ?? Infinity) - (b.retentionPct ?? Infinity) || b.firstTryReviews - a.firstTryReviews)
          .map((line) => ({ lineId: line.leafNodeId, sanLine: line.sanLine, retentionPct: line.retentionPct, reviews: line.firstTryReviews }));
      },
      async importPgn(arsenalId, pgn) {
        const result = await training.repertoire.importPgn(arsenalId, pgn, undefined, true);
        if (!result.nodesAdded) throw new Error(result.nodesExisting
          ? 'These moves are already in this set. Nothing was added.'
          : 'No moves found. Paste a PGN line, for example 1. e4 e5.');
        await attachOpeningBriefings(db); // FR-OPEN-02: shipped briefings attach by FEN / ECO
        const s = (await repertoireSummaries()).find((a) => a.id === arsenalId);
        if (!s) throw new Error('Unknown arsenal');
        return s;
      },
    },
    srs: {
      async buildSession(options = {}) {
        session = await training.srs.buildSession(options);
        sessionLeaves = options.lineIds ? [...options.lineIds] : undefined;
        const cards: SrsCard[] = [];
        for (const it of session.items as readonly SessionItem[]) {
          if (it.kind === 'CARD') {
            const node = await getNode(db, it.nodeId);
            const b = json<Record<string, unknown>>(node?.concept_briefing, {});
            const briefing = typeof b.summary === 'string' ? b.summary : undefined;
            cards.push({ nodeId: it.nodeId, arsenalId: it.repertoireId, fen: it.fen, playerColor: turnOf(it.fen), moveNumber: fullmove(it.fen),
              ...(briefing ? { briefing } : {}), firstTime: it.isNew, ...(it.isNew && node ? { expectedUci: node.uci, expectedSan: node.san } : {}) });
          } else {
            cards.push({ nodeId: `shock:${it.anchorNodeId}`, arsenalId: it.repertoireId, fen: it.fenAfterShock, playerColor: turnOf(it.fenAfterShock),
              moveNumber: fullmove(it.fenAfterShock), isShock: true });
          }
        }
        return { cards, shockPct: Math.round((await cal.readSettings(db)).shock_injection_rate * 100) };
      },
      async review(nodeId, playedUci) {
        if (!session) throw new Error('Start an opening session first');
        if (nodeId.startsWith('shock:')) {
          const out = await session.answerShock(nodeId.slice(6), playedUci);
          const ok = out.winProbDrop !== null && out.winProbDrop < SHOCK_SAVE_THRESHOLD;
          return { correct: ok, expectedSan: '', explanation: out.winProbDrop === null
            ? `You answered with ${out.playerReplySan}. This answer has not been checked, so it is not scored.`
            : `You answered the surprise move with ${out.playerReplySan}; your winning chance fell by ${out.winProbDrop.toFixed(1)} percentage points.`,
            ...(ok ? { shockDrillId: out.shockDrillId } : {}), requeued: false };
        }
        const leaves = sessionLeaves;
        const out = await session.review(nodeId, playedUci);
        const offerBridgeFen = out.correct ? await bridgeTailForCard(db, nodeId, leaves) : undefined;
        return { correct: out.correct, expectedSan: out.expectedSan, ...(out.explanation ? { explanation: out.explanation } : {}),
          ...(offerBridgeFen ? { offerBridgeFen } : {}), requeued: !out.correct };
      },
      async saveShockToRepertoire(shockDrillId) {
        await repertoireMutation(async (tx) => {
          const checked = await tx.get(
            `SELECT 1 FROM shock_drills s JOIN repertoire_nodes a ON a.id = s.repertoire_node_id
             JOIN repertoires r ON r.id = a.repertoire_id WHERE s.id = ? AND r.is_active = 1
             AND s.win_prob_drop >= 0 AND s.win_prob_drop < ?`, [shockDrillId, SHOCK_SAVE_THRESHOLD],
          );
          if (!checked) throw new Error('Choose a checked reply before saving this line.');
          await addShockToRepertoire(tx, ids, time, shockDrillId);
        });
      },
    },
    openings: {
      async debriefs() {
        await allowed('Opening debrief');
        const rows = await db.all<{ id: string; repertoire_exit_ply: number | null; repertoire_exit_by: 'PLAYER' | 'OPPONENT' | 'NONE' }>(
          "SELECT id, repertoire_exit_ply, repertoire_exit_by FROM games WHERE status='COMPLETED' AND repertoire_exit_by IS NOT NULL ORDER BY started_at DESC LIMIT 20");
        const out = await readStoredOpeningDebriefs(db, rows.map((row) => row.id));
        await allowed('Showing opening debrief');
        return out;
      },
      async lineTestOptions() {
        return (await lab.lineTestOptions(db)).map((o) => ({ lineId: o.lineId, name: o.name, startingFen: o.startingFen, playerColor: o.playerColor }));
      },
      async noveltyScan(ecoRoot) {
        // Runs as the paginated background job and waits for it, so the screen keeps its simple "scan → lines" contract.
        // The same job can be started / polled / cancelled without blocking through the extra methods on RealServicesHandle.
        await novelty.start(ecoRoot);
        const st = await novelty.wait();
        if (st.state === 'FAILED') throw new Error(st.message ?? 'The Novelty Lab scan failed.');
        return st.lines;
      },
    },
    scouting: {
      startDrills: (dossierId) => storedKillPrep(db, dossierId),
      async buildDossier(i) {
        let pgnText = i.pgnText ?? '';
        const user = i.lichessUsername?.trim();
        if (user) {
          if (!(await d.isOnline())) {
            if (!pgnText) throw new Error('Looking up a Lichess username needs internet. Offline, paste their games as PGN instead.');
          } else if (d.fetchOpponentPgn) {
            pgnText = `${await d.fetchOpponentPgn(user)}\n\n${pgnText}`.trim();
          } else if (!pgnText) {
            throw new Error('Lichess downloads are not available on this device; paste their games as PGN instead.');
          }
        }
        if (!pgnText.trim()) throw new Error('Give a Lichess username (online) or paste their games as PGN.');
        const dz = await training.scouting.buildDossier({ opponentName: i.opponentName, lichessUsername: user ?? null, pgnText });
        const summary = [
          `${dz.gamesAnalyzed} games analysed.`,
          ...dz.weakestLines.map((w) => `As ${w.opponentColor === 'WHITE' ? 'White' : 'Black'} they score ${Math.round(w.opponentScorePct)}% after ${w.sanLine.join(' ')} (${w.games} games).`),
        ];
        const drills = playableKillPrep(dz.killPrep);
        return { id: dz.id, opponentName: dz.opponentName, summary, drillCount: drills.length, minutes: drills.reduce((n, k) => n + k.minutes, 0) };
      },
    },
    middlegame: {
      clockPressure: {
        positions: (gameId) => readClockPractice((source) => listClockPressurePositions(source, gameId)),
        async check(gameId, moveId, uci) {
          const result = await readClockPractice((source) => checkClockPressureMove(source, gameId, moveId, uci));
          return { ...result, explanation: 'This was the move saved by the game analysis.' };
        },
        published: () => readClockPractice(async (source) => (await listPublishedPressureExercises(source)).map((exercise) => exerciseView(exercise, 'ONLY_MOVE'))),
        checkPublished: (exerciseId, uci) => readClockPractice((source) => checkPublishedPressureExercise(source, exerciseId, uci)),
      },
      async list(kind, pillar, filter) {
        const rows = await mg.listExercises(db, { kind, ...(pillar ? { pillar } : {}), ...(filter ?? {}), rating: await cal.currentRating(db) });
        return rows.map((e) => exerciseView(e, kind));
      },
      async reply(exerciseId, uciLine) {
        const ex = await mg.getExercise(db, exerciseId);
        if (!ex) throw new Error('Unknown exercise');
        return mg.exerciseReply(ex, uciLine, { analysis: await engineIfAllowed(), limits: limits() });
      },
      async submit(exerciseId, answer) {
        const model = answer.planChoiceId !== undefined;
        const assertModelAllowed = () => allowed('Checking and showing a model game decision');
        if (model) await assertModelAllowed();
        const r = await mg.submitAttempt(db, ids, time, { exerciseId, ...answer }, { analysis: await engineIfAllowed(), limits: limits(),
          ...(model ? { beforeModelWrite: assertModelAllowed } : {}) });
        if (model) await assertModelAllowed();
        return { correct: r.correct, expectedSan: r.expectedSan, explanation: r.explanation, solutionSan: r.solutionSan,
          ...(r.alignment === null ? {} : { alignment: r.alignment }), acceptedBy: r.acceptedBy,
          ...(r.modelAssessment ? { modelAssessment: r.modelAssessment } : {}) };
      },
      pillars: () => mg.pillarProgress(db),
      async weeklyAssessment() {
        const w = await mg.weeklyAssessment(db, time);
        return { attempts: w.attempts, passRate: w.passRate, weakestPillar: w.weakestPillar, needsWork: w.needsWork, blindAccuracy: w.blindAccuracy, byPillar: w.byPillar };
      },
      async playbooks() {
        const rows = await db.all<{ id: string; title: string; body: string }>("SELECT id, title, body FROM content_items WHERE content_type = 'STRUCTURE_GUIDE' AND published = 1 ORDER BY title");
        const views = rows.map((r) => {
          const b = json<{ structure_tag?: string; summary?: string; plans?: { white?: string[]; black?: string[] }; eco_codes?: string[] }>(r.body, {});
          return { id: r.id, title: r.title, structure: b.structure_tag ?? '', summary: b.summary ?? '', plansWhite: b.plans?.white ?? [], plansBlack: b.plans?.black ?? [], ecoCodes: b.eco_codes ?? [] };
        });
        // FR-MID-01 / M-9: the structures the player's own repertoire produces come first, most frequent first
        // (number of repertoire positions whose ECO code falls inside the structure's ECO ranges); ties by title.
        const freq = await db.all<{ eco_code: string; n: number }>(
          'SELECT n.eco_code, COUNT(*) AS n FROM repertoire_nodes n JOIN repertoires r ON r.id = n.repertoire_id WHERE r.is_active = 1 AND n.eco_code IS NOT NULL GROUP BY n.eco_code');
        const weight = (specs: string[]) => freq.reduce((sum, f) => sum + (specs.some((sp) => ecoInSpec(f.eco_code, sp)) ? Number(f.n) : 0), 0);
        return views.map((v) => ({ v, w: weight(v.ecoCodes) })).sort((a, b) => b.w - a.w || (a.v.title < b.v.title ? -1 : a.v.title > b.v.title ? 1 : 0)).map((x) => x.v);
      },
    },
    tactics: {
      failedReview,
      async nextPuzzle(mode, options) {
        let row: wp.PuzzleRow | undefined;
        let timing: Pick<ServedPuzzle, 'setId' | 'cycle' | 'warmupStartedAt'> = {};
        if (mode === 'ROUND') {
          const round = await db.transaction(async (tx) => {
            const state = await woodpeckerState(tx);
            if (!state.setId || state.status !== 'ACTIVE') return null;
            return { row: await wp.nextSetPuzzle(tx, state.setId), setId: state.setId, cycle: state.cycle };
          });
          row = round?.row;
          if (round) timing = { setId: round.setId, cycle: round.cycle };
        } else if (mode === 'LADDER') row = await training.tactics.nextLadder();
        else if (mode === 'WARMUP') {
          const w = await warmup(!!options?.startWarmup);
          if (time.nowMs() - Date.parse(w.startedAt) >= wp.WARMUP_CAP_MS) return null;
          const attempted = new Set((await db.all<{ puzzle_id: string }>("SELECT puzzle_id FROM puzzle_attempts WHERE mode = 'WARMUP' AND attempted_at >= ?", [w.startedAt])).map((x) => x.puzzle_id));
          const next = w.puzzleIds.find((id) => !attempted.has(id));
          row = next ? await puzzleRow(next) : undefined;
          timing = { warmupStartedAt: w.startedAt };
        }
        else {
          const f = (await training.tactics.failedPuzzles())[0];
          row = f ? await puzzleRow(f.puzzle_id) : undefined;
        }
        if (!row) return null;
        const puzzle = toPuzzle(row, await blindThreshold());
        await checkBlindAccess(!!puzzle.blind);
        const context: ServedPuzzle = { puzzleId: row.puzzle_id, mode: modeKey(mode), blind: puzzle.blind, ...timing };
        const attemptId = await cal.audit(db, ids, time, 'PUZZLE_SERVED', { ...context });
        await checkBlindAccess(!!puzzle.blind);
        return { ...puzzle, attemptId, ...(timing.warmupStartedAt ? { warmupElapsedMs: Math.max(0, time.nowMs() - Date.parse(timing.warmupStartedAt)) } : {}) };
      },
      async reply(puzzleId, uciLine, opts) {
        const p = await puzzleRow(puzzleId);
        if (!p) throw new Error('Unknown puzzle');
        // Level-check replies are silent without a tactics ticket and use their own assessment context.
        const context = opts?.silent && opts.attempt === undefined ? null : await servedPuzzle(puzzleId, opts?.attempt);
        const blind = context?.blind ?? wp.isBlindPuzzle(p.rating, await blindThreshold());
        return packReply(p, uciLine, !!opts?.silent || blind);
      },
      async submit(puzzleId, uciLine, timeMs, attempt) {
        const p = await puzzleRow(puzzleId);
        if (!p) throw new Error('Unknown puzzle');
        const { fen: start } = wp.puzzleStart(p);
        const context = await servedPuzzle(puzzleId, attempt);
        if (!context) throw new Error('Choose a puzzle before sending an answer.');
        const blind = context.blind ?? wp.isBlindPuzzle(p.rating, await blindThreshold());
        await checkBlindAccess(blind);
        if (context.mode === 'WARMUP') {
          const startedAt = Date.parse(context.warmupStartedAt ?? '');
          if (!Number.isFinite(startedAt) || time.nowMs() - startedAt >= wp.WARMUP_CAP_MS) {
            const receipt = blind && await db.get("SELECT 1 FROM puzzle_attempts WHERE id=? AND puzzle_id=? AND mode='WARMUP'", [context.attemptId, puzzleId]);
            if (!receipt) throw new Error('The warm-up has ended. Your earlier answers are saved.');
          }
        }
        if (context.mode === 'ROUND') {
          // A Repeat-rounds puzzle counts toward the round, never toward the puzzle rating.
          const w = await woodpeckerState();
          if (!context.setId) throw new Error('There is no matching round in progress.');
          if (w.setId !== context.setId || context.cycle === undefined) {
            const knownRetry = blind && await db.get(`SELECT 1 FROM woodpecker_attempts a JOIN woodpecker_cycles c ON c.id=a.cycle_id
              WHERE a.id=? AND a.puzzle_id=? AND c.set_id=?`, [context.attemptId, puzzleId, context.setId]);
            if (!knownRetry) throw new Error('There is no matching round in progress.');
          }
          const r = await training.woodpecker.submit({ setId: context.setId, puzzleId, submittedMoves: uciLine, timeSpentMs: timeMs,
            servedBlind: blind, expectedCycle: context.cycle, ...(blind ? { attemptId: context.attemptId } : {}) });
          await checkBlindAccess(blind);
          return { correct: r.correct, solutionSan: uciLineToSan(start, r.solution) };
        }
        const r = await training.tactics.submit({ puzzleId, mode: context.mode, submittedMoves: uciLine, timeSpentMs: timeMs,
          servedBlind: blind, ...(blind ? { attemptId: context.attemptId } : {}) });
        await checkBlindAccess(blind);
        return { correct: r.correct, solutionSan: uciLineToSan(start, r.solution), newRating: r.ratingAfter };
      },
      rating: () => cal.currentPuzzleRating(db),
      async failedPuzzles() {
        const th = await blindThreshold();
        const rows = await db.all<wp.PuzzleRow>('SELECT p.* FROM failed_puzzles f JOIN puzzles p ON p.puzzle_id = f.puzzle_id ORDER BY f.first_failed_at');
        return rows.map((p) => toPuzzle(p, th));
      },
    },
    woodpecker: {
      state: woodpeckerState,
      history: () => wp.listCompletedCycles(db),
      async availableCount() {
        const rating = await cal.currentPuzzleRating(db);
        return wp.setInventory(db, rating);
      },
      async createSet(size) {
        await training.woodpecker.createSet({ title: `Woodpecker ${time.nowIso().slice(0, 10)}`, size, puzzleRating: await cal.currentPuzzleRating(db) });
        return woodpeckerState();
      },
      async startCycle(override) {
        const s = await woodpeckerState();
        if (!s.setId) throw new Error('Create a set first.');
        if (!s.locked) await training.woodpecker.startSet(s.setId);
        else await training.woodpecker.startNextCycle(s.setId, !!override);
        return woodpeckerState();
      },
    },
    journal: {
      async due() {
        const rows = await training.journal.due();
        const out: JournalItem[] = [];
        for (const r of rows) {
          const src = r.source_game_move_id ? await db.get<{ game_id: string; san: string; player_reflection: string | null }>(
            'SELECT game_id, san, player_reflection FROM game_moves WHERE id = ?', [r.source_game_move_id],
          ) : undefined;
          const tags = json<string[]>(r.mistake_tags, []);
          const phase: Phase = r.phase ?? detectPhase(r.fen);
          out.push({ id: r.id, fen: r.fen, playerColor: r.player_color, theme: tags[0] ?? phase.toLowerCase(), phase, tier: r.mistake_tier as MistakeTier,
            streak: r.consecutive_clean_solves, dueAt: r.srs_next_review_at, moves: Math.ceil(json<string[]>(r.best_line_uci, []).length / 2),
            ...(src ? { sourceGameId: src.game_id, playedSan: src.san } : {}),
            ...(src?.player_reflection ? { reflection: src.player_reflection } : {}) });
        }
        return out;
      },
      async reply(itemId, line) {
        const row = await db.get<{ fen: string; best_line_uci: string }>('SELECT fen, best_line_uci FROM mistake_journal WHERE id = ?', [itemId]);
        if (!row) throw new Error('Choose a saved mistake to practise.');
        return journalReply(row.fen, json<string[]>(row.best_line_uci, []), line);
      },
      async submit(itemId, line) {
        const row = await db.get<{ fen: string }>('SELECT fen FROM mistake_journal WHERE id = ?', [itemId]);
        if (!row) throw new Error('Unknown journal item');
        const r = await training.journal.submit(itemId, typeof line === 'string' ? [line] : line);
        const solutionSan = uciLineToSan(row.fen, r.bestLineUci);
        return { correct: r.clean, streak: r.consecutiveCleanSolves, graduated: r.mastered, bestSan: solutionSan[0] ?? '', solutionSan };
      },
    },
    endgames: {
      async curriculum() {
        const positions = await eg.curriculum(db), progress = await eg.curriculumMastery(db, positions);
        return positions.map((p) => endgameView(p, progress.get(p.id)));
      },
      async torture() {
        const online = await d.isOnline();
        const positions = await eg.tortureList(db, online), progress = await eg.curriculumMastery(db, positions);
        return { online, positions: positions.map((p) => ({ ...endgameView(p, progress.get(p.id)), available: p.available, reason: p.reason })) };
      },
      async tortureFeedback(gameId) {
        await d.assertAnalysisAllowed?.('Tablebase feedback', { allowEndgameGameId: gameId });
        const f = await eg.tortureFeedback(db, d.tablebase, await d.isOnline(), gameId);
        return { available: f.available, message: f.message, source: f.source, ...(f.resultKept !== undefined ? { resultKept: f.resultKept } : {}),
          ...(f.dtzAfter !== undefined ? { dtz: f.dtzAfter } : {}), ...(f.fiftyMoveWarning !== undefined ? { fiftyMoveWarning: f.fiftyMoveWarning } : {}) };
      },
      async decompositionNext(sourceId) {
        const st = await eg.decompositionNext(db, sourceId);
        if (!st) return null;
        return {
          id: `${st.sourceId}#${st.index}`, title: `From your game: ${st.label} (step ${st.index + 1} of ${st.total})`, fen: st.fen, playerColor: st.playerColor,
          goal: st.goal, verification: 'ENGINE', pieces: st.pieces,
          explanation: st.stripped.length ? `Removed for now: ${st.stripped.join(', ')}. Master the simpler ending, then the pieces come back.` : 'The full ending from your game.',
          step: { sourceId: st.sourceId, index: st.index, total: st.total, label: st.label, stripped: st.stripped },
        };
      },
      sparring: () => eg.sparringSummary(db),
    },
  };
}

// ---------------------------------------------------------------------------------------------- plans
const FOCUS_ROUTE: Record<plan.PlanModule, RouteName> = { OPENING: 'openings', MIDDLEGAME: 'middlegame', TACTICS: 'tactics', ENDGAME: 'endgames', STAMINA: 'play' };
const FOCUS_LABEL: Record<plan.PlanModule, string> = { OPENING: 'Openings', MIDDLEGAME: 'Middlegame', TACTICS: 'Tactics', ENDGAME: 'Endgames', STAMINA: 'Stamina' };
const ITEM_KIND: Record<plan.SessionItemType, SessionStepKind> = { WARMUP: 'WARMUP', FOCUSED_MODULE: 'FOCUS', SPARRING: 'SPARRING', REVIEW: 'REVIEW' };
const ITEM_TITLE: Record<SessionStepKind, string> = { WARMUP: 'Tactics warm-up', FOCUS: 'Focus module', SPARRING: 'Sparring game', REVIEW: 'Review your game and mistakes' };

export function createRealPlans(d: { db: Db; time: TimeSource; ids: IdSource; training: CoreTraining; onTournamentChanged?: () => void | Promise<void> }): PlansService {
  const { db, time, training } = d;
  const today = async (): Promise<TodayPlan> => {
    const { sessionId, day } = await training.plans.today();
    await cal.startBaselineIfNeeded(db, time); // D-29: the 30-day baseline starts on the first plan day
    const row = await db.get<{ item_results: string }>('SELECT item_results FROM training_sessions WHERE id = ?', [sessionId]);
    const done = new Set(json<unknown[]>(row?.item_results, []).map(String));
    const cycle=await db.get<wp.WoodpeckerCycleRow>(`SELECT c.* FROM woodpecker_cycles c JOIN woodpecker_sets s ON s.id=c.set_id
      WHERE s.status='ACTIVE' AND c.completed_at IS NULL ORDER BY c.started_at DESC,c.rowid DESC LIMIT 1`);
    const roundAttempts=cycle?Number((await db.get<{n:number}>('SELECT COUNT(*) AS n FROM woodpecker_attempts WHERE cycle_id=?',[cycle.id]))?.n??0):0;
    const pace=cycle?wp.cyclePace(cycle,roundAttempts,time):null;
    const steps = day.items.map((it) => {
      const kind = ITEM_KIND[it.type];
      if(kind==='WARMUP'&&cycle&&pace&&cycle.total_puzzles>roundAttempts){
        const targetCount=Math.min(cycle.total_puzzles-roundAttempts,pace.targetToday,Math.max(1,Math.floor(it.minutes/3)));
        return{kind,title:`Round practice · pace ${pace.targetToday} puzzles today`,minutes:it.minutes,done:done.has(kind),target:'tactics' as const,targetTab:'woodpecker',targetCount};
      }
      const target: RouteName = kind === 'WARMUP' ? 'tactics' : kind === 'SPARRING' ? 'play' : kind === 'REVIEW' ? 'review' : day.focus ? FOCUS_ROUTE[day.focus] : 'openings';
      const title = kind === 'FOCUS' && day.focus ? (/LIGHT/.test(it.module) ? 'Light opening review' : `${FOCUS_LABEL[day.focus]} practice`) : ITEM_TITLE[kind];
      return { kind, title, minutes: it.minutes, done: done.has(kind), target, ...(it.targetCount ? {targetCount:it.targetCount} : {}) };
    });
    return { date: day.date, steps, focus: day.focus ? FOCUS_LABEL[day.focus] : 'Rest', restDay: day.rest };
  };
  const tournament = async (): Promise<Tournament | null> => {
    const t = (await cal.readSettings(db)).tournament;
    if (!t) return null;
    const daysLeft = plan.daysBetween(plan.dateOnly(time.nowIso()), t.date);
    if(daysLeft<0)return null;
    const ph = plan.countdownDay(daysLeft, false).phase;
    const phase: Tournament['phase'] = ph === 'SHARPEN' ? 'SHARPEN' : ph === 'TAPER' ? 'TAPER' : ph === 'BUILD' || ph === 'NONE' ? 'BUILD' : 'EVENT_WEEK';
    return { name: t.name, date: t.date, daysLeft, phase };
  };
  return {
    today,
    async week() {
      const ws = plan.weekStartOf(plan.dateOnly(time.nowIso()));
      const p = (await getWeeklyPlan(db, ws)) ?? (await training.plans.week()).plan;
      const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
      const days = [];
      for (const day of p.days) {
        const s = await db.get<{ completed: number }>('SELECT completed FROM training_sessions WHERE session_date = ?', [day.date]);
        const dow = (new Date(`${day.date}T00:00:00Z`).getUTCDay() + 6) % 7;
        days.push({ date: day.date, label: labels[dow]!, focus: day.rest ? 'Rest' : day.focus ? FOCUS_LABEL[day.focus] : '—', minutes: day.minutes, done: s?.completed === 1 });
      }
      const weights: Record<string, number> = {};
      for (const [k, v] of Object.entries(p.weights)) weights[FOCUS_LABEL[k as plan.PlanModule]] = Math.round(v * 100);
      return { days, weights };
    },
    tournament,
    async setTournament(name, date) { await training.plans.setTournament(name, date); await d.onTournamentChanged?.(); return (await tournament())!; },
    async completeStep(kind) {
      const { sessionId, day } = await training.plans.today();
      const row = await db.get<{ item_results: string }>('SELECT item_results FROM training_sessions WHERE id = ?', [sessionId]);
      const done = new Set(json<unknown[]>(row?.item_results, []).map(String));
      if (done.has(kind)) return today(); // idempotent: finishing the same step twice changes nothing
      done.add(kind);
      const all = day.items.every((it) => done.has(ITEM_KIND[it.type]));
      if (all) await training.plans.complete(sessionId, [...done]);
      else await db.run('UPDATE training_sessions SET item_results = ? WHERE id = ?', [JSON.stringify([...done]), sessionId]);
      return today();
    },
  };
}

// ---------------------------------------------------------------------------------------------- analytics
/** Lichess-style move accuracy from the win-probability drop (0..100). */
export function moveAccuracy(deltaW: number): number {
  return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * deltaW) - 3.1669));
}

export function createRealAnalytics(d: { db: Db; time: TimeSource; training: CoreTraining; notImplemented: NotImpl }): RealAnalyticsFacade {
  const { db, time, training } = d;
  const warRoom = async (days: number): Promise<WarRoomData> => {
    const since = new Date(time.nowMs() - days * 86_400_000).toISOString();
    const mine = await db.all<{ ply: number; phase: Phase | null; win_prob_drop: number | null; complexity_index: number | null; time_spent_ms: number | null; time_flag: TimeFlag; started_at: string; source: string; std: number }>(
      `SELECT m.ply, m.phase, m.win_prob_drop, m.complexity_index, m.time_spent_ms, m.time_flag, g.started_at, g.source, CASE WHEN ${STANDARD_START_SQL('g')} THEN 1 ELSE 0 END AS std
       FROM game_moves m JOIN games g ON g.id = m.game_id
       WHERE g.status = 'COMPLETED' AND g.analysis_status = 'DONE' AND m.side = g.player_color AND g.started_at >= ? AND m.win_prob_drop IS NOT NULL`, [since]);
    const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
    const phaseMatrix = (['OPENING', 'MIDDLEGAME', 'ENDGAME'] as Phase[]).map((phase) => {
      const ms = mine.filter((m) => m.phase === phase && m.complexity_index !== null);
      return { phase, quiet: avg(ms.filter((m) => m.complexity_index! < 50).map((m) => moveAccuracy(m.win_prob_drop!))),
        sharp: avg(ms.filter((m) => m.complexity_index! >= 50).map((m) => moveAccuracy(m.win_prob_drop!))) };
    });
    const jr = await db.all<{ mistake_tags: string; win_prob_drop: number | null }>(
      `SELECT j.mistake_tags, m.win_prob_drop FROM mistake_journal j LEFT JOIN game_moves m ON m.id = j.source_game_move_id WHERE j.created_at >= ?`, [since]);
    const pareto = new Map<string, { pointsLost: number; count: number }>();
    for (const r of jr) {
      for (const t of json<string[]>(r.mistake_tags, []).slice(0, 1)) {
        const e = pareto.get(t) ?? { pointsLost: 0, count: 0 };
        e.pointsLost += (r.win_prob_drop ?? 0) / 100; e.count++;
        pareto.set(t, e);
      }
    }
    const radar = await db.all<{ eco: string; name: string | null; e: number }>(
      `SELECT eco_code AS eco, MAX(opening_name) AS name, AVG(eval_at_move_15) AS e FROM games
       WHERE eco_code IS NOT NULL AND eval_at_move_15 IS NOT NULL AND ${STANDARD_START_SQL()} AND started_at >= ? GROUP BY eco_code ORDER BY COUNT(*) DESC LIMIT 8`, [since]);
    const buckets = [[1, 10], [11, 20], [21, 30], [31, 40], [41, 50], [51, 10_000]] as const;
    const stamina = buckets.map(([lo, hi]) => {
      // Move numbers only mean something for games from the standard start (audit M1).
      const acc = avg(mine.filter((m) => m.std === 1 && Math.ceil(m.ply / 2) >= lo && Math.ceil(m.ply / 2) <= hi).map((m) => moveAccuracy(m.win_prob_drop!)));
      return acc === null ? null : { moveBucket: hi > 1000 ? `${lo}+` : `${lo}–${hi}`, accuracy: acc };
    }).filter((x): x is { moveBucket: string; accuracy: number } => x !== null);
    const series = async (source: string) => (await db.all<{ recorded_at: string; rating: number }>(
      'SELECT recorded_at, rating FROM rating_history WHERE source = ? AND recorded_at >= ? ORDER BY recorded_at', [source, since]))
      .map((r) => ({ date: r.recorded_at.slice(0, 10), value: r.rating }));
    // Date arithmetic handles older ISO timestamps without fractional seconds too.
    // Show actual saved estimates only: no current-profile seed or future samples.
    const calibratedRating = await db.all<TrendPoint>(
      `SELECT date(recorded_at) AS date, rating AS value FROM rating_history
       WHERE source = 'APP_CALIBRATED' AND julianday(recorded_at) >= julianday(?)
         AND julianday(recorded_at) <= julianday(?) ORDER BY julianday(recorded_at), id`, [since, time.nowIso()]);
    const byDay = new Map<string, number[]>();
    for (const m of mine) if (m.source.startsWith('IN_APP_')) { const k = m.started_at.slice(0, 10); byDay.set(k, [...(byDay.get(k) ?? []), moveAccuracy(m.win_prob_drop!)]); }
    const retention = (await db.all<{ d: string; pct: number }>(
      `SELECT substr(reviewed_at, 1, 10) AS d, 100.0 * AVG(is_correct) AS pct FROM srs_review_log WHERE was_first_try = 1 AND reviewed_at >= ? GROUP BY d ORDER BY d`, [since]))
      .map((r) => ({ date: r.d, value: Math.round(r.pct) }));
    const rep = await training.readiness.report(days);
    return {
      days, baselineDay: rep.baseline.inBaseline ? rep.baseline.day : null, phaseMatrix,
      pareto: [...pareto.entries()].map(([theme, v]) => ({ theme, pointsLost: Math.round(v.pointsLost * 10) / 10, count: v.count })).sort((a, b) => b.pointsLost - a.pointsLost).slice(0, 8),
      openingRadar: radar.map((r) => ({ eco: r.eco, name: r.name ?? r.eco, evalAt15: Math.round(r.e * 100) / 100 })),
      clockVsComplexity: mine.filter((m) => m.complexity_index !== null && m.time_spent_ms !== null).slice(-200)
        .map((m) => ({ complexity: m.complexity_index!, seconds: Math.round(m.time_spent_ms! / 1000), flag: m.time_flag })),
      stamina,
      trends: {
        retention, calibratedRating, puzzleRating: await series('APP_PUZZLE'),
        sparringAccuracy: [...byDay.entries()].sort().map(([date, xs]) => ({ date, value: avg(xs)! })),
        lichessRating: await series('LICHESS_RAPID'),
      },
      kpis: rep.kpis.map((k) => ({ id: k.kpiId, label: KPI_SPECS[k.kpiId].label, current: k.value, target: k.target, unit: KPI_SPECS[k.kpiId].unit, better: KPI_SPECS[k.kpiId].direction })),
      // The takeback rate is 0 by definition, so on its own it would read as a perfect 100 for a brand-new player (PM-04).
      readiness: rep.readinessIndex === null || !rep.kpis.some((k) => k.kpiId !== 'BO-08' && k.value !== null) ? null : Math.round(rep.readinessIndex),
    };
  };
  return {
    warRoom,
    async selfReport(format) {
      const w = await warRoom(30);
      const date = time.nowIso().slice(0, 10);
      const mgA = await mg.weeklyAssessment(db, time);
      const egS = await eg.sparringSummary(db);
      const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)}%`);
      const kpiRows = w.kpis.map((k) => [k.id, k.label, k.current === null ? '—' : `${k.current}${k.unit === '%' ? '%' : ` ${k.unit}`}`, k.target === null ? 'day 30' : String(k.target)]);
      const leakRows = w.pareto.map((p) => [p.theme, String(p.count), String(p.pointsLost)]);
      const phaseRows = w.phaseMatrix.map((r) => [r.phase.toLowerCase(), r.quiet === null ? '—' : `${r.quiet}%`, r.sharp === null ? '—' : `${r.sharp}%`]);
      if (format === 'pdf') {
        const blocks: PdfBlock[] = [
          { kind: 'h1', text: `${APP_NAME} — self-report` },
          { kind: 'small', text: `Generated ${date} on the phone from your own training data (last 30 days). Numbers are reported honestly; no app can promise results.` },
          { kind: 'p', text: `Readiness: ${w.readiness === null ? 'not measured yet' : `${w.readiness}/100`}${w.baselineDay !== null ? ` · baseline day ${w.baselineDay} of 30 (measuring, not judging)` : ''}` },
          { kind: 'h2', text: 'Targets (KPIs)' },
          { kind: 'table', header: ['KPI', 'Measure', 'Now', 'Target'], rows: kpiRows, widths: [1, 4, 1.5, 1.5] },
          { kind: 'h2', text: 'Biggest leaks (Root-Cause Pareto)' },
          ...(leakRows.length ? [{ kind: 'table' as const, header: ['Theme', 'Times', 'Points lost'], rows: leakRows, widths: [4, 1, 1.5] }] : [{ kind: 'p' as const, text: 'No analysed mistakes yet.' }]),
          { kind: 'h2', text: 'Accuracy by phase' },
          { kind: 'table', header: ['Phase', 'Quiet positions', 'Sharp positions'], rows: phaseRows },
          { kind: 'h2', text: 'Middlegame (this week)' },
          { kind: 'p', text: `${mgA.attempts} exercises · pass rate ${pct(mgA.passRate)} · blind accuracy ${pct(mgA.blindAccuracy)}${mgA.weakestPillar ? ` · weakest: ${mgA.weakestPillar.toLowerCase().replace(/_/g, ' ')}` : ''}${mgA.needsWork ? ' · flagged for extra middlegame work next week' : ''}` },
          { kind: 'h2', text: 'Endgame sparring' },
          { kind: 'p', text: `${egS.games} games · conversion ${pct(egS.conversionRate)}${egS.avgConversionMoves !== null ? ` (avg ${egS.avgConversionMoves} moves)` : ''} · fortress/hold ${pct(egS.fortressRate)} · 50-move incidents ${egS.fiftyMoveIncidents}` },
        ];
        return { fileName: `self-report-${date}.pdf`, mime: 'application/pdf', data: buildPdf(blocks, { title: `${APP_NAME} self-report`, footer: `${APP_NAME} self-report ${date}`, creationDate: new Date(time.nowMs()) }) };
      }
      const md = [
        `# ${APP_NAME} — self-report`, '', `Generated: ${date}`, `Readiness: ${w.readiness === null ? 'not measured yet' : `${w.readiness}/100`}`, '',
        '## KPIs', ...w.kpis.map((k) => `- ${k.id} ${k.label}: ${k.current ?? '—'}${k.unit} (target ${k.target ?? '—'})`), '',
        '## Biggest leaks', ...(w.pareto.length ? w.pareto.map((p) => `- ${p.theme}: ${p.count} times`) : ['- No analysed mistakes yet.']), '',
        '## Middlegame (this week)', `- ${mgA.attempts} exercises, pass rate ${pct(mgA.passRate)}${mgA.needsWork ? ' (needs work)' : ''}`, '',
        '## Endgame sparring', `- ${egS.games} games, conversion ${pct(egS.conversionRate)}, hold ${pct(egS.fortressRate)}`,
      ].join('\n');
      return { fileName: `self-report-${date}.md`, mime: 'text/markdown', data: md };
    },
  };
}
