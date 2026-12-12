// Post-game analysis pipeline (BRD §5.1 "completion queues background analysis", §3.1, §3.2, §3.4, §3.5, §3.6,
// FR-COACH-04/05/08/09). Runs for in-app games (GameCompletedHook) and for imported Lichess / OTB games.
//
// Per game: analyse every position at the ANALYSIS budget with MultiPV 3 (use cloud eval only where history
// cannot affect repetition) → per-move eval / best move / ΔW / tier / PCI / time flag / phase → phase ACPLs,
// eval at move 15, clock reserve → 4-layer autopsy for every player move with ΔW ≥ 7 % (not near-equal) →
// Mistake Journal item → Root-Cause links → Opening Debrief → analysis_status DONE.
//
// Evaluation convention (shared/types.ts EVAL_CONVENTION): game_moves.eval_before_cp / eval_after_cp are centipawns
// from the MOVER's perspective; games.eval_at_move_15 is PAWNS from the PLAYER's perspective.
//
// Fair play / CPU: only COMPLETED games are analysed, and a run yields (status back to PENDING) as soon as a game
// becomes ACTIVE, so the analysis never competes with a live game's engine and never touches a live position.
import type { Db, IdSource, TimeSource } from '../shared/platform';
import { cryptoIds, systemTime } from '../shared/platform';
import type { AnalysisProvider, AutopsyInput, AutopsyOutput, TablebasePort } from '../shared/ports';
import type { AnalysisResult, MistakeTier, Phase, SearchLimits, TimeControl, TimeFlag } from '../shared/types';
import { CP_CLAMP, computePci, lineCp, timeFlag, winProb } from '../domain/complexityIndex';
import { detectPhase, positionFromFen } from '../domain/featureExtractor';
import { evaluateDrawState, fenOf } from '../domain/drawRules';
import { playUci } from '../domain/srsScheduler';
import { applyRootCauses, findRootCauses, type MoveRecord as RootMove } from '../domain/rootCause';
import { GamesRepo, type GameRecord } from '../data/repositories/gamesRepo';
import { MovesRepo, type MoveAnalysisUpdate, type MoveRecord } from '../data/repositories/movesRepo';
import { AuditLogRepo } from '../data/repositories/auditLogRepo';
import { JobCancelledError, type BackgroundJobScope } from '../integration/backgroundJobs';
import { render } from '../domain/coachTemplates';
import { AutopsiesRepo } from '../data/repositories/autopsiesRepo';
import { gradeCoachingMove } from './coachService';
import type { CreateJournalInput } from '../domain/journal';
import { isStandardStart, isMiddlegameWindowBlunder } from '../domain/startPosition';
import { tablebaseWinToLoss } from './tablebaseRule';

/** ΔW threshold for autopsy + journal (BRD §3.1, D-15: the same 7 % everywhere). */
export const PIPELINE_DELTA_W_THRESHOLD = 7;
/** Shallow search depth for PCI volatility (§3.2 spec d=8; capped by the budget depth). */
export const PCI_SHALLOW_DEPTH = 8;
const FLAGGED: readonly MistakeTier[] = ['INACCURACY', 'MISTAKE', 'BLUNDER'];
// Two decisions by the player, with the engine’s reply in between, keep each new review short.
const JOURNAL_LINE_PLIES = 3;

function journalContinuation(fen: string, history: readonly string[], pv: readonly string[]): string[] {
  const pos = positionFromFen(fen);
  const fens = [...history.slice(Math.max(0, history.length - pos.halfmoves)), fen];
  const line: string[] = [];
  for (const uci of pv.slice(0, JOURNAL_LINE_PLIES)) {
    const played = playUci(pos, uci);
    if (!played) break;
    line.push(played.uci);
    fens.push(fenOf(pos));
    if (evaluateDrawState(fens).automatic) break;
  }
  return line.length === JOURNAL_LINE_PLIES ? line : line.slice(0, 1);
}

/** Narrow ports so tests (and the real services) can plug in CoachService / TrainingServices. */
export interface PipelineCoach {
  autopsy(input: AutopsyInput): Promise<AutopsyOutput>;
  saveAutopsy(gameMoveId: string, out: AutopsyOutput): Promise<string>;
}
export interface PipelineJournal { createFromMove(i: CreateJournalInput): Promise<string | null>; }
export interface PipelineDebrief { debrief(gameId: string): Promise<unknown>; }
export interface CloudEvalPort { evaluate(fen: string, opts?: { multiPv?: number }): Promise<AnalysisResult | null>; }

export interface AnalysisPipelineDeps {
  db: Db;
  analysis: AnalysisProvider;
  coach: PipelineCoach;
  journal: PipelineJournal;
  debrief?: PipelineDebrief;
  /** ANALYSIS budget (DeviceBudgets.perMode.ANALYSIS); read once per game. */
  budget?: () => Promise<SearchLimits | undefined> | SearchLimits | undefined;
  /** Lichess cloud eval, tried first when `isOnline()` is true. */
  cloud?: CloudEvalPort | null;
  isOnline?: () => Promise<boolean>;
  /** BRD §3.1: a tablebase win dropped into a loss is a Blunder (<= 7 pieces, cached or live answer; none offline). */
  tablebase?: TablebasePort | null;
  progress?: (p: { gameId: string; done: number; total: number }) => void | Promise<void>;
  runJob?<T>(gameId: string, fn: (job: BackgroundJobScope) => Promise<T>): Promise<T>;
  time?: TimeSource;
  ids?: IdSource;
}

export type PipelineOutcome = 'DONE' | 'FAILED' | 'CANCELLED' | 'YIELDED' | 'SKIPPED';

export interface PipelineReport {
  gameId: string;
  outcome: PipelineOutcome;
  analysedPositions: number;
  cloudPositions: number;
  autopsies: number;
  journalItems: number;
  rootCauses: number;
  error?: string;
}

/** PROPOSED default when no benchmark budget exists yet. */
export const DEFAULT_ANALYSIS_BUDGET: SearchLimits = { depth: 18, movetimeMs: 3000 };

class YieldSignal extends Error { constructor() { super('analysis yielded to a live game'); } }
type AnalysisProgress = { done: number; total: number };
type RunningAnalysis = { stopped: boolean; progress?: AnalysisProgress };
type EditAnalysis = <T>(work: (source: Db) => Promise<T>) => Promise<T>;
// `FAILED` keeps an explicitly stopped game out of automatic work on all existing save schemas.
const LAST_STOP = `(SELECT json_extract(detail, '$.stopped') FROM audit_log WHERE event='ANALYSIS_CONTROL'
  AND json_extract(detail, '$.gameId')=games.id ORDER BY CAST(json_extract(detail, '$.revision') AS INTEGER) DESC LIMIT 1)`;

function isJobCancelledError(e: unknown): boolean {
  return e instanceof JobCancelledError
    || (e instanceof Error && (e.name === 'JobCancelledError' || (e as { code?: unknown }).code === 'JOB_CANCELLED'));
}

type TablebaseWinToLossFn = (
  tb: TablebasePort | null | undefined,
  fenBefore: string,
  fenAfter: string,
  opts?: { interactive?: boolean },
) => Promise<boolean>;

const checkTablebaseWinToLoss = tablebaseWinToLoss as TablebaseWinToLossFn;

/** Classical / Rapid split for the §3.2 time flags: 60+ min base = Classical; estimated duration ≥ 8 min = Rapid. */
export function timeFlagKind(tc: TimeControl): 'CLASSICAL' | 'RAPID' | 'OTHER' {
  if (tc.initialSec >= 3600) return 'CLASSICAL';
  if (tc.initialSec + 40 * tc.incrementSec >= 480) return 'RAPID';
  return 'OTHER';
}

interface PositionEval {
  analysis: AnalysisResult | null; // null for terminal positions
  /** Side-to-move centipawns (clamped, mate = ±1000). */
  stmCp: number;
  terminal: 'CHECKMATE' | 'DRAWN' | null;
  shallow: AnalysisResult | null;
}

export class AnalysisPipeline {
  private readonly time: TimeSource;
  private readonly ids: IdSource;
  private readonly games: GamesRepo;
  private readonly moves: MovesRepo;
  private readonly audit: AuditLogRepo;
  private readonly active = new Map<string, RunningAnalysis>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: AnalysisPipelineDeps) {
    this.time = deps.time ?? systemTime;
    this.ids = deps.ids ?? cryptoIds;
    this.games = new GamesRepo(deps.db);
    this.moves = new MovesRepo(deps.db);
    this.audit = new AuditLogRepo(deps.db);
  }

  /** GameCompletedHook target. Runs serially; callers that must not block (gameService) should not await it. */
  onGameCompleted(gameId: string): Promise<PipelineReport> {
    return this.analyseGame(gameId);
  }

  progressFor(gameId: string): AnalysisProgress | undefined {
    const task = this.active.get(gameId);
    return task?.stopped ? undefined : task?.progress;
  }

  async cancelledGames(gameIds: readonly string[]): Promise<Set<string>> {
    if (!gameIds.length) return new Set();
    const rows = await this.deps.db.all<{ id: string }>(`SELECT id FROM games WHERE analysis_status='FAILED'
      AND id IN (SELECT value FROM json_each(?)) AND ${LAST_STOP}=1`, [JSON.stringify(gameIds)]);
    return new Set(rows.map(({ id }) => id));
  }

  private async recordControl(source: Db, gameId: string, stopped: boolean): Promise<void> {
    const latest = await source.get<{ revision: number }>(`SELECT COALESCE(MAX(CAST(json_extract(detail, '$.revision') AS INTEGER)),0) AS revision
      FROM audit_log WHERE event='ANALYSIS_CONTROL' AND json_extract(detail, '$.gameId')=?`, [gameId]);
    // A per-game revision survives backups and orders even operations in the same millisecond.
    await new AuditLogRepo(source).insert(this.ids.newId(), 'ANALYSIS_CONTROL', { gameId, stopped, revision: (latest?.revision ?? 0) + 1 }, this.time.nowIso());
  }

  cancel(gameId: string, edit?: EditAnalysis): Promise<boolean> {
    return this.stop(gameId, true, edit);
  }

  private async stop(gameId: string, includeQueued: boolean, edit: EditAnalysis = (work) => this.deps.db.transaction(work)): Promise<boolean> {
    const stopped = await edit(async (source) => {
      const result = await source.run(`UPDATE games SET analysis_status='FAILED' WHERE id=? AND status='COMPLETED'
        AND (analysis_status='RUNNING' OR (?=1 AND analysis_status='PENDING'))`, [gameId, Number(includeQueued)]);
      if (!result.changes) return null;
      // A queued game can start during account checks. Capture the affected run
      // under the write lock, then signal only that run after commit.
      const task = this.active.get(gameId);
      await this.recordControl(source, gameId, true);
      return { task };
    });
    if (stopped?.task) stopped.task.stopped = true;
    return stopped !== null;
  }

  /** Imported (Lichess / OTB) games and leftovers from a killed run: every COMPLETED game still PENDING/RUNNING. */
  async analysePending(limit = 50, opts?: { includeFailed?: boolean }): Promise<PipelineReport[]> {
    if (opts?.includeFailed) {
      await this.deps.db.run(
        `UPDATE games SET analysis_status = 'PENDING' WHERE status = 'COMPLETED' AND analysis_status = 'FAILED' AND COALESCE(${LAST_STOP},0)=0`,
      );
    }
    const rows = await this.deps.db.all<{ id: string }>(
      `SELECT id FROM games WHERE status = 'COMPLETED' AND analysis_status IN ('PENDING','RUNNING')
       ORDER BY COALESCE(completed_at, started_at) DESC LIMIT ?`, [limit]);
    const out: PipelineReport[] = [];
    for (const r of rows) {
      const rep = await this.onGameCompleted(r.id);
      out.push(rep);
      if (rep.outcome === 'YIELDED') break;
    }
    return out;
  }

  /** Re-queues FAILED completed games back to PENDING and (unless requeueOnly) runs analysePending on them. */
  async retryFailed(opts: { gameId?: string; limit?: number; requeueOnly?: boolean; edit?: EditAnalysis } = {}): Promise<PipelineReport[]> {
    if (opts.gameId !== undefined) {
      const gameId = opts.gameId;
      const edit = opts.edit ?? ((work) => this.deps.db.transaction(work));
      await edit(async (source) => {
        const result = await source.run(`UPDATE games SET analysis_status='PENDING' WHERE id=? AND status='COMPLETED' AND analysis_status='FAILED'`, [gameId]);
        if (result.changes) await this.recordControl(source, gameId, false);
      });
      if (opts.requeueOnly) return [];
      const rep = await this.onGameCompleted(opts.gameId);
      return rep.outcome === 'SKIPPED' ? [] : [rep];
    }
    await this.deps.db.run(
      `UPDATE games SET analysis_status = 'PENDING' WHERE status = 'COMPLETED' AND analysis_status = 'FAILED' AND COALESCE(${LAST_STOP},0)=0`,
    );
    if (opts.requeueOnly) return [];
    return this.analysePending(opts.limit);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async liveGameActive(): Promise<boolean> {
    return !!(await this.deps.db.get("SELECT id FROM games WHERE status = 'ACTIVE'"));
  }

  analyseGame(gameId: string): Promise<PipelineReport> {
    return this.enqueue(() => this.executeGame(gameId));
  }

  private async executeGame(gameId: string): Promise<PipelineReport> {
    const report: PipelineReport = { gameId, outcome: 'SKIPPED', analysedPositions: 0, cloudPositions: 0, autopsies: 0, journalItems: 0, rootCauses: 0 };
    const g = await this.games.getById(gameId);
    if (!g || g.status !== 'COMPLETED' || (g.analysisStatus !== 'PENDING' && g.analysisStatus !== 'RUNNING')) return report;
    if (await this.liveGameActive()) { report.outcome = 'YIELDED'; return report; }
    const task: RunningAnalysis = { stopped: false };
    this.active.set(gameId, task);
    const finish = async (status: GameRecord['analysisStatus']) => this.deps.db.run(
      "UPDATE games SET analysis_status=? WHERE id=? AND status='COMPLETED' AND analysis_status='RUNNING'", [status, gameId]);
    try {
      const begun = await this.deps.db.run("UPDATE games SET analysis_status='RUNNING' WHERE id=? AND status='COMPLETED' AND analysis_status IN ('PENDING','RUNNING')", [gameId]);
      if (!begun.changes) return report;
      const run = async (job?: BackgroundJobScope) => {
        const guard = () => { if (task.stopped) throw new JobCancelledError('CANCELLED'); job?.guard(); };
        guard();
        await this.run(g, report, guard, async (done, total) => {
          task.progress = { done, total };
          job?.update({ progress: done, total, text: 'Analysing your game' });
          await this.deps.progress?.({ gameId, done, total });
        });
        guard();
        report.outcome = (await finish('DONE')).changes ? 'DONE' : 'CANCELLED';
      };
      if (this.deps.runJob) await this.deps.runJob(gameId, run); else await run();
    } catch (e) {
      if (task.stopped || (e instanceof JobCancelledError && e.reason === 'CANCELLED')) {
        // A delayed notification belongs to this run, even if a restart has already been queued.
        if (!task.stopped) await this.stop(gameId, false);
        report.outcome = 'CANCELLED';
        return report;
      }
      if (e instanceof YieldSignal || isJobCancelledError(e)) {
        report.outcome = (await finish('PENDING')).changes ? 'YIELDED' : 'CANCELLED';
        return report;
      }
      report.outcome = (await finish('FAILED')).changes ? 'FAILED' : 'CANCELLED';
      if (report.outcome !== 'FAILED') return report;
      report.error = e instanceof Error ? e.message : String(e);
      try { await this.audit.insert(this.ids.newId(), 'ANALYSIS_FAILED', { gameId, error: report.error }, this.time.nowIso()); } catch { /* ignore */ }
    } finally {
      this.active.delete(gameId);
    }
    return report;
  }

  // ------------------------------------------------------------------------------------------ internals

  private async run(g: GameRecord, report: PipelineReport, guard: () => void, progress: (done: number, total: number) => Promise<void>): Promise<void> {
    // The account adapter may still be refreshing the session after Stop
    // committed. Check the durable state before searches and writes.
    const ensureRunning = async (source: Db = this.deps.db): Promise<void> => {
      guard();
      if (!await source.get("SELECT 1 FROM games WHERE id=? AND analysis_status='RUNNING'", [g.id]))
        throw new JobCancelledError('CANCELLED');
      guard();
    };
    const moves = await this.moves.listByGame(g.id);
    if (moves.length === 0) return;
    const budget = { ...DEFAULT_ANALYSIS_BUDGET, ...((await this.deps.budget?.()) ?? {}) };
    const deep: SearchLimits = { ...budget, multiPv: 3 };
    const shallow: SearchLimits = { depth: Math.min(PCI_SHALLOW_DEPTH, budget.depth ?? PCI_SHALLOW_DEPTH), multiPv: 1 };
    const fens = [g.startingFen, ...moves.map((m) => m.fenAfter)];
    const played = moves.map((m) => m.uci);
    const historyBefore = (i: number) => ({ startingFen: g.startingFen, moves: played.slice(0, i) });
    const online = this.deps.cloud && this.deps.isOnline ? await this.deps.isOnline().catch(() => false) : false;
    guard();
    await progress(0, fens.length);

    // 1. Evaluate every position once (both sides): needed for ΔW, PCI spikes (root cause) and eval at move 15.
    const evals: PositionEval[] = [];
    for (let i = 0; i < fens.length; i++) {
      if (await this.liveGameActive()) throw new YieldSignal();
      guard();
      const history = historyBefore(i);
      evals.push(await this.evaluate(fens, i, { ...deep, history }, { ...shallow, history }, online, report, ensureRunning));
      guard();
      await progress(i + 1, fens.length);
    }

    // 2. Per-move analysis (compute outside DB transaction so live HTTP tablebase calls never hold SQLite locks).
    const kind = timeFlagKind(g.timeControl);
    const root: RootMove[] = [];
    const flagged: Array<{ m: MoveRecord; index: number; tier: MistakeTier; dw: number; phase: Phase; before: PositionEval; after: PositionEval }> = [];
    const perPhase: Record<Phase, number[]> = { OPENING: [], MIDDLEGAME: [], ENDGAME: [] };
    let middlegameBlunders = 0;
    const tb = this.deps.tablebase
      ? { probe: (fen: string, opts?: { interactive?: boolean }) => this.deps.tablebase!.probe(fen, { ...opts, interactive: false }) }
      : null;
    const judgments = new Map<string, AutopsyOutput>();
    const moveUpdates: Array<{ id: string; update: MoveAnalysisUpdate }> = [];
    for (let i = 0; i < moves.length; i++) {
      guard();
      const m = moves[i]!;
      const before = evals[i]!, after = evals[i + 1]!;
      const lines = before.analysis?.lines ?? [];
      const beforePos = positionFromFen(m.fenBefore);
      const tbLoss = after.terminal === null && await checkTablebaseWinToLoss(tb, m.fenBefore, m.fenAfter, { interactive: false });
      const { bestSan, reply, cpBest, cpPlayed, deltaW, tier, isNearEqual, alternatives } = gradeCoachingMove({
        beforePos, afterPos: positionFromFen(m.fenAfter), playedSan: m.san, lines, afterLine: after.analysis?.lines[0],
        terminal: after.terminal, minimumDepth: deep.depth ?? DEFAULT_ANALYSIS_BUDGET.depth!, tablebaseLoss: tbLoss,
      });
      const best = bestSan && lines[0]?.moves[0] ? playUci(beforePos, lines[0].moves[0]) : null;
      const bestUci = best?.uci ?? null;
      // A neutral numeric fallback is not engine evidence. Leave previous results intact and allow the game to be retried.
      if (!bestUci || (!after.terminal && !reply)) {
        throw new Error(`Missing a verified engine score at ply ${m.ply}. Retry the analysis.`);
      }
      const phase = detectPhase(m.fenBefore);
      let pci: number | null = null;
      if (before.analysis && before.shallow) {
        try { pci = computePci(m.fenBefore, { shallow: before.shallow, deep: before.analysis }).pci; } catch { pci = null; }
      }
      const isPlayer = m.side === g.playerColor;
      const flag: TimeFlag = isPlayer && pci !== null && m.timeSpentMs !== null ? timeFlag(pci, m.timeSpentMs, kind) : 'NORMAL';
      const dw = Math.round(deltaW * 10) / 10;
      const cpl = Math.max(0, Math.round(cpBest - cpPlayed));
      moveUpdates.push({
        id: m.id,
        update: {
          evalBeforeCp: Math.round(cpBest), evalAfterCp: Math.round(cpPlayed),
          bestMoveUci: bestUci, bestMoveSan: best?.san ?? null,
          analysisDepth: before.analysis?.depth ?? after.analysis?.depth ?? null,
          winProbDrop: dw, cpl, isNearEqual, complexityIndex: pci, mistakeTier: tier, timeFlag: flag, phase,
        },
      });
      root.push({
        id: m.id, ply: m.ply, side: m.side, fenBefore: m.fenBefore, uci: m.uci, san: m.san, deltaW: dw,
        winProbBefore: winProb(cpBest), winProbAfter: winProb(cpPlayed), mistakeTier: tier, pci,
      });
      if (isPlayer) {
        // Use the exact scored lines from this pass. A second search can change the comparison.
        if (isNearEqual && bestSan) {
          const factSheet: AutopsyOutput['factSheet'] = {
            phase, error_tier: tier, win_prob_drop: dw, is_near_equal: true, played_move_san: m.san,
            best_move_san: bestSan, alternative_moves_san: alternatives, tactical_motifs_allowed: [],
            positional_laws_broken: [], opponent_threat_before_move: null, refutation_line_san: [],
            best_line_san: [bestSan], board_arrows: [], highlighted_squares: [],
          };
          judgments.set(m.id, { factSheet, rendered: render(factSheet) });
        }
        perPhase[phase].push(Math.min(cpl, CP_CLAMP));
        if (isMiddlegameWindowBlunder(phase, tier, m.fenBefore)) middlegameBlunders++; // BO-03: Moves 13-35
        if (FLAGGED.includes(tier) && (dw >= PIPELINE_DELTA_W_THRESHOLD || tier === 'BLUNDER') && bestUci)
          flagged.push({ m, index: i, tier, dw, phase, before, after });
      }
    }
    // 3. Game summary: phase ACPLs, eval at move 15 (pawns, player's view), clock reserve after his 15th move.
    const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);
    const e15 = evals[30];
    let evalAtMove15: number | null = null;
    // Only from the standard start: after a set-up position (bridge, endgames, banded modes, FEN imports) ply 30 is not "move 15".
    const standardStart = isStandardStart(g.startingFen);
    if (standardStart && moves.length >= 30 && e15) {
      const stmIsPlayer = (fens[30]!.split(' ')[1] === 'w' ? 'WHITE' : 'BLACK') === g.playerColor;
      evalAtMove15 = Math.round(((stmIsPlayer ? e15.stmCp : -e15.stmCp) / 100) * 100) / 100;
    }
    const mine = moves.filter((m) => m.side === g.playerColor);
    const m15 = mine[14];
    const clockReservePctMove15 = standardStart && m15 && m15.clockRemainingMs !== null && g.timeControl.initialSec > 0
      ? Math.round(Math.max(0, Math.min(100, (m15.clockRemainingMs / (g.timeControl.initialSec * 1000)) * 100)) * 10) / 10
      : null;

    await this.deps.db.transaction(async (tx) => {
      await ensureRunning(tx);
      const moves = new MovesRepo(tx);
      const games = new GamesRepo(tx);
      for (const u of moveUpdates) {
        await moves.setAnalysis(u.id, u.update);
      }
      const explanations = new AutopsiesRepo(tx);
      // A retry or deeper pass can reverse a live grade. Invalidate stale explanations
      // with the move update, before the flagged path can reuse an old judgment.
      for (const previous of await explanations.listByGame(g.id)) {
        const id = previous.gameMoveId;
        if (previous.factSheet.is_near_equal || judgments.has(id)) {
          await tx.run('DELETE FROM coaching_autopsies WHERE game_move_id = ?', [id]);
        }
      }
      for (const [id, output] of judgments) {
        // Discard only unattempted practice queued by a prior, interrupted analysis.
        await tx.run(`DELETE FROM mistake_journal WHERE source_game_move_id = ?
          AND NOT EXISTS (SELECT 1 FROM journal_attempts WHERE journal_id = mistake_journal.id)`, [id]);
        await explanations.insert(this.ids.newId(), id, output, this.time.nowIso());
      }
      await games.setAnalysisSummary(g.id, {
        openingAcpl: avg(perPhase.OPENING), middlegameAcpl: avg(perPhase.MIDDLEGAME), endgameAcpl: avg(perPhase.ENDGAME),
        middlegameBlunders, evalAtMove15, clockReservePctMove15,
      });
    });

    // 4. Autopsy + Mistake Journal for every flagged player move (ΔW ≥ 7 %, not a near-equal judgment call).
    for (const f of flagged) {
      if (await this.liveGameActive()) throw new YieldSignal();
      guard();
      const existing = await this.deps.db.get<{ id: string; tactical_motifs: string }>(
        'SELECT id, tactical_motifs FROM coaching_autopsies WHERE game_move_id = ?', [f.m.id]);
      let autopsyId: string | null = existing?.id ?? null;
      let motifs: string[] = existing ? safeJson(existing.tactical_motifs) : [];
      if (!existing) {
        await ensureRunning();
        const out = await this.deps.coach.autopsy({
          fenBefore: f.m.fenBefore, playedUci: f.m.uci, moverColor: f.m.side, phase: f.phase,
          history: historyBefore(f.index),
          ...(f.before.analysis ? { analysisBefore: f.before.analysis } : {}),
          ...(f.after.analysis ? { analysisAfter: f.after.analysis } : {}),
        });
        await ensureRunning();
        autopsyId = await this.deps.coach.saveAutopsy(f.m.id, out);
        motifs = out.factSheet.tactical_motifs_allowed;
        report.autopsies++;
      }
      await ensureRunning();
      const bestLineUci = journalContinuation(f.m.fenBefore, fens.slice(0, f.index), f.before.analysis?.lines[0]?.moves ?? []);
      if (!bestLineUci.length) continue;
      const jid = await this.deps.journal.createFromMove({
        sourceGameMoveId: f.m.id, fen: f.m.fenBefore, playerColor: f.m.side, tier: f.tier, winProbDrop: f.dw,
        bestLineUci, tags: motifs, phase: f.phase, autopsyId,
      });
      if (jid) report.journalItems++;
    }

    // 5. Root-Cause Backtracker (§3.5).
    await ensureRunning();
    const links = findRootCauses(root, g.playerColor);
    if (links.length) await applyRootCauses(this.deps.db, links);
    report.rootCauses = links.length;

    // 6. Opening Debrief (§3.6): repertoire_exit_ply / repertoire_exit_by.
    if (this.deps.debrief) {
      await ensureRunning();
      try { await this.deps.debrief.debrief(g.id); } catch (e) {
        if (isJobCancelledError(e)) throw e;
        await this.audit.insert(this.ids.newId(), 'OPENING_DEBRIEF_FAILED', { gameId: g.id, error: e instanceof Error ? e.message : String(e) }, this.time.nowIso());
      }
    }
  }

  private async evaluate(fens: string[], ply: number, deep: SearchLimits, shallow: SearchLimits, online: boolean, report: PipelineReport, guard: () => Promise<void>): Promise<PositionEval> {
    const fen = fens[ply]!;
    const pos = positionFromFen(fen);
    // Repetition cannot reach a position before the last capture or pawn move.
    const draw = evaluateDrawState(fens.slice(Math.max(0, ply - pos.halfmoves), ply + 1));
    if (draw.automatic === 'CHECKMATE') return { analysis: null, stmCp: -CP_CLAMP, terminal: 'CHECKMATE', shallow: null };
    if (draw.automatic) return { analysis: null, stmCp: 0, terminal: 'DRAWN', shallow: null };
    const legal = [...pos.allDests().values()].reduce((n, s) => n + s.size(), 0);
    let analysis: AnalysisResult | null = null;
    // Cloud evaluation has no repetition history. Use it only at the first recorded position or a reset.
    if (online && this.deps.cloud && (ply === 0 || pos.halfmoves === 0)) {
      try {
        const c = await this.deps.cloud.evaluate(fen, { multiPv: 3 });
        if (c && c.lines.length > 0 && (c.lines.length >= 2 || legal < 2)) { analysis = c; report.cloudPositions++; }
      } catch (e) {
        if (isJobCancelledError(e)) throw e;
        analysis = null;
      }
    }
    await guard();
    if (!analysis) analysis = await this.deps.analysis.analyse(fen, deep);
    await guard();
    report.analysedPositions++;
    const sh = await this.deps.analysis.analyse(fen, shallow);
    const pv1 = analysis.lines[0];
    return { analysis, stmCp: pv1 ? lineCp(pv1) : 0, terminal: null, shallow: sh };
  }
}

function safeJson(text: string): string[] {
  try { const v = JSON.parse(text) as unknown; return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
}

