// TRAINING workstream — single facade wiring the training domain modules for the UI (BRD §5.1 openings/srs/
// scouting/journal/woodpecker/tactics/calibration/plans/analytics-KPI contracts).
import type { Db, IdSource, TimeSource } from '../shared/platform';
import { cryptoIds, systemTime } from '../shared/platform';
import type { AnalysisProvider, ExplorerPort } from '../shared/ports';
import type { Color } from '../shared/types';
import * as cal from '../domain/calibration';
import * as srs from '../domain/srsScheduler';
import * as journal from '../domain/journal';
import * as wp from '../domain/woodpecker';
import * as plan from '../domain/planGenerator';
import * as ready from '../domain/readinessEngine';
import * as dossier from '../domain/dossier';

/** Monthly re-calibration outcome of runDueMaintenance (FR-PLAY-01, H-11). */
export type MonthlyOutcome =
  | { ran: true; rating: number; puzzleRating: number; gamesUsed: number }
  | { ran: false; reason: 'NOT_DUE' | 'NOT_CALIBRATED' | 'RUN_IN_PROGRESS' };
/** Day-30 KPI recalibration waiting for the player's accept / adjust / decline (BRD §3.x baseline: shown, then written). */
export interface Day30Pending { day: number; proposals: ready.TargetProposal[] }
export interface MaintenanceReport { monthly: MonthlyOutcome; day30: Day30Pending | null }

export const DAY30_PROPOSED_EVENT = 'KPI_DAY30_PROPOSED';
export const DAY30_DECIDED_EVENT = 'KPI_DAY30_RECALIBRATION';

export interface TrainingDeps {
  db: Db;
  time?: TimeSource;
  ids?: IdSource;
  explorer?: ExplorerPort | null;
  analysis?: AnalysisProvider | null;
  rng?: cal.Rng;
}

export class TrainingServices {
  readonly db: Db; readonly time: TimeSource; readonly ids: IdSource;
  readonly explorer: ExplorerPort | null; readonly analysis: AnalysisProvider | null; readonly rng: cal.Rng;

  constructor(deps: TrainingDeps) {
    this.db = deps.db; this.time = deps.time ?? systemTime; this.ids = deps.ids ?? cryptoIds;
    this.explorer = deps.explorer ?? null; this.analysis = deps.analysis ?? null; this.rng = deps.rng ?? Math.random;
  }

  readonly profile = {
    ensure: (o?: { displayName?: string; reportedLichessRapid?: number }) => cal.ensureProfile(this.db, this.time, o),
    settings: () => cal.readSettings(this.db),
    updateSettings: (p: Partial<cal.TrainingSettings>) => cal.updateSettings(this.db, this.time, p),
  };

  readonly repertoire = {
    create: (i: Parameters<typeof srs.createRepertoire>[3]) => srs.createRepertoire(this.db, this.ids, this.time, i),
    list: (activeOnly = false) => srs.listRepertoires(this.db, { activeOnly }),
    setActive: (id: string, active: boolean) => srs.setRepertoireActive(this.db, this.time, id, active),
    importPgn: (id: string, pgn: string, playerColor?: Color, strict = false) => srs.importRepertoirePgn(this.db, this.ids, this.time, id, pgn, playerColor, strict),
    nodes: (id: string) => srs.getRepertoireNodes(this.db, id),
    updateBriefing: (nodeId: string, b: Record<string, unknown>) => srs.updateBriefing(this.db, nodeId, b),
  };

  readonly srs = {
    /** Weighted multi-arsenal session with shock injection; answers are final (no undo). `repertoireId` drills one set. */
    buildSession: async (o: { limit?: number; repertoireId?: string } = {}) => {
      await srs.recheckPendingShocks(this.db,this.ids,this.time,this.analysis);
      return srs.buildSession(this.db, this.ids, this.time, { ...o, explorer: this.explorer, analysis: this.analysis, rng: this.rng });
    },
    recheckPendingShocks: () => srs.recheckPendingShocks(this.db,this.ids,this.time,this.analysis),
    addShockToRepertoire: (shockDrillId: string) => srs.addShockToRepertoire(this.db, this.ids, this.time, shockDrillId),
  };

  readonly openings = {
    debrief: (gameId: string) => srs.debriefGame(this.db, gameId),
    debriefPlies: (plies: { uci: string }[], color: Color) => srs.openingDebrief(this.db, plies, color),
    lineRetention: (repertoireId: string, sinceIso?: string) => srs.lineRetention(this.db, repertoireId, sinceIso),
    arsenalRetention: (sinceIso?: string) => srs.arsenalRetention(this.db, this.time, sinceIso),
  };

  readonly scouting = {
    buildDossier: (i: dossier.BuildDossierInput) => dossier.buildDossier(this.db, this.ids, this.time, i),
  };

  readonly journal = {
    createFromMove: (i: journal.CreateJournalInput) => journal.createFromMove(this.db, this.ids, this.time, i),
    createFromGame: (gameId: string) => journal.createFromGame(this.db, this.ids, this.time, gameId),
    due: (limit?: number) => journal.due(this.db, this.time, limit),
    submit: (id: string, moves: string[], ms?: number) => journal.submit(this.db, this.ids, this.time, id, moves, ms, this.analysis),
  };

  readonly woodpecker = {
    createSet: (i: wp.CreateSetInput & { puzzleIds?: string[] }) => wp.createSet(this.db, this.ids, this.time, i),
    startSet: (setId: string) => wp.startSet(this.db, this.ids, this.time, setId),
    nextPuzzle: (setId: string) => wp.nextSetPuzzle(this.db, setId),
    submit: (i: Parameters<typeof wp.submitWoodpeckerAttempt>[3]) => wp.submitWoodpeckerAttempt(this.db, this.ids, this.time, i),
    startNextCycle: (setId: string, override = false) => wp.startNextCycle(this.db, this.ids, this.time, setId, { override }),
    motifWeights: () => wp.motifWeightsFromMisses(this.db),
  };

  readonly tactics = {
    nextLadder: () => wp.nextLadderPuzzle(this.db),
    nextMotif: () => wp.nextMotifPuzzle(this.db, this.rng),
    submit: (i: Parameters<typeof wp.submitPuzzleAttempt>[3]) => wp.submitPuzzleAttempt(this.db, this.ids, this.time, i),
    warmup: () => wp.buildWarmup(this.db, this.ids, this.time),
    failedPuzzles: () => wp.failedPuzzles(this.db),
  };

  readonly calibration = {
    start: (type: 'INITIAL' | 'MONTHLY') => cal.startCalibration(this.db, this.ids, this.time, type),
    recordGame: (runId: string, gameId: string) => cal.recordAssessmentGame(this.db, runId, gameId),
    nextAssessmentCap: (games: cal.AssessmentGameResult[]) => cal.currentRating(this.db).then((seed) => cal.nextAssessmentCap(games, seed)),
    submitPuzzleTest: (runId: string, answers: cal.PuzzleTestAnswer[]) => cal.submitPuzzleTest(this.db, this.ids, this.time, runId, answers),
    submitOpeningRecall: (runId: string, r: { correct: number; total: number }) => cal.submitOpeningRecall(this.db, runId, r),
    complete: (runId: string, o?: { games?: cal.AssessmentGameResult[] }) => cal.completeCalibration(this.db, this.ids, this.time, runId, o),
    monthlyDue: () => cal.isMonthlyRecalibrationDue(this.db, this.time),
    monthly: () => cal.monthlyRecalibration(this.db, this.ids, this.time),
  };

  readonly plans = {
    week: () => plan.generateWeeklyPlan(this.db, this.ids, this.time),
    today: () => plan.todaySession(this.db, this.ids, this.time),
    complete: (sessionId: string, results?: unknown[]) => plan.completeSession(this.db, this.time, sessionId, results),
    setTournament: (name: string, date: string) => plan.setTournament(this.db, this.ids, this.time, { name, date }),
    clearTournament: () => plan.setTournament(this.db, this.ids, this.time, null),
  };

  readonly readiness = {
    seedDefaults: () => ready.seedSpecDefaults(this.db, this.ids, this.time),
    report: (days?: number) => ready.readinessReport(this.db, this.time, days),
    baseline: () => ready.baselineStatus(this.db, this.time),
    proposeDay30: (force = false) => ready.proposeDay30Targets(this.db, this.time, { force }),
    acceptDay30: (p: ready.TargetProposal[], o?: Parameters<typeof ready.acceptDay30Targets>[4]) => ready.acceptDay30Targets(this.db, this.ids, this.time, p, o),
  };

  /**
   * App-start maintenance (H-11). Safe to call on every start; each part does nothing unless due.
   *  - Monthly re-calibration runs by itself once the INITIAL calibration is done, no calibration run is open, and
   *    none completed in the last 30 days (never before the first calibration: the domain helper reports "due" for an
   *    empty history, which here would silently finish an assessment the player never did).
   *  - Day-30 KPI targets are only PROPOSED: they are surfaced via day30Pending() for War Room and written to
   *    `kpi_targets` only by acceptDay30() (the player accepts, adjusts or declines).
   */
  readonly maintenance = {
    runDue: async (): Promise<MaintenanceReport> => ({ monthly: await this.runMonthlyIfDue(), day30: await this.day30Pending() }),
    day30Pending: () => this.day30Pending(),
    acceptDay30: (o: { acceptedIds?: ready.KpiId[]; targetOverrides?: Partial<Record<ready.KpiId, number>> } = {}) => this.acceptDay30(o),
  };

  private async runMonthlyIfDue(): Promise<MonthlyOutcome> {
    // Calibrated = the optional Level check was done, OR (D-29) the player has played enough real Sparring games to have a
    // game-based rating. A skipped Level check must not freeze the rating after the first six games.
    const initial = await this.db.get("SELECT 1 FROM calibration_runs WHERE run_type = 'INITIAL' AND completed_at IS NOT NULL LIMIT 1");
    if (!initial && (await cal.sparringAssessment(this.db)).counted < cal.MIN_ASSESSMENT_GAMES) return { ran: false, reason: 'NOT_CALIBRATED' };
    await cal.pruneEmptyOpenRuns(this.db, this.time.nowMs()); // duplicates are merged and empty orphans removed: they must not block the month forever
    if (await this.db.get('SELECT 1 FROM calibration_runs WHERE completed_at IS NULL LIMIT 1')) return { ran: false, reason: 'RUN_IN_PROGRESS' };
    if (!(await cal.isMonthlyRecalibrationDue(this.db, this.time))) return { ran: false, reason: 'NOT_DUE' };
    const r = await cal.monthlyRecalibration(this.db, this.ids, this.time);
    return { ran: true, rating: r.rating, puzzleRating: r.puzzleRating, gamesUsed: r.gamesUsed };
  }

  private async day30Decided(): Promise<boolean> {
    return !!(await this.db.get('SELECT 1 FROM audit_log WHERE event = ? LIMIT 1', [DAY30_DECIDED_EVENT]));
  }

  private async day30Pending(): Promise<Day30Pending | null> {
    const st = await ready.baselineStatus(this.db, this.time);
    if (!st.started || !st.day30Reached || (await this.day30Decided())) return null;
    const proposals = await ready.proposeDay30Targets(this.db, this.time);
    if (!(await this.db.get('SELECT 1 FROM audit_log WHERE event = ? LIMIT 1', [DAY30_PROPOSED_EVENT]))) {
      await this.db.run('INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, ?, ?, ?)',
        [this.ids.newId(), DAY30_PROPOSED_EVENT, JSON.stringify({ day: st.day, proposals }), this.time.nowIso()]);
    }
    return { day: st.day ?? 31, proposals };
  }

  private async acceptDay30(o: { acceptedIds?: ready.KpiId[]; targetOverrides?: Partial<Record<ready.KpiId, number>> }): Promise<string[]> {
    const pending = await this.day30Pending();
    if (!pending) throw new Error('There are no KPI target proposals waiting (Day 30 not reached, or already decided)');
    for (const [k, v] of Object.entries(o.targetOverrides ?? {})) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`Target for ${k} must be a number of at least 0`);
    }
    // An empty acceptedIds list declines every proposal; the decision is still recorded so it is not asked again.
    return ready.acceptDay30Targets(this.db, this.ids, this.time, pending.proposals, o);
  }
}
