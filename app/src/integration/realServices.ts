// Real AppServices: composes the on-device modules (DATA, ENGINE, COACH, TRAINING, LICHESS) behind the UI contract
// (app/src/ui/services.ts). Capacitor-free: every platform capability is injected (see nativeBootstrap.ts for the
// Android wiring, app/tests/integration for the sql.js + Node-engine wiring). Where a UI method has no real backend yet
// it throws NotImplementedError with a clear message — it never returns fake data.
import { parseSan } from 'chessops/san';
import { makeUci } from 'chessops/util';
import type { Connectivity, Db, HttpClient, IdSource, NdjsonStreamClient, SecretStore, TimeSource } from '../shared/platform';
import { cryptoIds, systemTime } from '../shared/platform';
import { APP_NAME } from '../shared/branding';
import { OAUTH_REDIRECT_URI } from '../shared/oauthRedirect';
import type { AutomaticEnd, ClaimableDraw } from '../shared/ports';
import { MODE_TO_SOURCE, TOURNAMENT_MODES } from '../shared/types';
import type { DeviceBudgets, EngineProfile, GameMode, GameSource, PvLine, GoogleAuth } from '../shared/types';
import { AccountService } from '../services/accountService';
import { GoogleCloudService } from '../services/googleCloud';
import { LearningService } from '../domain/learning';
import { PracticeService, BOT_PRESETS } from '../domain/practice';
import { isBlindSubmissionThreshold, normalizeBlindSubmissionThreshold } from '../domain/woodpecker';
import { CasualPlay } from '../services/casualPlay';
import { StudyService } from '../services/studyService';
import { LocalPlay } from '../services/localPlay';
import { WatchPlay, type WatchState } from '../services/watchPlay';
import { ErrorReporter, problemReport } from '../services/errorReporter';
import { PlayerStatsService } from '../services/playerStats';
import { readStoredOpeningDebrief } from './openingDebrief';
import { pruneExpiredExplorerCache } from '../data/maintenance';
import { seedCompactPuzzleBank } from '../data/ensureCompactBank';
import { createOptionalPuzzlePacks, type OptionalPuzzlePackReader } from '../data/optionalPuzzlePacks';
import { fetchGamePgn } from '../lichess/gameUrl';
import { GamesRepo, type GameRecord } from '../data/repositories/gamesRepo';
import { MovesRepo } from '../data/repositories/movesRepo';
import { AutopsiesRepo } from '../data/repositories/autopsiesRepo';
import { PlayerProfileRepo } from '../data/repositories/playerProfileRepo';
import { evaluateDrawState } from '../domain/drawRules';
import { opponentThreats } from '../domain/opponentThreats';
import { positionFromFen, structuralFlags } from '../domain/featureExtractor';
import { renderRootCauseChain, type MoveRecord as RootMove } from '../domain/rootCause';
import * as cal from '../domain/calibration';
import type { EngineBridge } from '../engine/engineBridge';
import { Orchestrator } from '../engine/orchestrator';
import { runBenchmark, type BenchmarkOptions } from '../engine/benchmark';
import { GameService as CoreGameService, type CommitMoveResult as CoreCommitResult } from '../services/gameService';
import { BackupError, BackupService as CoreBackupService } from '../services/backup';
import { CoachService as CoreCoachService } from '../services/coachService';
import { TrainingServices as CoreTraining } from '../services/trainingServices';
import { AnalysisPipeline, DEFAULT_ANALYSIS_BUDGET } from '../services/analysisPipeline';
import {
  BotBridge, importPgn as importOtbPgn, exportGamePgn, LichessCloudEval, LichessExplorer, LichessGamesSync, LichessOAuth, LichessQueue, LichessStudies, LichessTablebase,
  LiveGameAnalysisBlockedError, StudySyncConflictError, assertNoAnalysisForLiveHumanGames, fetchNowPlaying, fetchUserGamesPgn, hasOngoingLichessGame, LichessHttpError,
  type BotGameSession, type BotGameState, type LichessGameJson, type Scheduler, type SyncState,
} from '../lichess';
import type {
  AppServices, AppSettings, PgnImportSummary, BotGameView, CoachingPause, CreateGameOptions, GameResult, GameSummary, InterruptionReason, LichessStatus, LiveGameView,
  ReviewView, RootCauseLink, SandboxLine, StudySyncView,
} from '../ui/services';
import { attachOpeningBriefings, seedContent as seedShippedContent, TrainingContentLoadError } from '../data/seedContent';
import { ensureDefaultArsenals } from '../domain/srsScheduler';
import { recordCurriculumStart, recordSparringMetrics } from '../domain/endgames';
import { lineTestBookMove, lineTestFor, recordLineTest } from '../domain/openingsLab';
import { uciLineToSan } from '../domain/featureExtractor';
import { playUci } from '../domain/drawRules';
import { createRealTraining, createRealPlans, createRealAnalytics } from './realTraining';
import { listTrapAlerts, modelGamesForNode } from '../domain/trapAlerts';
import { createBackgroundJobs, type JobNotifier } from './backgroundJobs';
import { NoveltyJobs } from './noveltyJobs';
import { importBundledPuzzlePack, type PackSource, type PuzzlePackStatus } from '../data/puzzlePack';
import { planReminders } from '../platform/reminderPlan';
import type { ReminderScheduler } from '../platform/reminders';
import type { BackupProgress, ExportResult } from '../platform/backupShare';
import { checkForUpdate, shouldBlockForUpdate, type AppUpdater, type UpdateCheckResult } from '../platform/appUpdate';
import type { AppUpdatePhase, AppUpdateService, AppUpdateStatus } from '../ui/services';
import type { Day30Pending, MaintenanceReport } from '../services/trainingServices';
import type { KpiId } from '../domain/readinessEngine';

export class NotImplementedError extends Error {
  readonly code = 'NOT_IMPLEMENTED';
  constructor(method: string, reason: string) {
    super(`${method} is not available yet: ${reason}`);
    this.name = 'NotImplementedError';
  }
}

class RequiredApplicationUpdateError extends Error {
  constructor() { super(`Update ${APP_NAME} before starting another game.`); }
}

/** Every AppServices method that deliberately throws NotImplementedError (kept in sync with the code; tested). */
export const NOT_IMPLEMENTED_METHODS = [] as const;

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const STUDY_MESSAGE: Record<SyncState, string> = {
  IN_SYNC: 'Your arsenal and the Lichess study match.',
  LOCAL_AHEAD: 'You changed the arsenal since the last sync: push it to the study.',
  REMOTE_AHEAD: 'The study changed on Lichess: pull it into your arsenal.',
  CONFLICT: 'Both the arsenal and the study changed. Choose which to keep: push (keep mine) or pull (merge the Lichess lines).',
};

export interface LifecycleWatcher { (cb: { onPause(): Promise<void>; onResume(): Promise<void>; onError?(e: unknown): void }): () => void; }

export interface RealServicesDeps {
  db: Db;
  secrets: SecretStore & { clearAll?(): Promise<void> };
  http: HttpClient;
  connectivity: Connectivity;
  /** Native Stockfish with WASM fallback (EngineBridge). */
  engine: EngineBridge;
  /** True when a native engine factory was configured (WASM in use ⇒ fallback banner). */
  nativeEngineConfigured?: boolean;
  /** Opens backup bytes as a temporary Db (sql.js). */
  openBytes: (bytes: Uint8Array) => Promise<Db>;
  createTempDb?: (bytes?: Uint8Array) => Promise<Db>;
  warmRestoreEngine?: () => Promise<void>;
  googleAuth?: GoogleAuth;
  /** Let the native shell paint before the first automatic database snapshot. */
  firstPaint?: () => Promise<void>;
  beginnerFeatures?: boolean;
  buildNumber?: string;
  time?: TimeSource;
  ids?: IdSource;
  /** setInterval/clearInterval for the 5 s live-game heartbeat. */
  timers?: { setInterval(fn: () => void, ms: number): unknown; clearInterval(h: unknown): void };
  heartbeatMs?: number;
  /** Lichess queue scheduler (tests). */
  scheduler?: Scheduler;
  watchLifecycle?: LifecycleWatcher;
  /** Android in-app updater (BRD D-26). Absent off-device: the update screen then never appears. */
  updater?: AppUpdater;
  /** Local, nonsecret release policy survives account switches and player-data resets. */
  updatePolicyStore?: Pick<SecretStore, 'get' | 'set' | 'remove'>;
  /** Background Lichess import hand-off (platform/syncStaging.drainStagedGames). */
  drainStagedGames?: (ingest: (line: string) => Promise<void>) => Promise<unknown>;
  resetBackgroundSync?: () => Promise<void>;
  configureBackgroundSync?: (settings: { enabled: boolean; username?: string; tokenKey?: string; sinceMs?: number }) => Promise<unknown>;
  setBackgroundSyncCursor?: (sinceMs: number) => Promise<void>;
  /**
   * Foreground-service progress notification for long jobs (analysis, Novelty Lab). With the optional members, the
   * notification permission is requested before the first start and the Cancel / timeout callbacks abort the job (H-5).
   */
  notifier?: JobNotifier;
  /** OAuth: open the authorize URL outside the app and resolve with the redirect URL handed back by Android. */
  oauthRedirect?: { redirectUri: string; openAndWait(url: string): Promise<string> };
  lichessClientId?: string;
  /** Seeds shipped content on start-up, after restore and after deleteAllData. Default: data/seedContent (generated bundle). */
  seedContent?: (db: Db) => Promise<unknown>;
  /** Long-lived NDJSON streams for the Board API (bot sparring). Without it bot sparring reports itself unavailable. */
  stream?: NdjsonStreamClient;
  benchmarkOptions?: Omit<BenchmarkOptions, 'time'>;
  /** Kick off background analysis of pending games at start-up (default true). */
  analyseOnStart?: boolean;
  /** Tests that build their own repertoire set this false; a real install always seeds the eight default opening sets. */
  seedDefaultSets?: boolean;
  /** Where the bundled puzzle pack is read from (C-3). Omitted ⇒ no first-run import. */
  puzzlePack?: { source: PackSource; batchRows?: number; yieldMs?: number; startDelayMs?: number };
  optionalPuzzlePackReader?: OptionalPuzzlePackReader;
  /** Local notifications for tournament / weekly-backup reminders (H-10). Omitted ⇒ no reminders. */
  reminders?: ReminderScheduler;
  /** Saves / shares a file through the native layer (platform/backupShare.exportFile). Omitted ⇒ file exports report failure. */
  exportFile?: (bytes: Uint8Array, fileName: string, opts?: { via?: 'saveAs' | 'share'; mimeType?: string } & BackupProgress) => Promise<ExportResult>;
  /** Clears only this app's temporary backup bridge files before deleting personal data. */
  purgeBackupCache?: () => Promise<void>;
  /** Closes every native Lichess stream (platform/closeAllLichessStreams); called from dispose(). */
  closeStreams?: () => void | Promise<void>;
  /** Backoff / timers for bot-stream reconnects (tests). */
  botReconnectBackoffMs?: readonly number[];
  /** Run monthly re-calibration + Day-30 proposals at start-up (default true). */
  maintenanceOnStart?: boolean;
}

/** State of the first-run puzzle-pack import (UI can show "Preparing puzzles… 40%"). */
export interface PuzzlePackProgress { status: 'IDLE' | 'IMPORTING' | PuzzlePackStatus | 'FAILED'; imported: number; total: number; error?: string }
/** Result of a native file hand-off. `ok` is true only when Android confirmed the save / share (C-1). */
export type FileExportOutcome = ExportResult & { fileName: string };
/** Context that makes a review position "derived from the reviewed game" (M-2). `fromPly` 0 = start position. */
export interface ReviewAnalysisContext { gameId: string; fromPly: number; variation?: string[] }

/**
 * Members the real services expose on top of the AppServices contract (also reachable via the same names on
 * `handle.services` at runtime). The UI contract (app/src/ui/services.ts) must declare them before screens use them.
 */
export interface NativeServiceExtras {
  files: RealServicesHandle['files'];
  puzzlePack: RealServicesHandle['puzzlePack'];
  syncReminders: RealServicesHandle['syncReminders'];
}

export interface RealServicesHandle {
  services: AppServices & NativeServiceExtras;
  core: {
    games: CoreGameService; coach: CoreCoachService; training: CoreTraining; pipeline: AnalysisPipeline; backup: CoreBackupService;
    lichessQueue: LichessQueue; gamesSync: LichessGamesSync;
  };
  /**
   * Methods the real services already implement beyond the current AppServices contract; the UI contract in
   * app/src/ui/services.ts needs these additions before screens can call them (see the integration hand-off).
   */
  extras: {
    analytics: { day30Proposals(): Promise<Day30Pending | null>; acceptDay30(o?: { acceptedIds?: KpiId[]; targetOverrides?: Partial<Record<KpiId, number>> }): Promise<string[]>; maintenance(): Promise<MaintenanceReport> };
    novelty: { start(ecoRoot: string): Promise<import('./noveltyJobs').NoveltyJobStatus>; status(): import('./noveltyJobs').NoveltyJobStatus; cancel(): void };
    gameService: { analysePosition(fen: string, ctx?: ReviewAnalysisContext): Promise<PvLine[]> };
    backup: { deleteAllData(opts?: { resignActiveGame?: boolean }): Promise<void> };
  };
  /** Native file exports that report a REAL success/failure (C-1). Backup + reports go through exportFile only. */
  files: {
    exportBackup(): Promise<FileExportOutcome>;
    exportSelfReport(format: 'pdf' | 'md'): Promise<FileExportOutcome>;
    exportExplanationReports(): Promise<FileExportOutcome & { count: number }>;
    exportProblemReport(): Promise<FileExportOutcome>;
    exportGamePgn(gameId: string): Promise<FileExportOutcome>;
  };
  /** First-run puzzle import progress (C-3). */
  puzzlePack: { progress(): PuzzlePackProgress; subscribe(cb: (p: PuzzlePackProgress) => void): () => void };
  /** Re-plans local reminders; `askPermission` only from a player action. */
  syncReminders(askPermission?: boolean): Promise<void>;
  /** Resolves when background work started by the services (analysis, staged imports) is idle. */
  idle(): Promise<void>;
  dispose(): void;
}

const AUTOMATIC: readonly string[] = ['CHECKMATE', 'STALEMATE', 'INSUFFICIENT_MATERIAL', 'SEVENTY_FIVE_MOVE', 'FIVEFOLD'];
const SOURCE_TO_MODE = new Map<GameSource, GameMode>((Object.entries(MODE_TO_SOURCE) as Array<[GameMode, GameSource]>).map(([m, s]) => [s, m]));
const PROFILE_NAME: Record<EngineProfile, string> = {
  LADDER_SPARRING_HUMANLIKE: 'Sparring', LADDER_CLUB_PLUS: 'Club+', LADDER_MASTER: 'Master', LADDER_HARD_APEX: 'Hard (Apex)',
  BOA: 'Boa', PRACTICAL_NIGHTMARE: 'Practical Nightmare', LICHESS_BOT: 'Lichess bot', HUMAN_OPPONENT: 'Opponent',
};

function validBudgets(b: Partial<DeviceBudgets> | undefined): DeviceBudgets | undefined {
  return b && b.perMode && b.measuredAt ? (b as DeviceBudgets) : undefined;
}

export async function createRealServices(deps: RealServicesDeps): Promise<RealServicesHandle> {
  const { db, engine } = deps;
  const time = deps.time ?? systemTime;
  const ids = deps.ids ?? cryptoIds;
  let beforeAccountChange: (() => Promise<void>) | undefined;
  let accountChangeVersion = 0;
  let startupLesson: Awaited<ReturnType<LearningService['next']>> | undefined;
  let lessonGeneration = 0;
  const clearStartupLesson = () => { lessonGeneration++; startupLesson = undefined; };
  if (deps.googleAuth && !deps.createTempDb) throw new Error('Google account storage needs a validated temporary database factory.');
  // Both local update-policy stores are installation-wide. Read them alongside
  // account restore and seeding, then wait for both before exposing services.
  const requiredUpdateKey = 'required_update_version';
  const updatePolicyStores = deps.updatePolicyStore && deps.updatePolicyStore !== deps.secrets
    ? [deps.updatePolicyStore, deps.secrets] : [deps.secrets];
  const loadingRequiredVersions = deps.updater?.available()
    ? Promise.allSettled(updatePolicyStores.map(async (store) => store.get(requiredUpdateKey))) : [];
  const accounts = deps.googleAuth && deps.createTempDb ? new AccountService({ db, auth: deps.googleAuth, secrets: deps.secrets,
    createTempDb: deps.createTempDb, time, ids, beforeAccountChange: async () => { await beforeAccountChange?.(); },
    ...(deps.beginnerFeatures ? { seedLocalCatalog: seedCompactPuzzleBank } : {}) }) : undefined;
  // The services aren't published until boot finishes. Reuse this verified
  // session for boot only. Calls after startup still read the current owner.
  const bootAllowed = !accounts || !!await accounts.restore();
  performance.mark('chess:identity');
  const googleCloud = accounts && deps.googleAuth ? new GoogleCloudService({ db, accounts, auth: deps.googleAuth,
    connectivity: deps.connectivity, buildNumber: deps.buildNumber ?? '1.0.17', time, ids }) : undefined;
  const errors = new ErrorReporter({ secrets: deps.secrets, time, ids, build: deps.buildNumber ?? 'development',
    playerId: async () => (await accounts?.current())?.playerId ?? null,
    record: async (event, playerId) => { if (!googleCloud) throw new Error('Sign in to save this error.'); await googleCloud.recordError(event, playerId); },
  });
  const nativeCrash = await deps.googleAuth?.consumeCrash?.();
  if (nativeCrash) await errors.report(nativeCrash);
  await errors.flush();
  // Cache reads enforce expiry themselves. Keep optional native work off the
  // first screen, but never start it during a fresh account's Drive pull.
  // Sign-in waits for background work. Keep the delayed pack import out of
  // that queue until the player has a usable screen, including on fresh installs.
  let deferBootTasks = !!(accounts && deps.firstPaint);
  let bootGeneration = 0;
  if (!deferBootTasks) await pruneExpiredExplorerCache(db, time.nowIso());
  const gamesRepo = new GamesRepo(db);
  const movesRepo = new MovesRepo(db);
  const autopsiesRepo = new AutopsiesRepo(db);
  const profileRepo = new PlayerProfileRepo(db);
  // Read the startup profile once. Later account changes fetch live values.
  let bootProfile = await profileRepo.get();
  if (!bootProfile) {
    await profileRepo.ensure('Player', cal.SEED_LICHESS_RAPID, time.nowIso());
    bootProfile = await profileRepo.get();
  }
  // Shipped, build-verified content (FR-MID-08): idempotent, so this is cheap after the first launch.
  const seed = deps.seedContent ?? ((d: Db) => seedShippedContent(d, { time }));
  // FR-OPEN-01: the eight default opening sets, with lines, on a fresh install. Idempotent, so it never touches a set the
  // player already has. Runs after the content seed because the opening briefings are attached from it below.
  const attachBriefings = async (d: Db) => {
    try { await attachOpeningBriefings(d); } catch { performance.mark('chess:briefings-failed'); }
  };
  const seedArsenals = async (d: Db, deferBriefings: boolean) => {
    if (deps.seedDefaultSets === false) return;
    try { await ensureDefaultArsenals(d, ids, time); } catch { /* the Openings screen still works with whatever exists */ }
    if (!deferBriefings) await attachBriefings(d);
  };
  const seedEverything = async (d: Db, deferBriefings = false) => {
    await seed(d);
    await seedArsenals(d, deferBriefings);
    if (deps.beginnerFeatures) await seedCompactPuzzleBank(d);
  };
  performance.mark('chess:profile');
  const BOT_GAME_EVENT = 'LICHESS_BOT_GAME';
  const openBotStarts = () => db.all<{ id: string; detail: string }>(
    `SELECT s.id, s.detail FROM audit_log s WHERE s.event = ?
     AND NOT EXISTS (SELECT 1 FROM audit_log e WHERE e.id = 'botgame-end-' ||
       CASE WHEN substr(s.id,1,8) = 'botgame-' THEN substr(s.id,9) ELSE s.id END)
     ORDER BY s.rowid DESC`, [BOT_GAME_EVENT]);
  let deferredTrainingError: string | undefined;
  if (bootAllowed) {
    try { await seedEverything(db, deferBootTasks); } catch (error) {
      if (error instanceof TrainingContentLoadError) {
        // Game recovery must run before any reload prompt, even on an upgrade.
        if (!await gamesRepo.getActive() && !(await openBotStarts()).length) throw error;
        deferredTrainingError = error.message;
      }
      // Other content failures leave the database intact and screens can retry.
    }
  }
  performance.mark('chess:catalogue');

  // ---------------------------------------------------------------- Lichess (single global queue)
  const queue = new LichessQueue({ http: deps.http, connectivity: deps.connectivity, time, ...(deps.scheduler ? { scheduler: deps.scheduler } : {}) });
  const oauthConfig = { clientId: deps.lichessClientId ?? 'grandmaster-forge', redirectUri: deps.oauthRedirect?.redirectUri ?? OAUTH_REDIRECT_URI, botBridge: false };
  const oauth = new LichessOAuth({ queue, secrets: deps.secrets, db, time, config: oauthConfig });
  beforeAccountChange = async () => { await oauth.signOut(); await deps.closeStreams?.(); await deps.resetBackgroundSync?.(); };
  const getToken = () => oauth.getToken();
  // Upgrade expiry metadata before native import/stream code can read the existing credential.
  await getToken();
  let interactiveLichessSignIn = false;
  const configureLinkedSync = async (restored?: boolean): Promise<void> => {
    const allowed = restored ?? (!accounts || !!await accounts.current());
    const account = allowed ? await oauth.getLinkedAccount() : null;
    const token = account ? await getToken() : null;
    const row = account ? await db.get<{ last_game_sync_ms: number }>('SELECT last_game_sync_ms FROM lichess_link WHERE id=1') : undefined;
    await deps.configureBackgroundSync?.(account && token
      ? { enabled: true, username: account.username, tokenKey: 'lichess_token', sinceMs: row?.last_game_sync_ms ?? 0 }
      : { enabled: false });
  };
  await configureLinkedSync(bootAllowed);
  performance.mark('chess:linked');
  const explorer = new LichessExplorer({ queue, db, getToken, time });
  const tablebase = new LichessTablebase({ queue, db, time, ...(deps.scheduler ? { scheduler: deps.scheduler } : {}) });
  const cloud = new LichessCloudEval({ queue, db, time });
  const gamesSync = new LichessGamesSync({ queue, db, getToken, time, ids });
  const studies = new LichessStudies({ queue, db, getToken, time, ids });

  // ---------------------------------------------------------------- engine + budgets
  let budgets = validBudgets(bootProfile?.deviceBudgets);
  if (budgets) {
    await engine.setOption('Threads', engine.impl === 'STOCKFISH_WASM' ? 1 : Math.max(1, Math.min(4, budgets.threads)));
    await engine.setOption('Hash', Math.max(1, Math.min(256, budgets.hashMb)));
  }
  const buildOrchestrator = async (rating?: number) => new Orchestrator({
    engine, explorer, tablebase, ...(budgets ? { budgets } : {}), config: { playerRating: rating ?? await cal.currentRating(db) },
  });
  let orchestrator = await buildOrchestrator(bootProfile?.calibratedRating ?? bootProfile?.reportedLichessRapid ?? cal.SEED_LICHESS_RAPID);
  const refreshOrchestrator = async () => { orchestrator = await buildOrchestrator(); };
  const analysisLimits = () => budgets?.perMode.ANALYSIS ?? DEFAULT_ANALYSIS_BUDGET;

  const coach = new CoreCoachService({ analysis: engine, db, ids, depth: budgets?.perMode.COACH_LIVE?.depth ?? 16, tablebase });
  // Live feedback runs before the reply reaches the board. Share the calibrated
  // 1.5 s allowance across the three-line comparison, reply and optional threat.
  // Keep the full-depth coach for reviews and background analysis.
  const liveCoach: import('../shared/ports').CoachPort = {
    autopsy(input) {
      const limits = budgets?.perMode.COACH_LIVE;
      const ms = Math.min(1500, limits?.movetimeMs ?? 1500);
      const shares = [3, 2, 1];
      return new CoreCoachService({ db, ids, depth: limits?.depth ?? 16, tablebase,
        analysis: { analyse(fen, search) {
          const movetimeMs = Math.max(1, Math.floor(ms * (shares.shift() ?? 1) / 6));
          return engine.analyse(fen, { ...search, movetimeMs });
        } },
      }).autopsy(input);
    },
  };
  const training = new CoreTraining({ db, time, ids, explorer, analysis: { analyse: async (fen, limits) => {
    await assertNoLiveGame('Opening practice analysis');
    const result = await engine.analyse(fen, limits);
    await assertNoLiveGame('Showing opening practice analysis');
    return result;
  } } });
  const seedTargets = async (): Promise<void> => {
    try { await training.readiness.seedDefaults(); } catch { /* KPI defaults are best-effort */ }
  };
  if (bootAllowed) await seedTargets();

  // ---------------------------------------------------------------- background work tracking
  const pending = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    const q = p.catch(() => undefined);
    pending.add(q);
    void q.finally(() => pending.delete(q));
    return p;
  };
  const pauseComputerWatch = async (store: Db = db): Promise<void> => {
    await store.run("UPDATE watch_sessions SET status='PAUSED',generation=generation+1,owner_token=NULL,updated_at=? WHERE status='RUNNING'", [time.nowIso()]);
  };
  let disposed = false;
  let cloudRetry: ReturnType<typeof setTimeout> | undefined;
  const clearCloudRetry = () => {
    if (cloudRetry !== undefined) clearTimeout(cloudRetry);
    cloudRetry = undefined;
  };
  const scheduleCloudRetry = () => {
    clearCloudRetry();
    const deadline = googleCloud?.nextRetryAt();
    if (!deadline || disposed) return;
    const delay = Math.min(2_147_483_647, Math.max(1, Date.parse(deadline) - time.nowMs()));
    cloudRetry = setTimeout(() => {
      cloudRetry = undefined;
      void track(syncCloud());
    }, delay);
  };
  // Local edits are durable immediately. Batch the expensive account snapshots
  // in a fixed window so continuous edits cannot postpone a save indefinitely.
  let autoSave: ReturnType<typeof setTimeout> | undefined;
  let watchCheckpoint = false;
  let finalWatchSave = false;
  let awaitingInitialPaint = false;
  const clearAutoSave = () => {
    awaitingInitialPaint = false;
    watchCheckpoint = false;
    finalWatchSave = false;
    if (autoSave !== undefined) clearTimeout(autoSave);
    autoSave = undefined;
  };
  const queueCloud = (watchOnly = false) => {
    if (!googleCloud || disposed) return;
    if (autoSave !== undefined) {
      // New moves never slide the checkpoint. A normal save always takes priority.
      if (!watchCheckpoint || watchOnly) return;
      clearTimeout(autoSave);
    }
    watchCheckpoint = watchOnly;
    // Watch moves are already committed locally. Checkpoint long simulations
    // once a minute instead of exporting the full database every few plies.
    autoSave = setTimeout(() => { void track(syncCloud()); }, watchOnly ? 60_000 : 1500);
  };
  const syncCloud = async (trigger: 'AUTO' | 'MANUAL' = 'AUTO', afterSignIn = false): Promise<void> => {
    clearStartupLesson();
    const drainWatch = finalWatchSave;
    clearAutoSave();
    if (!googleCloud || disposed) return;
    try {
      const result = await googleCloud.sync({ trigger, afterSignIn });
      // Stop can join the last coalesced pass after it captured its revision.
      // Allow one more pass only for a successful save with outstanding edits.
      if (drainWatch && !disposed && result.phase === 'PENDING' && result.pending > 0 &&
          !result.message && !googleCloud.nextRetryAt() && autoSave === undefined) {
        await googleCloud.sync({ trigger: 'AUTO' });
      }
    } finally { scheduleCloudRetry(); }
  };
  const waitForBackground = async (): Promise<void> => {
    while (pending.size || autoSave !== undefined) {
      if (autoSave !== undefined) void track(syncCloud());
      await Promise.all([...pending]);
    }
  };

  // Background jobs: progress notification + permission (H-5) + Cancel / Android-timeout abort.
  const bg = createBackgroundJobs(deps.notifier ?? null);
  // The pipeline has no abort switch of its own, so the engine and cloud-eval ports it receives refuse to start another
  // position once the job is aborted. It then marks the game FAILED; abortedAnalysisToPending() puts those games back to
  // PENDING so the next start (or the next sync) resumes them instead of leaving them failed.
  const pipeline = new AnalysisPipeline({
    db, analysis: engine, coach, journal: training.journal, debrief: training.openings, time, ids,
    budget: analysisLimits, cloud, isOnline: () => deps.connectivity.isOnline(), tablebase,
    runJob: (_gameId, run) => bg.run({ title: APP_NAME, text: 'Analysing your game' }, run),
  });
  const runPipeline = (fn: () => Promise<unknown>) => track(fn());

  const onGameCompleted = async (gameId: string) => {
    const g = await gamesRepo.getById(gameId);
    if (g?.source === 'IN_APP_ENDGAME') { try { await recordSparringMetrics(db, gameId); } catch { /* metrics are best-effort */ } }
    if (g?.source === 'IN_APP_CALIBRATION') {
      // Legacy mode: the game counts in the open run (opened if createGame could not, never duplicated).
      const initialDone = !!(await db.get("SELECT 1 FROM calibration_runs WHERE run_type = 'INITIAL' AND completed_at IS NOT NULL LIMIT 1"));
      await cal.recordAssessmentGame(db, await cal.openRunIfNone(db, ids, initialDone ? 'MONTHLY' : 'INITIAL'), gameId);
    }
    if (g?.source === 'IN_APP_SPARRING') {
      // D-29: the first real Sparring games refine the provisional rating (best-effort, never blocks the game end).
      try { if ((await cal.refineRatingFromSparring(db, ids, time)) !== null) await refreshOrchestrator(); } catch { /* the rating simply stays as it was */ }
    }
    // Not awaited: resign()/commitMove() must return immediately; the analysis runs in the background.
    if (googleCloud && await accounts?.current()) { await googleCloud.enqueueGame(gameId); void track(syncCloud()); }
    void runPipeline(async () => { await pipeline.onGameCompleted(gameId); if (googleCloud && await accounts?.current()) { await googleCloud.enqueueGame(gameId); await syncCloud(); } });
  };

  /** LINE_TEST: while the game follows the chosen repertoire line, the engine replies with the line's moves (FR-OPEN-06). */
  const chooseMove: typeof orchestrator.chooseMove = async (req) => {
    if (req.mode === 'LINE_TEST') {
      const active = await gamesRepo.getActive();
      const lineId = active ? await lineTestFor(db, active.id) : null;
      if (active && lineId) {
        const book = await lineTestBookMove(db, lineId, req.history, active.playerColor === 'WHITE' ? 'BLACK' : 'WHITE');
        if (book) return { uci: book, impl: engine.impl };
      }
    }
    return orchestrator.chooseMove(req);
  };
  const games = new CoreGameService({
    db, time, ids, drawRules: evaluateDrawState, coach: liveCoach,
    engine: { chooseMove: (req) => chooseMove(req) },
    drawOfferAnalysis: { analyse: (fen, limits) => engine.analyse(fen, limits) },
    onGameCompleted,
    onGameCreated: async (gameId, input, tx) => {
      await pauseComputerWatch(tx);
      if (input.endgameLessonId) await recordCurriculumStart(tx, ids, time, gameId, input.endgameLessonId);
      if (input.mode === 'LINE_TEST' && input.lineTestId) await recordLineTest(tx, ids.newId(), gameId, input.lineTestId, time.nowIso());
      if (input.localPlayerGame) await localPlay.setup(gameId, tx);
      if (input.casualBotId) await new CasualPlay({ db: tx, time, ids, engine, gameCore: games,
        assertFairPlay: () => assertCasualFairPlay() }).setup(gameId, input.casualBotId);
      // Discovery may finish during the setup above. A rejection here rolls back the entire insert.
      assertConfirmedUpdateCleared();
    },
  });
  const backup = new CoreBackupService({ db, secretStore: deps.secrets, time, ids, openBytes: deps.openBytes });

  // ---------------------------------------------------------------- settings
  const touchMove = new Map<string, boolean>();
  const readSettings = async (): Promise<AppSettings> => {
    const s = (await profileRepo.get())?.settings ?? ({} as Record<string, unknown>);
    const ui = (s.ui ?? {}) as Partial<AppSettings>;
    const rate = typeof s.shock_injection_rate === 'number' ? s.shock_injection_rate : 0.28;
    return {
      theme: ui.theme ?? 'system', touchMoveDefault: s.touch_move_strict === true, fadingBoardDefault: ui.fadingBoardDefault ?? false,
      dailyMinutes: typeof s.daily_minutes === 'number' && Number.isInteger(s.daily_minutes) && s.daily_minutes >= 15 && s.daily_minutes <= 120
        ? s.daily_minutes : cal.DEFAULT_SETTINGS.daily_minutes,
      blindSubmissionThreshold: normalizeBlindSubmissionThreshold(s.blind_submission_threshold),
      woodpeckerCooldownHours: cal.normalizeWoodpeckerCooldownHours(s.woodpecker_cooldown_hours),
      shockPct: Math.round((rate <= 1 ? rate * 100 : rate)), backupReminderWeekly: ui.backupReminderWeekly ?? true, keepAwake: ui.keepAwake ?? true,
      soundEnabled: ui.soundEnabled ?? true,
      hapticsEnabled: ui.hapticsEnabled ?? true,
      botSparring: ui.botSparring ?? false,
      // An unknown or missing value falls back to the board the app has always shown.
      boardTheme: ui.boardTheme === 'green' || ui.boardTheme === 'paper' || ui.boardTheme === 'blue' ? ui.boardTheme : 'classic',
      pieceTheme: ui.pieceTheme === 'bold' ? 'bold' : 'classic',
    };
  };

  // ---------------------------------------------------------------- live-game views
  const nativeConfigured = deps.nativeEngineConfigured ?? false;
  const engineFallback = () => engine.failovers > 0 || (nativeConfigured && engine.currentImpl === 'STOCKFISH_WASM');

  const liveView = async (gameId: string, knownHold?: boolean): Promise<LiveGameView> => {
    const g = await gamesRepo.getById(gameId);
    if (!g) throw new Error(`Game ${gameId} not found`);
    const mode = SOURCE_TO_MODE.get(g.source);
    if (!mode) throw new Error('Imported games have no live view; open them in Review');
    const moves = await movesRepo.listByGame(gameId);
    const active = g.status === 'ACTIVE';
    const fens = [g.startingFen, ...moves.map((m) => m.fenAfter)];
    // Only coaching can put the clock on hold. Reusing the committed flag avoids
    // loading the entire game, move list and interruptions again on every move.
    const av = active && mode === 'COACHING' && knownHold === undefined ? await games.getActiveGame() : null;
    const settings = await readSettings();
    const casualState = await casual.state(gameId);
    const localPlayerGame = await localPlay.isLocal(gameId);
    const canAbortBeforeFirstMove = active && moves.length <= 1 && !moves.some((m) => m.side === g.playerColor)
      && (!localPlayerGame || moves.length === 0)
      && !(await db.get('SELECT 1 FROM casual_branches WHERE game_id=? LIMIT 1', [gameId]));
    return {
      canAbortBeforeFirstMove,
      localPlayerGame,
      id: g.id, mode, engineProfile: g.engineProfile ?? 'LADDER_SPARRING_HUMANLIKE', engineImpl: g.engineImpl ?? engine.impl,
      ...(g.engineStrengthCap !== null ? { engineStrengthCap: g.engineStrengthCap } : {}),
      playerColor: g.playerColor, startingFen: g.startingFen, fen: g.currentFen,
      moves: moves.map((m) => ({ ply: m.ply, san: m.san, uci: m.uci, side: m.side })),
      clock: { ...g.clock }, timeControl: g.timeControl, status: g.status, result: g.result,
      ...(g.terminationReason ? { terminationReason: g.terminationReason } : {}),
      claimable: active ? evaluateDrawState(fens).claimable : [],
      automaticEnd: !active && g.terminationReason && AUTOMATIC.includes(g.terminationReason) ? (g.terminationReason as AutomaticEnd) : null,
      touchMoveStrict: touchMove.get(g.id) ?? settings.touchMoveDefault,
      engineFallback: engineFallback(), opponentName: g.opponentName,
      coachingHold: active && mode === 'COACHING' && (knownHold ?? (av?.gameId === g.id && av.coachingHold)),
      ...(casualState ? { casual: casualState } : {}),
    };
  };

  /** Teaching modes only: a flagged move becomes the COACHING pause payload. Tournament modes never get one. */
  const coachingOf = async (r: CoreCommitResult): Promise<CoachingPause | undefined> => {
    if (!r.move || r.mode === null || TOURNAMENT_MODES.includes(r.mode)) return undefined;
    const autopsy = r.mode === 'COACHING' ? r.autopsy : r.mode === 'ENDGAME' ? r.feedback?.autopsy ?? null : null;
    if (!autopsy) return undefined;
    const rec = await movesRepo.getByPly(r.gameId, r.move.ply);
    if (!rec) return undefined;
    return { moveId: rec.id, fenBefore: rec.fenBefore, fenAfter: rec.fenAfter, autopsy };
  };

  // ---------------------------------------------------------------- heartbeat + lifecycle
  let liveGameId: string | null = null;
  let pendingGameStarts = 0;
  const timers = deps.timers ?? { setInterval: (fn: () => void, ms: number) => globalThis.setInterval(fn, ms), clearInterval: (h: unknown) => globalThis.clearInterval(h as ReturnType<typeof setInterval>) };
  let beat: unknown = null;
  const setLive = (id: string | null) => {
    liveGameId = id;
    if (id && beat === null) beat = timers.setInterval(() => { void games.heartbeat().then((r) => { if (!r || !('fen' in r)) setLive(null); }, () => undefined); }, deps.heartbeatMs ?? 5000);
    if (!id && beat !== null) { timers.clearInterval(beat); beat = null; }
  };
  const trackLive = (v: LiveGameView) => { setLive(v.status === 'ACTIVE' ? v.id : null); return v; };

  const stopLifecycle = deps.watchLifecycle?.({
    onPause: async () => { await games.onAppPause('BACKGROUNDED'); if (googleCloud && await accounts?.current()) { await googleCloud.enqueueSave('APP_PAUSE'); void track(syncCloud()); } },
    onResume: async () => { if (accounts && !(await deps.connectivity.isOnline())) return; const v = await games.onAppResume(); if (v?.awaitingEngine && !v.paused) await games.continueEngineTurn(v.gameId); if (googleCloud && await accounts?.current()) queueCloud(); },
  });

  // ---------------------------------------------------------------- start-up: recover, drain staged imports, analyse
  const startActive = await games.getActiveGame();
  if (startActive) setLive(startActive.gameId);
  performance.mark('chess:recovery');
  // Keep game recovery on the critical path. Native import, analysis and
  // maintenance share the serialized database with Home's first lesson.
  const startImports = () => {
    if (!bootAllowed) return;
    if (deps.drainStagedGames) {
      void track(deps.drainStagedGames(async (line) => { await gamesSync.ingestGameJson(line); }).catch(() => undefined)
        .then(() => { if (deps.analyseOnStart !== false) return runPipeline(() => pipeline.analysePending()); }));
    } else if (deps.analyseOnStart !== false) {
      void runPipeline(() => pipeline.analysePending());
    }
  };
  if (!deferBootTasks) startImports();

  type HistoryRow = Pick<GameRecord, 'id' | 'source' | 'engineProfile' | 'playerColor' | 'opponentName' |
    'result' | 'status' | 'startedAt' | 'completedAt' | 'openingName' | 'analysisStatus'>;
  const summaryOf = (g: HistoryRow, cancelled = false): GameSummary => ({
    id: g.id, mode: SOURCE_TO_MODE.get(g.source) ?? null, source: g.source, engineProfile: g.engineProfile ?? 'HUMAN_OPPONENT',
    playerColor: g.playerColor, opponentName: g.opponentName, result: g.result, status: g.status, startedAt: g.startedAt,
    ...(g.completedAt ? { completedAt: g.completedAt } : {}), ...(g.openingName ? { openingName: g.openingName } : {}),
    analysisStatus: cancelled ? 'CANCELLED' : g.analysisStatus,
  });

  // Persisted bot-game lock (M-2 audit): from the moment the LICHESS_BOT_GAME audit row is written (before the challenge is
  // even sent) until a LICHESS_BOT_GAME_ENDED row exists, analysis stays locked, even when the stream cannot be (re)opened
  // (signed out, token discarded) or the app crashed between the challenge and the game id being stored.
  // `pending` = this process is inside the challenge round trip (intent persisted, game id not stored yet); `sinceMs` = when the
  // intent was written. Re-audit M-2: a lock in either state is never lifted by a (possibly stale) empty /api/account/playing.
  interface BotLock { key: string; lichessGameId: string | null; sinceMs: number; pending: boolean }
  const MIN_LOCK_AGE_MS = 60_000;
  const lockReleasableByLichess = (l: BotLock) => !l.pending && time.nowMs() - l.sinceMs >= MIN_LOCK_AGE_MS;
  let persistedLock: BotLock | null = null;
  const LOCK_MESSAGE = 'A Lichess game you started has not been confirmed as finished. Analysis stays locked (fair play) until Lichess confirms it, or you confirm in Settings that the game is over.';
  const REMOTE_LOCK_CACHE_MS = 10_000;
  let remoteClearAtMs = -Infinity;
  /** Lifts the persisted lock (writes the ENDED row). Only called after Lichess confirmed no game, or the player confirmed. */
  const releasePersistedLock = async (how: string) => {
    const l = persistedLock;
    if (!l) return;
    await markBotGameEnded({ lichessGameId: l.lichessGameId ?? '', lockKey: l.key }, undefined, how);
    persistedLock = null;
  };
  /** Why the bot-game lock holds, or null. A lock that only rests on the audit row is lifted when Lichess confirms no game is running. */
  const botLockReason = async (): Promise<string | null> => {
    if (hasOngoingLichessGame()) return 'bot game in progress';
    if (persistedLock) {
      if (await deps.connectivity.isOnline().catch(() => false)) {
        const r = await fetchNowPlaying(queue, getToken);
        if (r.kind === 'clear' && persistedLock && lockReleasableByLichess(persistedLock)) await releasePersistedLock('LICHESS_CONFIRMED');
      }
      if (persistedLock) return LOCK_MESSAGE;
    }
    return null;
  };
  /**
   * Invariant 5 (remote part, H2 audit): when signed in and online, ask Lichess (GET /api/account/playing) whether the account
   * is playing a game anywhere (Lichess app, website, another device). Any game in progress locks engine output. If Lichess
   * cannot be reached while online the check fails closed. RESIDUAL RISK: offline or signed out, the app cannot know about a
   * live game elsewhere; then fair play rests on the player (documented in the build guide and About).
   */
  const assertNoRemoteLiveGame = async () => {
    if (time.nowMs() - remoteClearAtMs < REMOTE_LOCK_CACHE_MS) return;
    if (!(await deps.connectivity.isOnline().catch(() => false))) return;
    const r = await fetchNowPlaying(queue, getToken);
    if (r.kind === 'playing') throw new LiveGameAnalysisBlockedError('you are playing a game on Lichess right now');
    if (r.kind === 'unknown') throw new LiveGameAnalysisBlockedError('could not confirm with Lichess that you are not in a live game; try again in a moment');
    if (r.kind === 'clear') remoteClearAtMs = time.nowMs();
  };

  const liveGameBlocked = (what: string) => new Error(`${what} is locked while a game is in progress (fair play)`);
  const assertNoLiveRuntime = (what: string, allowEndgameGameId?: string) => {
    if (pendingGameStarts || (liveGameId && liveGameId !== allowEndgameGameId)) throw liveGameBlocked(what);
    assertNoAnalysisForLiveHumanGames(botGame?.session ?? null);
  };

  /** Invariant 5 + FR-LICH-09: no engine output while any live game (in-app tournament game, Lichess bot game or a game on the Lichess account) runs. */
  const assertNoLiveGame = async (what: string, opts: { allowEndgameGameId?: string } = {}) => {
    assertNoLiveRuntime(what, opts.allowEndgameGameId);
    const lock = await botLockReason();
    if (lock) throw new LiveGameAnalysisBlockedError(lock);
    await assertNoRemoteLiveGame();
    const active = await gamesRepo.getActive();
    if (active && !(opts.allowEndgameGameId && active.id === opts.allowEndgameGameId && active.source === 'IN_APP_ENDGAME')) {
      throw liveGameBlocked(what);
    }
    // A game can start while the remote probe or SQLite read is still pending.
    assertNoLiveRuntime(what, opts.allowEndgameGameId);
    if (persistedLock) throw new LiveGameAnalysisBlockedError(LOCK_MESSAGE);
  };
  const assertCasualFairPlay = async () => {
    assertNoAnalysisForLiveHumanGames(botGame?.session ?? null);
    const lock = await botLockReason(); if (lock) throw new LiveGameAnalysisBlockedError(lock);
    await assertNoRemoteLiveGame();
  };
  const casual = new CasualPlay({ db, time, ids, engine, gameCore: games, assertFairPlay: assertCasualFairPlay });
  const localPlay = new LocalPlay({ db, time, gameCore: games });

  // ---------------------------------------------------------------- Lichess bot sparring (FR-LICH-09)
  interface BotLocal {
    session: BotGameSession; lichessGameId: string; botName: string; botId: string; moves: string[]; whiteMs: number; blackMs: number; status: string;
    ongoing: boolean; winner?: 'white' | 'black'; message?: string; initialSec: number; incrementSec: number; startedAtMs: number; persisted: number; finalised: boolean; lockKey: string;
  }
  const RESUMING_MESSAGE = 'Resuming your Lichess game…';
  let botGame: BotLocal | null = null;
  const botListeners = new Set<(v: BotGameView) => void>();
  const readBotSetting = async () => (await readSettings()).botSparring;
  let botEnabled = false;
  const bridge = deps.stream ? new BotBridge({
    queue, stream: deps.stream, db, getToken, get enabled() { return botEnabled; },
    ...(deps.scheduler ? { scheduler: deps.scheduler } : {}), ...(deps.botReconnectBackoffMs ? { reconnectBackoffMs: deps.botReconnectBackoffMs } : {}),
  }) : null;
  const botResult = (b: BotLocal): GameResult => (b.ongoing ? '*' : b.winner === 'white' ? '1-0' : b.winner === 'black' ? '0-1' : ['draw', 'stalemate', 'outoftime', 'timeout'].includes(b.status) && !b.winner ? '1/2-1/2' : '*');
  const botView = (b: BotLocal): BotGameView => {
    const sans = uciLineToSan(START_FEN, b.moves);
    let fen = START_FEN;
    const moves = b.moves.map((u, i) => { const side = i % 2 === 0 ? 'WHITE' as const : 'BLACK' as const; fen = playUci(fen, u); return { ply: i + 1, san: sans[i] ?? u, uci: u, side }; });
    return {
      lichessGameId: b.lichessGameId, botName: b.botName, playerColor: b.session.myColor === 'white' ? 'WHITE' : b.session.myColor === 'black' ? 'BLACK' : null,
      startingFen: START_FEN, fen, moves, whiteMs: b.whiteMs, blackMs: b.blackMs, status: b.status, ongoing: b.ongoing, result: botResult(b),
      ...(b.message ? { message: b.message } : {}),
    };
  };
  const notifyBot = () => { if (botGame) { const v = botView(botGame); for (const l of botListeners) l(v); } };
  /** Invariant 2: every move of the bot game is written to SQLite (one transaction) before anything else happens. */
  const persistBotMoves = async (b: BotLocal, moves: string[]) => {
    if (moves.length <= b.persisted) return;
    await db.transaction(async (db) => {
      for (let i = b.persisted; i < moves.length; i++) {
        await db.run("INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, 'LICHESS_BOT_MOVE', ?, ?)",
          [ids.newId(), JSON.stringify({ lichessGameId: b.lichessGameId, ply: i + 1, uci: moves[i] }), time.nowIso()]);
      }
    });
    b.persisted = moves.length;
  };
  const finaliseBotGame = async (b: BotLocal) => {
    if (b.finalised) return;
    b.finalised = true;
    const me = (await oauth.getLinkedAccount())?.username ?? 'me';
    const meP = { user: { name: me, id: me.toLowerCase() } };
    const botP = { user: { name: b.botName, id: b.botId, title: 'BOT' } };
    const white = b.session.myColor === 'black' ? botP : meP;
    const black = b.session.myColor === 'black' ? meP : botP;
    const json: LichessGameJson = {
      id: b.lichessGameId, rated: false, variant: 'standard', createdAt: b.startedAtMs, lastMoveAt: time.nowMs(), status: b.status,
      players: { white, black }, ...(b.winner ? { winner: b.winner } : {}), moves: uciLineToSan(START_FEN, b.moves).join(' '),
      clock: { initial: b.initialSec, increment: b.incrementSec },
    };
    try {
      const id = await gamesSync.ingestGameJson(json);
      if (id) {
        await db.run("UPDATE games SET source = 'LICHESS_BOT_BRIDGE', engine_profile = 'LICHESS_BOT' WHERE id = ?", [id]);
        void runPipeline(() => pipeline.analysePending()); // analysis only after the game is over
      }
    } catch { b.message = 'The game is over; it will be imported with your next Lichess sync.'; }
  };
  const onBotState = (st: BotGameState) => {
    const b = botGame;
    if (!b) return;
    b.moves = st.moves; b.whiteMs = st.wtimeMs; b.blackMs = st.btimeMs; b.status = st.status; if (st.winner) b.winner = st.winner;
    if (b.message === RESUMING_MESSAGE) delete b.message;
    void persistBotMoves(b, st.moves).then(notifyBot, notifyBot);
  };
  const onBotEnd = (st: BotGameState) => {
    const b = botGame;
    if (!b) return;
    b.ongoing = false;
    onBotState(st);
    void persistBotMoves(b, st.moves).then(() => finaliseBotGame(b)).then(() => markBotGameEnded(b, st), () => markBotGameEnded(b, st)).then(notifyBot, notifyBot);
  };
  const onBotConnection = (c: 'OPEN' | 'RECONNECTING' | 'CLOSED') => {
    const b = botGame;
    if (!b || !b.ongoing) return;
    if (c === 'RECONNECTING') b.message = 'Lost the connection to Lichess; reconnecting. Your game stays in place and analysis stays locked until Lichess confirms it ended.';
    else delete b.message;
    notifyBot();
  };
  // M-3: the bot game is persisted (start row, one row per move, end row) so that an app restart or a dropped stream can
  // never lift the analysis lock before Lichess confirms the game is over. Rows live in audit_log (no schema change).
  const BOT_GAME_ENDED_EVENT = 'LICHESS_BOT_GAME_ENDED';
  /** Lock key of a start row: legacy rows are `botgame-<gameId>` (key = game id); intent rows are `botgame-intent-<uuid>`. */
  const lockKeyOf = (rowId: string) => rowId.replace(/^botgame-/, '');
  /** Written BEFORE the challenge request: a crash between the request and the stored game id still leaves a lock. */
  const persistBotIntent = async (info: { botName: string; botId: string; initialSec: number; incrementSec: number; startedAtMs: number }): Promise<string> => {
    const rowId = `botgame-intent-${ids.newId()}`;
    await db.run('INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, ?, ?, ?)', [rowId, BOT_GAME_EVENT, JSON.stringify({ ...info, lichessGameId: null, intent: true }), time.nowIso()]);
    persistedLock = { key: lockKeyOf(rowId), lichessGameId: null, sinceMs: info.startedAtMs, pending: true };
    return lockKeyOf(rowId);
  };
  /** The challenge returned a game id: store it on the intent row. */
  const attachBotGameId = async (key: string, lichessGameId: string) => {
    await db.run("UPDATE audit_log SET detail = json_set(detail, '$.lichessGameId', ?) WHERE id = ?", [lichessGameId, `botgame-${key}`]);
    // Re-arm unconditionally: the challenge round trip is over and a real game exists, so the lock must hold (even if something
    // cleared the in-memory lock meanwhile). It then waits for an ENDED row, Lichess (after MIN_LOCK_AGE_MS) or the player.
    persistedLock = { key, lichessGameId, sinceMs: persistedLock?.key === key ? persistedLock.sinceMs : time.nowMs(), pending: false };
  };
  /** The challenge request failed without a definite refusal: the round trip is over, the lock stays (age rule still applies). */
  const endChallengePending = (key: string) => { if (persistedLock?.key === key) persistedLock = { ...persistedLock, pending: false }; };
  const markBotGameEnded = async (b: { lichessGameId: string; lockKey?: string }, st?: BotGameState, how?: string) => {
    const key = b.lockKey ?? b.lichessGameId;
    await db.run('INSERT OR IGNORE INTO audit_log (id, event, detail, created_at) VALUES (?, ?, ?, ?)', [
      `botgame-end-${key}`, BOT_GAME_ENDED_EVENT, JSON.stringify({ lichessGameId: b.lichessGameId || null, status: st?.status ?? null, ...(how ? { how } : {}) }), time.nowIso()]);
    if (persistedLock?.key === key) persistedLock = null;
  };
  /**
   * Start-up (M-2 audit): the newest persisted bot game / challenge intent with no ENDED row holds the analysis lock whatever
   * happens next (no stream dependency, signed out, token discarded, crash before the game id was stored). It is resumed
   * (stream + /api/account/playing) when possible. It lifts only when the game's end is recorded, when /api/account/playing
   * confirms no game is running, or when the player confirms in Settings that the game is over.
   */
  const recoverBotGame = async () => {
    // Exclude closed challenges inside SQLite instead of a bridge round trip
    // per historical game at each launch. Legacy ids may lack the prefix.
    const starts = await openBotStarts();
    type Open = { key: string; lichessGameId: string | null; botName: string; botId: string; initialSec: number; incrementSec: number; startedAtMs: number };
    const open: Open[] = [];
    for (const r of starts) {
      let d: Partial<Open>;
      try { d = JSON.parse(r.detail) as Partial<Open>; } catch { continue; }
      const key = lockKeyOf(r.id);
      open.push({ key, lichessGameId: d.lichessGameId ?? null, botName: d.botName ?? 'bot', botId: d.botId ?? '', initialSec: d.initialSec ?? 0, incrementSec: d.incrementSec ?? 0, startedAtMs: d.startedAtMs ?? 0 });
    }
    if (open.length === 0) return;
    // Only the newest can still be running (a challenge needs no ongoing game); older unended rows are history.
    for (const old of open.slice(1)) await markBotGameEnded({ lichessGameId: old.lichessGameId ?? '', lockKey: old.key });
    const d = open[0]!;
    persistedLock = { key: d.key, lichessGameId: d.lichessGameId, sinceMs: d.startedAtMs, pending: false }; // the lock holds from here, whatever follows
    if (!bridge || !d.lichessGameId) return; // nothing to resume: Lichess confirmation or the player's confirmation lifts it
    const moves = (await db.all<{ detail: string }>("SELECT detail FROM audit_log WHERE event = 'LICHESS_BOT_MOVE' ORDER BY rowid")).flatMap((r) => {
      try { const m = JSON.parse(r.detail) as { lichessGameId?: string; ply?: number; uci?: string }; return m.lichessGameId === d.lichessGameId && m.uci && m.ply ? [m as { ply: number; uci: string }] : []; } catch { return []; }
    }).sort((a, b) => a.ply - b.ply).map((m) => m.uci);
    botEnabled = true; // reading a game the player already started does not need the Settings switch
    try {
      const session = await bridge.startGame(d.lichessGameId, { onState: (st) => onBotState(st), onEnd: (st) => onBotEnd(st), onConnection: (c) => onBotConnection(c),
        onError: (e) => { if (botGame) { botGame.message = e.message; notifyBot(); } } });
      botGame = {
        session, lichessGameId: d.lichessGameId, botName: d.botName, botId: d.botId, moves, whiteMs: d.initialSec * 1000, blackMs: d.initialSec * 1000, status: 'started',
        ongoing: true, initialSec: d.initialSec, incrementSec: d.incrementSec, startedAtMs: d.startedAtMs, persisted: moves.length, finalised: false,
        message: RESUMING_MESSAGE, lockKey: d.key,
      };
    } catch { /* signed out / scopes missing: the persisted lock above still holds */ }
  };
  const botAvailability = async (): Promise<{ available: boolean; reason: string | null }> => {
    if (!bridge) return { available: false, reason: 'Bot sparring needs a native streaming connection that this build does not include yet.' };
    if (!(await readBotSetting())) return { available: false, reason: 'Switch on "Lichess bot sparring" in Settings, then sign in to Lichess again.' };
    if (!(await deps.connectivity.isOnline())) return { available: false, reason: 'Lichess features need internet' };
    const acct = await oauth.getLinkedAccount();
    if (!acct) return { available: false, reason: 'Sign in with Lichess first.' };
    if (!acct.scopes.includes('board:play') || !acct.scopes.includes('challenge:write')) return { available: false, reason: 'Sign in to Lichess again so the app may play bot games (board:play, challenge:write).' };
    return { available: true, reason: null };
  };

  await recoverBotGame().catch(() => undefined);

  // ---------------------------------------------------------------- first-run puzzle pack (C-3)
  let packProgress: PuzzlePackProgress = { status: 'IDLE', imported: 0, total: 0 };
  const packListeners = new Set<(p: PuzzlePackProgress) => void>();
  const setPack = (p: PuzzlePackProgress) => { packProgress = p; for (const l of packListeners) l(p); };
  let packRun: Promise<void> | null = null;
  /** Imports the bundled pack in the background (skips an already-imported one; tolerates a missing pack). */
  const startPuzzlePackImport = (): Promise<void> => {
    const pk = deps.puzzlePack;
    if (!pk) return Promise.resolve();
    if (packRun) return packRun;
    setPack({ status: 'IMPORTING', imported: 0, total: 0 });
    const lead = pk.startDelayMs ? new Promise<void>((r) => setTimeout(r, pk.startDelayMs)) : Promise.resolve();
    packRun = lead.then(() => importBundledPuzzlePack(db, pk.source, {
      nowIso: () => time.nowIso(), ...(pk.yieldMs ? { yieldMs: pk.yieldMs } : {}), ...(pk.batchRows ? { batchRows: pk.batchRows } : {}),
      onProgress: (imported, total) => setPack({ status: 'IMPORTING', imported, total }),
    })).then((r) => setPack({ status: r.status, imported: r.puzzles, total: r.puzzles }), async (e: unknown) => {
      const error = e instanceof Error ? e.message : String(e);
      setPack({ status: 'FAILED', imported: 0, total: 0, error });
      try { await db.run("INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, 'PUZZLE_PACK_IMPORT_FAILED', ?, ?)", [ids.newId(), JSON.stringify({ error }), time.nowIso()]); } catch { /* best effort */ }
    }).finally(() => { packRun = null; });
    return track(packRun);
  };
  if (!deferBootTasks) void startPuzzlePackImport();

  // ---------------------------------------------------------------- reminders (H-10)
  const syncReminders = async (askPermission = false): Promise<void> => {
    if (!deps.reminders) return;
    try {
      const st = await readSettings();
      const t = (await cal.readSettings(db)).tournament;
      await deps.reminders.apply(planReminders({ now: new Date(time.nowMs()), tournament: t ? { name: t.name, date: t.date } : null, backupWeekly: st.backupReminderWeekly }), { askPermission });
    } catch { /* reminders are best-effort and never block the app */ }
  };
  if (!deferBootTasks) void track(syncReminders(false));

  // ---------------------------------------------------------------- monthly re-calibration + Day-30 proposals (H-11)
  const runMaintenance = async (): Promise<MaintenanceReport> => {
    const r = await training.maintenance.runDue();
    if (r.monthly.ran) await refreshOrchestrator(); // new rating → new ladder strengths
    return r;
  };
  const startMaintenance = () => {
    if (deps.maintenanceOnStart !== false) void track(runMaintenance().then(() => undefined, () => undefined));
  };
  if (!deferBootTasks) startMaintenance();

  const requireLichessOnline = async () => {
    if (!(await deps.connectivity.isOnline())) throw new Error('Lichess features need internet');
    if (!(await getToken())) throw new Error('Sign in with Lichess first.');
  };
  const studyView = (arsenalId: string, studyId: string, state: SyncState): StudySyncView => ({
    arsenalId, studyId, state, message: STUDY_MESSAGE[state], canPush: state !== 'IN_SYNC', canPull: state === 'REMOTE_AHEAD' || state === 'CONFLICT',
  });

  const lichessStatus = async (): Promise<LichessStatus> => {
    const acct = await oauth.getLinkedAccount();
    const validToken = acct ? await getToken() : null;
    const online = await deps.connectivity.isOnline();
    const last = await db.get<{ t: string | null }>("SELECT MAX(created_at) AS t FROM audit_log WHERE event = 'LICHESS_SYNC'");
    return { signedIn: !!acct && !!validToken, username: acct?.username ?? null, online, lastSyncAt: last?.t ?? null };
  };

  // ---------------------------------------------------------------- review-only analysis (M-2)
  const REVIEW_ONLY_MESSAGE = 'Engine analysis is only available for positions from your own finished games (fair play: there is no free position analysis).';
  const key4 = (fen: string) => fen.trim().split(/\s+/).slice(0, 4).join(' ');
  const reviewedPosition = async (fen: string, ctx?: ReviewAnalysisContext, source: Db = db): Promise<{ fen: string; playerColor?: GameRecord['playerColor']; history?: import('../shared/types').EnginePositionHistory } | null> => {
    const target = key4(fen);
    if (!ctx) {
      // Exact position of any COMPLETED game (stored FENs are "<4 fields> <halfmove> <fullmove>", so a prefix match is exact).
      const like = `${target} %`;
      const recorded = await source.get(
        `SELECT 1 FROM games g WHERE g.status = 'COMPLETED' AND (g.starting_fen LIKE ? OR EXISTS (
           SELECT 1 FROM game_moves m WHERE m.game_id = g.id AND (m.fen_after LIKE ? OR m.fen_before LIKE ?))) LIMIT 1`, [like, like, like]);
      return recorded ? { fen } : null;
    }
    const g = await new GamesRepo(source).getById(ctx.gameId);
    if (!g || g.status !== 'COMPLETED' || !Number.isInteger(ctx.fromPly) || ctx.fromPly < 0) return null;
    // The UI counts from the recorded game start. A PGN setup can have a different absolute ply number.
    const recorded = await new MovesRepo(source).listByGame(ctx.gameId);
    const base = ctx.fromPly === 0 ? g.startingFen : recorded[ctx.fromPly - 1]?.fenAfter;
    if (!base) return null;
    const line = ctx.variation ?? [];
    if (line.length > 80) return null;
    let cur = base;
    for (const u of line) {
      try { cur = playUci(cur, u); } catch { return null; } // an illegal move is not "derived"
    }
    if (key4(cur) !== target) return null;
    return { fen: cur, playerColor: g.playerColor, history: { startingFen: g.startingFen, moves: [...recorded.slice(0, ctx.fromPly).map((move) => move.uci), ...line] } };
  };

  /**
   * Engine lines for a position of a REVIEWED game only (M-2 / Invariant 5: no free-FEN analysis box). Without `ctx` the
   * position must be an exact position of a completed game; with `ctx` it may also be reached from one of that game's
   * positions by a legal side variation (the review board's local copy).
   */
  const analysePositionImpl = async (fen: string, ctx?: ReviewAnalysisContext): Promise<PvLine[]> => {
    await assertNoLiveGame('Engine analysis');
    const position = await reviewedPosition(fen, ctx);
    if (!position) throw new Error(REVIEW_ONLY_MESSAGE);
    await assertNoLiveGame('Engine analysis');
    const result = await engine.analyse(position.fen, { ...analysisLimits(), multiPv: 3, ...(position.history ? { history: position.history } : {}) });
    await assertNoLiveGame('Showing engine analysis');
    return result.lines;
  };

  // ---------------------------------------------------------------- native file exports (C-1)
  const noExport: FileExportOutcome = { ok: false, via: 'saveAs', fileName: '', error: 'Saving files is not available on this device.' };
  const handOff = async (bytes: Uint8Array, fileName: string, via: 'saveAs' | 'share', mimeType: string, progress?: BackupProgress): Promise<FileExportOutcome> => {
    if (!deps.exportFile) return { ...noExport, via, fileName };
    try { return { ...(await deps.exportFile(bytes, fileName, { via, mimeType, ...progress })), fileName }; } catch (e) { return { ok: false, via, fileName, error: e instanceof Error ? e.message : 'file export failed' }; }
  };
  const backupFileName = (createdAt: string) => `chessboom-${createdAt.slice(0, 10)}.gfbak`;
  // Keep the selected account fixed until Android acknowledges the save. Otherwise a
  // queued account change can attach the receipt to a different player's history.
  const withBackupOwner = <T,>(save: () => Promise<T>): Promise<T> => !accounts ? save() : accounts.withAccount(async ({account}) => {
    if ((await deps.googleAuth?.restore())?.subject !== account.subject)
      throw new BackupError('NATIVE_ACCOUNT_MISMATCH','Sign in again before saving a backup.');
    return save();
  });
  const saveBackupFile = async (requireNativeSave = false, progress?: BackupProgress): Promise<FileExportOutcome> => {
    if (requireNativeSave && !deps.exportFile) return noExport;
    try {
      return await withBackupOwner(async () => {
        const { bytes, manifest } = await backup.exportBackup();
        const result = await handOff(bytes, backupFileName(manifest.createdAt), 'saveAs', 'application/octet-stream', progress);
        if (result.ok !== true) return result;
        // Android returns a content URI only after the Storage Access Framework write finishes.
        if (requireNativeSave && (result.via !== 'saveAs' || !result.uri?.startsWith('content://'))) {
          return { ...noExport, error: 'Android did not confirm where the backup was saved.' };
        }
        await backup.confirmExported(manifest);
        return result;
      });
    } catch (e) { return { ...noExport, error: e instanceof Error ? e.message : String(e) }; }
  };
  const textBytes = (t: string) => new TextEncoder().encode(t);
  /** Pending explanation reports as a Markdown file. They are marked exported only AFTER the hand-off succeeded. */
  const collectReports = async () => {
    const rows = await db.all<{ id: string; note: string | null; template_id: string | null; content_item_id: string | null; created_at: string }>(
      "SELECT id, note, template_id, content_item_id, created_at FROM template_events WHERE event = 'PLAYER_REPORT' AND exported_at IS NULL ORDER BY created_at");
    const lines = rows.map((r) => {
      let n: { note?: string; moveId?: string | null; templateIds?: string[] } = {};
      try { n = JSON.parse(r.note ?? '{}') as typeof n; } catch { n = { note: r.note ?? '' }; }
      return `- ${r.created_at} templates=${(n.templateIds ?? [r.template_id]).filter(Boolean).join(',') || '-'} content=${r.content_item_id ?? '-'} move=${n.moveId ?? '-'} note=${(n.note ?? '').replace(/\s+/g, ' ')}`;
    });
    const now = time.nowIso();
    return { rows, now, fileName: `explanation-reports-${now.slice(0, 10)}.md`, text: [`# ${APP_NAME} — explanation reports`, '', ...lines].join('\n'), count: rows.length };
  };
  const markReportsExported = async (rows: Array<{ id: string }>, now: string) => {
    await db.transaction(async (db) => { for (const r of rows) await db.run('UPDATE template_events SET exported_at = ? WHERE id = ?', [now, r.id]); });
  };

  // ---------------------------------------------------------------- backup / restore / delete-all
  const BACKUP_MESSAGES: Record<string, string> = {
    BACKUP_INVALID: `That file is not a ${APP_NAME} backup. Nothing was changed.`,
    BACKUP_CHECKSUM_MISMATCH: 'This backup is damaged (its checksum does not match). Nothing was changed.',
    BACKUP_CHECKSUM_MISSING: 'This backup cannot be verified (no checksum), so it was refused. Nothing was changed.',
    ACTIVE_GAME_IN_BACKUP: 'This backup was taken while a game was in progress. To keep the no-takeback rule it cannot be restored. Nothing was changed.',
    ACTIVE_GAME_IN_PROGRESS: 'Finish or resign your game in progress first, then try again. Nothing was changed.',
    BACKUP_INCONSISTENT: 'The games in this backup do not add up (moves and positions disagree), so it was refused. Nothing was changed.',
    SCHEMA_VERSION_MISMATCH: 'This backup was made by a different version of the app and cannot be restored here. Nothing was changed.',
    TOKEN_IN_DATABASE: 'This backup contains a Lichess sign-in token, which must never be stored in a backup, so it was refused. Nothing was changed.',
  };
  const backupMessage = (e: BackupError) => BACKUP_MESSAGES[e.code] ?? e.message;
  const backupSvc = {
    async export() {
      try {
        const f = await withBackupOwner(() => backup.exportBackup());
        return { fileName: backupFileName(f.manifest.createdAt), bytes: f.bytes };
      } catch (e) {
        if (e instanceof BackupError) throw new Error(e.message); // already player-readable ("Finish or resign the game first: …")
        throw e;
      }
    },
    ...(accounts ? { hasLegacyGames: () => accounts.hasLegacyGames(), legacyBackup: () => accounts.legacyBackup() } : {}),
    lastSuccessfulExport: () => backup.lastSuccessfulExport(),
    async restore(file: Uint8Array, options?: { adoptLegacyData?: boolean }) {
      // `file` is the picked file exactly as saved (the self-describing container): the checksum, active-game and
      // consistency checks all run inside backup.restoreBackup (H-2).
      if (await botLockReason()) return { ok: false, message: 'Finish your Lichess bot game first (or confirm in Settings that it is over), then restore. Nothing was changed.' };
      let restored: Awaited<ReturnType<typeof backup.restoreBackup>>;
      try {
        restored = accounts ? await accounts.restoreManualBackup(file, options) : await backup.restoreBackup(file);
      } catch (e) {
        return { ok: false, message: e instanceof BackupError ? backupMessage(e) : e instanceof Error ? e.message : String(e) };
      }
      const refresh = async (step: string, work: () => Promise<void>): Promise<boolean> => {
        try { await work(); return true; } catch {
          await db.run("INSERT INTO audit_log(id,event,detail,created_at) VALUES(?,'BACKUP_RESTORE_REFRESH_FAILED',?,?)",
            [ids.newId(), JSON.stringify({ step }), time.nowIso()]).catch(() => undefined);
          return false;
        }
      };
      await refresh('catalogue', () => seedEverything(db));
      const profileReady = await refresh('profile', async () => {
        budgets = validBudgets((await profileRepo.get())?.deviceBudgets);
        await refreshOrchestrator();
      });
      const liveStatusReady = await refresh('live-status', async () => setLive((await games.getActiveGame())?.gameId ?? null));
      if (accounts) void track(syncCloud());
      void track(Promise.resolve().then(startPuzzlePackImport)); // the backup may predate the puzzle pack
      void track(syncReminders(false));
      const status = profileReady && liveStatusReady ? '' : ' Reopen the app to refresh its settings.';
      return { ok: true, message: `Backup restored (${restored.tableCounts.games ?? 0} games).${status}` };
    },
    /**
     * FR-DATA-03. Delete-all is not an escape from a live game (M-6): while a game is in progress it refuses, with no
     * side effect, unless the caller passes `{ resignActiveGame: true }` after the player confirmed that the game is
     * resigned (recorded as a loss) first.
     */
    async deleteAllData(opts?: { resignActiveGame?: boolean }) {
      if (await botLockReason()) throw new Error('Finish or resign your Lichess bot game first (or confirm in Settings that it is over): Delete all data cannot end a live game silently.');
      if ((await gamesRepo.getActive()) && !opts?.resignActiveGame) throw Object.assign(new Error('Resign your game in progress first: Delete all data would end it, and that is recorded as a loss. Nothing was changed.'), { code: 'ACTIVE_GAME_IN_PROGRESS' });
      await deps.purgeBackupCache?.();
      setLive(null);
      try { await oauth.signOut(); } catch { /* offline: the token is still erased below */ }
      await backup.deleteAllData(deps.secrets, opts?.resignActiveGame ? { resignActiveGame: true } : {});
      await deps.secrets.clearAll?.();
      clearCloudRetry(); clearAutoSave();
      if (requiredUpdateVersion > 0) await persistRequiredUpdateVersion(requiredUpdateVersion);
      await deps.resetBackgroundSync?.();
      await deps.reminders?.cancelAll();
      touchMove.clear();
      budgets = undefined;
      botGame = null;
      await cal.ensureProfile(db, time);
      await training.readiness.seedDefaults();
      await seedEverything(db); // FR-DATA-03 empties shipped tables too: put the verified content back
      await refreshOrchestrator();
      void startPuzzlePackImport(); // the pack is an app asset, not user data: bring the puzzles back
      void syncReminders(false);
    },
  };

  // ---------------------------------------------------------------- training facade (+ Novelty Lab as a background job, M-7)
  const novelty = new NoveltyJobs({
    db, time, explorer, analysis: engine, isOnline: () => deps.connectivity.isOnline(), hasLichessToken: async () => !!(await getToken()),
    assertAnalysisAllowed: (what) => assertNoLiveGame(what), budgets: () => budgets, jobs: bg,
  });
  async function saveAccountEdit<T>(edit: (tx: Db) => Promise<T>,prepare?:()=>Promise<void>,watchOnly = false): Promise<T> {
    if (!accounts) { await prepare?.();return edit(db); }
    const owner = await accounts.current();
    await requirePlayer();
    await prepare?.();
    if (!owner || !googleCloud) throw new Error('Sign in to save your changes.');
    const result = await googleCloud.saveLocalEdit(owner.playerId, edit);
    queueCloud(watchOnly);
    return result;
  }
  async function requirePlayerConnection(): Promise<void> {
    if (!(await deps.connectivity.isOnline())) throw new Error('Reconnect to continue. Your games are safe on this phone.');
  }
  async function readOwnedAnalysis<T>(access: { context: string; signedOut: string; accountChanged: string; online?: boolean }, read: (source: Db) => Promise<T>): Promise<T> {
    const accountVersion = accountChangeVersion;
    const { context } = access;
    const owner = await accounts?.current();
    if (accounts && !owner) throw new Error(access.signedOut);
    if (owner && access.online) await requirePlayerConnection();
    const changed = () => new Error(access.accountChanged);
    await assertNoLiveGame(context);
    const result = owner ? await db.exclusive(async (source) => {
      const stillOwns = await source.get('SELECT 1 FROM cloud_session WHERE id=1 AND signed_in=1 AND player_id=?', [owner.playerId]);
      if (!stillOwns || accountChangeVersion !== accountVersion) throw changed();
      return read(source);
    }) : await read(db);
    await assertNoLiveGame(context);
    if (owner) {
      if ((await accounts?.current())?.playerId !== owner.playerId) throw changed();
      // Read the two persisted fences together after the last account and remote checks.
      const state = await db.get<{ signedIn: number; active: number }>(`SELECT
        EXISTS(SELECT 1 FROM cloud_session WHERE id=1 AND signed_in=1 AND player_id=?) AS signedIn,
        EXISTS(SELECT 1 FROM games WHERE status='ACTIVE') AS active`, [owner.playerId]);
      if (!state?.signedIn || accountChangeVersion !== accountVersion) throw changed();
      if (state.active) throw liveGameBlocked(context);
    }
    // Pending or live game state may change while waiting for the final SQLite read.
    assertNoLiveRuntime(context);
    if (persistedLock) throw new LiveGameAnalysisBlockedError(LOCK_MESSAGE);
    return result;
  }
  function readClockPressure<T>(read: (source: Db) => Promise<T>): Promise<T> {
    return readOwnedAnalysis({ context: 'Clock practice', signedOut: 'Sign in to start clock practice.',
      accountChanged: 'The signed-in account changed. Reopen clock practice.' }, read);
  }
  const trainingCore = createRealTraining({
    jobs: bg, novelty,
      db, time, ids, training, tablebase, isOnline: () => deps.connectivity.isOnline(),
      analysis: engine, explorer, hasLichessToken: async () => !!(await getToken()),
      fetchOpponentPgn: async (username) => fetchUserGamesPgn(queue, username, { token: await getToken() }),
      assertAnalysisAllowed: (what, opts) => assertNoLiveGame(what, opts ?? {}),
      runBenchmark: async () => {
        await assertNoLiveGame('The engine benchmark');
        const b = await runBenchmark(engine, { ...deps.benchmarkOptions, time });
        await profileRepo.updateDeviceBudgets(b, time.nowIso());
        budgets = b;
        await engine.setOption('Threads', b.threads);
        await engine.setOption('Hash', b.hashMb);
        await refreshOrchestrator();
        return b;
      },
      budgets: () => budgets,
      onCalibrationChanged: refreshOrchestrator,
      notImplemented: (m, why) => new NotImplementedError(m, why),
      repertoireMutation: saveAccountEdit,
      failedReplayMutation: saveAccountEdit,
      clockPressureRead: readClockPressure,
    });
  const failedReview = trainingCore.tactics.failedReview;
  const downloadablePacks = deps.optionalPuzzlePackReader ? createOptionalPuzzlePacks(db, deps.optionalPuzzlePackReader) : null;
  const trainingSvc = {
    ...trainingCore,
    tactics: {
      ...trainingCore.tactics,
      ...(downloadablePacks ? { downloadablePacks: {
        async list() { await requirePlayer(); return downloadablePacks.list(); },
        async install(packId: string, revision: string, onProgress?: (processed: number, total: number) => void) {
          await requirePlayer();
          await assertNoLiveGame('Puzzle downloads');
          return downloadablePacks.install(packId, revision, onProgress);
        },
      } } : {}),
      ...(failedReview ? { failedReview: {
        async next() { await requirePlayer(); return failedReview.next(); },
        async reply(attemptId: string, line: string[]) { await requirePlayer(); return failedReview.reply(attemptId, line); },
        async submit(attemptId: string, line: string[]) { await requirePlayer(); return failedReview.submit(attemptId, line); },
      } } : {}),
    },
    openings: {
      ...trainingCore.openings,
      /** Starts a paginated Novelty Lab scan in the background and returns at once (poll noveltyStatus). */
      noveltyStart: (ecoRoot: string) => novelty.start(ecoRoot),
      noveltyStatus: () => novelty.status(),
      noveltyCancel: () => novelty.cancel(),
      /** FR-OPEN-07: trap / anti-theory warnings from the arsenals' own notes and the shipped briefings. */
      trapAlerts: (arsenalId?: string) => listTrapAlerts(db, arsenalId),
      /** FR-OPEN-03: shipped model games (GM Solitaire) that belong to a line. */
      modelGames: (nodeId: string) => modelGamesForNode(db, nodeId),
    },
    srs: {
      ...trainingCore.srs,
      /** Adds the trap warnings of each card's position (FR-OPEN-07). `o.repertoireId` drills one set only. */
      async buildSession(o: { repertoireId?: string; lineIds?: string[] } = {}) {
        const session = await trainingCore.srs.buildSession(o);
        const traps = await listTrapAlerts(db, undefined, session.cards.map((c) => c.nodeId));
        const by = new Map(traps.map((t) => [t.nodeId, t.alerts]));
        return { ...session, cards: session.cards.map((c) => (by.has(c.nodeId) ? { ...c, traps: by.get(c.nodeId)! } : c)) };
      },
    },
  };
  const playerStats = new PlayerStatsService({ db, time, practiceCorrectPuzzleIds: async () => practiceCore ? practiceCore.completedPuzzleIds() : [] });
  const analyticsSvc = {
    playerStats: () => playerStats.snapshot(),
    ...createRealAnalytics({ db, time, training, notImplemented: (m, why) => new NotImplementedError(m, why) }),
    /** Day-30 KPI target proposals waiting for the player (null = none / already decided). Never auto-applied. */
    day30Proposals: (): Promise<Day30Pending | null> => training.maintenance.day30Pending(),
    /** Writes accepted (optionally adjusted) Day-30 targets; `acceptedIds: []` declines them all. */
    acceptDay30: (o: { acceptedIds?: KpiId[]; targetOverrides?: Partial<Record<KpiId, number>> } = {}) => training.maintenance.acceptDay30(o),
    /** Runs whatever re-calibration is due (idempotent) and reports it: the monthly outcome plus pending Day-30 proposals. */
    maintenance: (): Promise<MaintenanceReport> => runMaintenance(),
  };
  const plansSvc = createRealPlans({ db, time, ids, training, onTournamentChanged: () => syncReminders(true) });
  const learningCore = deps.beginnerFeatures ? new LearningService({ db, time, ids }) : undefined;
  // Read a verified owner's recommendation while React and the account shell
  // load. Never persist it or reuse it across a restore or a progress change.
  const prepareStartupLesson = () => {
    if (!learningCore || !deps.firstPaint || disposed) return;
    const generation = ++lessonGeneration;
    void track(learningCore.next().then(next => {
      if (generation === lessonGeneration) startupLesson = next;
    }, () => {
      // The screen retries through learning.next() with its normal error UI.
      performance.mark('chess:lesson-prefetch-failed');
    }));
  };
  const practiceCore = deps.beginnerFeatures ? new PracticeService({ db, time, ids,
    assertAnalysisAllowed: async (what) => { await requirePlayer(); await assertNoLiveGame(what); },
  }) : undefined;
  const saveProgress = async (reason: string): Promise<void> => {
    if (!googleCloud || !(await accounts?.current())) return;
    await googleCloud.enqueueSave(reason);
    queueCloud();
  };
  const learning = learningCore ? new Proxy(learningCore, {
    get(target, key) {
      if (key === 'startupNext') return () => startupLesson;
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      if (['submitStep', 'submitPlacement', 'skipPlacement', 'changeLevel'].includes(String(key))) return async (...args: unknown[]) => {
        clearStartupLesson();
        await requirePlayer();
        const result: unknown = await Reflect.apply(value, target, args);
        await saveProgress('LEARNING_PROGRESS');
        return result;
      };
      return value.bind(target);
    },
  }) : undefined;
  const makeStudy = (watchOnly: boolean) => new StudyService({ db, time, ids, analysis: engine, cloud, explorer,
    mutation: accounts ? (edit, prepare) => saveAccountEdit(edit, prepare, watchOnly) : undefined,
    limitedAnalysis: (fen, limits, elo) => engine.analyseWith(fen, limits, { UCI_LimitStrength: true, UCI_Elo: elo }),
    assertAnalysisAllowed: async (what) => { await requirePlayer(); await assertNoLiveGame(what); },
  });
  const studyCore = deps.beginnerFeatures ? makeStudy(false) : undefined;
  const study = studyCore ? new Proxy(studyCore, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      // Account-backed study creation already queues the snapshot in its write transaction.
      if (key === 'createStudy' && accounts) return value.bind(target);
      if (['createCollection', 'addGames', 'mergeCollections', 'createStudy', 'addMove', 'comment', 'evaluate', 'saveAnalysisSettings', 'createExercise', 'startGuess', 'guess'].includes(String(key))) return async (...args: unknown[]) => {
        await requirePlayer();
        const result: unknown = await Reflect.apply(value, target, args);
        await saveProgress('ANALYSIS_PROGRESS');
        if (key === 'evaluate') await assertNoLiveGame('Showing engine analysis');
        return result;
      };
      return value.bind(target);
    },
  }) : undefined;
  const watchCore = studyCore ? new WatchPlay({ db, time, ids, engine: { chooseMove: (request) => orchestrator.chooseMove(request) }, study: makeStudy(true),
    assertAnalysisAllowed: async (what) => { await requirePlayer(); await assertNoLiveGame(what); },
  }) : undefined;
  const watch = watchCore ? new Proxy(watchCore, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      if (['start', 'step', 'pause', 'resume', 'stop'].includes(String(key))) return async (...args: unknown[]) => {
        const result: WatchState = await Reflect.apply(value, target, args);
        if (googleCloud && await accounts?.current()) {
          await googleCloud.enqueueSave('WATCH_PROGRESS');
          // start creates a paused record immediately before the UI resumes it.
          const checkpoint = result.status === 'RUNNING' || (key === 'start' && result.status === 'PAUSED');
          if (!checkpoint) finalWatchSave = true;
          queueCloud(checkpoint);
        }
        return result;
      };
      return value.bind(target);
    },
  }) : undefined;
  const practice = practiceCore ? new Proxy(practiceCore, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      if (['submit', 'submitRush', 'endgameResult'].includes(String(key))) return async (...args: unknown[]) => {
        await requirePlayer();
        const result: unknown = await Reflect.apply(value, target, args);
        await saveProgress('PRACTICE_RESULT');
        return result;
      };
      return value.bind(target);
    },
  }) : undefined;
  const requirePlayer = async (): Promise<void> => {
    if (!accounts) return;
    if (!(await accounts.current())) throw new Error('Sign in to play.');
    await requirePlayerConnection();
  };

  async function editReviewAnalysis<T>(work: (source: Db) => Promise<T>): Promise<T> {
    const version = accountChangeVersion, owner = await accounts?.current();
    await requirePlayer();
    await assertNoLiveGame('Game analysis');
    const edit = async (source: Db) => {
      const stillOwns = !accounts || (owner && await source.get('SELECT 1 FROM cloud_session WHERE id=1 AND signed_in=1 AND player_id=?', [owner.playerId]));
      if (!stillOwns || accountChangeVersion !== version) throw new Error('The signed-in account changed. Reopen the analysis.');
      assertNoLiveRuntime('Game analysis');
      if (persistedLock) throw new LiveGameAnalysisBlockedError(LOCK_MESSAGE);
      return work(source);
    };
    return accounts ? saveAccountEdit(edit) : db.transaction(edit);
  }

  // ---------------------------------------------------------------- AppServices
  const services: Omit<AppServices, 'files' | 'puzzlePack' | 'syncReminders'> = {
    trainingRecovery: { message: deferredTrainingError, gameActive: () => gameBlocksInstallation() },
    positionThreats(request) {
      return readOwnedAnalysis({ context: 'Showing opponent threats', signedOut: 'Sign in to see opponent threats.',
        accountChanged: 'The signed-in account changed. Reopen the analysis.', online: true }, async (source) => {
        const position: { fen: string; playerColor?: GameRecord['playerColor'] } | null = request.kind === 'REVIEW'
          ? await reviewedPosition(request.fen, request.context, source)
          : studyCore ? await source.get<{ fen: string }>('SELECT fen FROM analysis_nodes WHERE study_id=? AND id=?', [request.studyId, request.nodeId]) ?? null : null;
        if (!position) throw new Error('Choose a position from a finished game or saved analysis.');
        return opponentThreats(position.fen, position.playerColor);
      });
    },
    async reportError(error) {
      await errors.report(error);
      if (googleCloud && await accounts?.current()) void track(syncCloud());
    },
    ...(learning ? { learning } : {}), ...(practice ? { practice } : {}), ...(study ? { study } : {}), ...(watch ? { watch } : {}),
    gameService: {
      async createGame(o: CreateGameOptions) {
        await requirePlayer();
        await assertUpdateAllowsNewGame();
        if (o.localPlayerGame && (o.casualBotId || o.mode !== 'COACHING')) throw new Error('Choose a two-player game without computer help.');
        { const lock = await botLockReason(); if (lock) throw new Error('Finish your Lichess bot game first (or confirm in Settings that it is over).'); }
        const bot = o.casualBotId ? BOT_PRESETS.find((b) => b.id === o.casualBotId) : undefined;
        if (o.casualBotId && !bot) throw new Error('Choose a practice bot.');
        // A suggested lesson level never locks practice. Max has no nominal Elo
        // in saved games, even if a previous manual choice supplied a cap.
        let cap = bot ? (bot.fullStrength ? undefined : bot.rating) : o.engineStrengthCap;
        const profile = !bot ? o.engineProfile : bot.fullStrength ? 'LADDER_HARD_APEX'
          : bot.rating >= 1800 ? 'LADDER_CLUB_PLUS' : 'LADDER_SPARRING_HUMANLIKE';
        if (o.mode === 'CALIBRATION' && cap === undefined) cap = await cal.currentRating(db);
        const input: Parameters<typeof games.createGame>[0] = {
          mode: bot ? 'COACHING' : o.mode, engineProfile: profile, ...(cap !== undefined ? { engineStrengthCap: cap } : {}), playerColor: o.playerColor,
          ...(o.localPlayerGame ? { localPlayerGame: true } : {}),
          ...(bot ? { casualBotId: bot.id } : {}),
          timeControl: o.timeControl, ...(o.startingFen ? { startingFen: o.startingFen } : {}),
          ...(o.endgameLessonId ? { endgameLessonId: o.endgameLessonId } : {}),
          ...(o.mode === 'LINE_TEST' && o.lineTestId ? { lineTestId: o.lineTestId } : {}),
          opponentName: o.localPlayerGame ? 'Player 2' : bot?.name ?? PROFILE_NAME[o.engineProfile] + (engine.impl === 'STOCKFISH_WASM' && nativeConfigured ? ' (backup engine)' : ''),
          playerRatingAtStart: await cal.currentRating(db),
        };
        pendingGameStarts++;
        try {
          const r = await games.createGame(input);
          // Start the assessment only once the game exists. The calibration write is idempotent.
          if (o.mode === 'CALIBRATION') {
            const initialDone = !!(await db.get("SELECT 1 FROM calibration_runs WHERE run_type = 'INITIAL' AND completed_at IS NOT NULL LIMIT 1"));
            await cal.startCalibration(db, ids, time, initialDone ? 'MONTHLY' : 'INITIAL');
          }
          if (o.touchMoveStrict !== undefined) touchMove.set(r.game.gameId, o.touchMoveStrict);
          return trackLive(await liveView(r.game.gameId, r.game.coachingHold));
        } finally {
          pendingGameStarts--;
        }
      },
      async getActiveGame() {
        const a = await games.getActiveGame();
        if (!a) { setLive(null); return null; }
        return trackLive(await liveView(a.gameId, a.coachingHold));
      },
      async commitMove(input) {
        await requirePlayer();
        let r = await games.commitMove({ gameId: input.gameId, uci: input.uci, clientMoveId: input.clientMoveId, clientTimeSpentMs: input.clientTimeSpentMs });
        if (r.engineReplyPending && r.status === 'ACTIVE') r = await games.continueEngineTurn(input.gameId); // one retry after an engine failure
        const coaching = await coachingOf(r);
        const game = trackLive(await liveView(input.gameId, r.mode === 'COACHING' && r.coachingHold));
        return coaching ? { game, coaching } : { game };
      },
      async claimDraw(gameId: string, rule: ClaimableDraw) { await games.claimDraw({ gameId, rule }); return trackLive(await liveView(gameId)); },
      async commitLocalMove(input) {
        await requirePlayer(); await localPlay.commit(input);
        return { game: trackLive(await liveView(input.gameId)) };
      },
      async finishLocalGame(gameId, outcome) {
        await localPlay.finish(gameId, outcome);
        return trackLive(await liveView(gameId));
      },
      async resign(gameId) { await games.resign(gameId); return trackLive(await liveView(gameId)); },
      async abortBeforeFirstMove(gameId) {
        await games.abortBeforeFirstMove(gameId);
        await saveProgress('GAME_ABORTED');
        return trackLive(await liveView(gameId));
      },
      async takeBack(gameId) { await requirePlayer(); const result = await casual.takeBack(gameId); if (result.ended) await onGameCompleted(gameId); return trackLive(await liveView(gameId)); },
      async offerDraw(gameId) {
        await requirePlayer(); await assertCasualFairPlay();
        const result = await games.offerDraw(gameId);
        return { accepted: result.accepted, game: trackLive(await liveView(gameId)) };
      },
      async hint(gameId) { await requirePlayer(); return casual.hint(gameId); },
      async endBridgeAtCap(gameId) { await games.endBridgeAtCap(gameId); return trackLive(await liveView(gameId)); },
      async checkClock(gameId) { await games.heartbeat(); return trackLive(await liveView(gameId)); },
      async pause(gameId, reason: InterruptionReason) { await games.onAppPause(reason); return liveView(gameId); },
      async resume(gameId) {
        let v = await games.onAppResume();
        if (v && v.gameId === gameId && v.coachingHold) v = await games.resumeAfterCoaching(gameId);
        if (v && v.gameId === gameId && v.awaitingEngine && !v.paused) await games.continueEngineTurn(gameId);
        return trackLive(await liveView(gameId));
      },
      async getReview(gameId): Promise<ReviewView> {
        await assertNoLiveGame('Review analysis');
        { const lock = await botLockReason(); if (lock) throw new LiveGameAnalysisBlockedError(lock); } // FR-LICH-09: review unlocks after it
        const rv = await games.getReview(gameId);
        await assertNoLiveGame('Showing review analysis');
        const byId = new Map(rv.moves.map((m) => [m.id, m]));
        const rootMoves: RootMove[] = rv.moves.map((m) => ({ id: m.id, ply: m.ply, side: m.side, fenBefore: m.fenBefore, uci: m.uci, san: m.san, deltaW: m.winProbDrop ?? 0 }));
        const chains: ReviewView['rootCauseChains'] = [];
        for (const m of rv.moves) {
          if (!m.isRootCause || !m.linkedTerminalMoveId) continue;
          const t = byId.get(m.linkedTerminalMoveId);
          if (!t) continue;
          let note = `Move ${positionFromFen(m.fenBefore).fullmoves} was where the problem started.`;
          try {
            note = renderRootCauseChain({ rootMoveId: m.id, terminalMoveId: t.id, rootPly: m.ply, terminalPly: t.ply, flags: structuralFlags(m.fenBefore, m.uci), triggers: [], slideMoveIds: [] }, rootMoves).text;
          } catch { /* keep the plain note */ }
          const chain: RootCauseLink[] = [
            { moveId: m.id, ply: m.ply, san: m.san, note, isRoot: true },
            { moveId: t.id, ply: t.ply, san: t.san, note: 'The decisive mistake.', isRoot: false },
          ];
          chains.push({ terminalMoveId: t.id, chain });
        }
        const g = rv.game;
        const localPlayerGame = await localPlay.isLocal(gameId);
        const mistakesReady = !!await db.get(
          `SELECT 1 FROM game_moves m JOIN mistake_journal j ON j.source_game_move_id = m.id
           WHERE m.game_id = ? AND j.is_mastered = 0 LIMIT 1`, [gameId],
        );
        const openingDebrief = await readStoredOpeningDebrief(db, gameId);
        const cancelled = g.analysisStatus === 'FAILED' && (await pipeline.cancelledGames([gameId])).has(gameId);
        await assertNoLiveGame('Showing review analysis');
        const progress = pipeline.progressFor(gameId);
        return {
          game: { ...summaryOf(g, cancelled), ...(localPlayerGame ? { localPlayerGame: true } : {}) }, mistakesReady, startingFen: g.startingFen,
          ...(g.terminationReason ? { terminationReason: g.terminationReason } : {}),
          ...(progress ? { analysisProgress: progress } : {}),
          moves: rv.moves.map((m) => ({
            id: m.id, ply: m.ply, san: m.san, uci: m.uci, side: m.side, fenBefore: m.fenBefore, fenAfter: m.fenAfter,
            ...(m.mistakeTier ? { tier: m.mistakeTier } : {}), isNearEqual: m.isNearEqual, timeFlag: m.timeFlag, ...(m.phase ? { phase: m.phase } : {}),
            ...(m.winProbDrop !== null ? { winProbDrop: m.winProbDrop } : {}),
            ...(m.bestMoveSan ? { bestMoveSan: m.bestMoveSan } : {}),
            ...(m.reflection ? { reflection: m.reflection } : {}),
            evalBeforeCp: m.evalBeforeCp, evalAfterCp: m.evalAfterCp,
            ...(m.mistakeTier ? { reason: rv.autopsies.find((a) => a.gameMoveId === m.id)?.rendered.layer1_tactical_refutation
              || (m.mistakeTier === 'BEST' ? 'This kept your best chance.' : m.mistakeTier === 'GOOD' ? 'This was a safe move.'
                : m.bestMoveSan ? `A better move was ${m.bestMoveSan}. Try it on the board.` : 'This gave the other side a chance. Try another move on the board.') } : {}),
            ...(m.clockRemainingMs !== null ? { clockRemainingMs: m.clockRemainingMs } : {}),
            ...(m.timeSpentMs !== null ? { timeSpentMs: m.timeSpentMs } : {}), isRootCause: m.isRootCause,
          })),
          autopsies: rv.autopsies.map((a) => {
            const m = byId.get(a.gameMoveId);
            return { moveId: a.gameMoveId, ply: m?.ply ?? 0, san: m?.san ?? '', output: { factSheet: a.factSheet, rendered: a.rendered } };
          }),
          rootCauseChains: chains,
          ...(openingDebrief ? { openingDebrief } : {}),
        };
      },
      async saveReflection(gameId, moveId, text) {
        await assertNoLiveGame('Review notes');
        return saveAccountEdit((tx) => new MovesRepo(tx).setReflection(gameId, moveId, text));
      },
      async retryAnalysis(gameId) {
        let requeued = false;
        await pipeline.retryFailed({ gameId, requeueOnly: true, edit: (work) => editReviewAnalysis(async (source) => {
          const game = await new GamesRepo(source).getById(gameId);
          if (!game || game.status !== 'COMPLETED') throw new Error('Finish the game before analysing it.');
          const result = await work(source);
          requeued = game.analysisStatus === 'FAILED';
          return result;
        }) });
        if (requeued) void runPipeline(async () => { await pipeline.onGameCompleted(gameId); await saveProgress('ANALYSIS_RETRY'); });
      },
      async cancelAnalysis(gameId) { await pipeline.cancel(gameId, editReviewAnalysis); },
      async listGames(limit = 50) {
        // One narrow bridge read instead of moving PGNs and querying local games separately.
        const games = await db.all<HistoryRow & { localPlayerGame: number }>(
          `SELECT g.id,g.source,g.engine_profile AS engineProfile,g.player_color AS playerColor,
            g.opponent_name AS opponentName,g.result,g.status,g.started_at AS startedAt,
            g.completed_at AS completedAt,g.opening_name AS openingName,g.analysis_status AS analysisStatus,
            EXISTS(SELECT 1 FROM local_play p WHERE p.game_id=g.id) AS localPlayerGame
           FROM games g ORDER BY g.started_at DESC LIMIT ?`, [limit]);
        const stopped = await pipeline.cancelledGames(games.filter((g) => g.analysisStatus === 'FAILED').map((g) => g.id));
        return games.map((g) => ({ ...summaryOf(g, stopped.has(g.id)), ...(g.localPlayerGame === 1 ? { localPlayerGame: true } : {}) }));
      },
      analysePosition: (fen: string, ctx?: ReviewAnalysisContext) => analysePositionImpl(fen, ctx),
    },

    coach: {
      async autopsy(moveId) {
        await assertNoLiveGame('Coaching analysis');
        { const lock = await botLockReason(); if (lock) throw new LiveGameAnalysisBlockedError(lock); }
        const stored = await autopsiesRepo.getByMoveId(moveId);
        await assertNoLiveGame('Showing coaching analysis');
        if (stored) return { factSheet: stored.factSheet, rendered: stored.rendered };
        const m = await db.get<{ game_id: string; ply: number; starting_fen: string; fen_before: string; uci: string; side: 'WHITE' | 'BLACK'; status: string }>(
          'SELECT m.game_id, m.ply, g.starting_fen, m.fen_before, m.uci, m.side, g.status FROM game_moves m JOIN games g ON g.id = m.game_id WHERE m.id = ?', [moveId]);
        if (!m) throw new Error('Unknown move');
        if (m.status !== 'COMPLETED') throw new Error('Coaching for this move unlocks after the game ends');
        const earlier = await db.all<{ uci: string }>('SELECT uci FROM game_moves WHERE game_id = ? AND ply < ? ORDER BY ply', [m.game_id, m.ply]);
        const out = await coach.autopsy({ fenBefore: m.fen_before, playedUci: m.uci, moverColor: m.side,
          history: { startingFen: m.starting_fen, moves: earlier.map((move) => move.uci) } });
        await assertNoLiveGame('Showing coaching analysis');
        await coach.saveAutopsy(moveId, out);
        return out;
      },
      async sandbox(moveId): Promise<SandboxLine> {
        const out = await services.coach.autopsy(moveId);
        const mv = await movesRepo.listByGame((await db.get<{ game_id: string }>('SELECT game_id FROM game_moves WHERE id = ?', [moveId]))!.game_id);
        const rec = mv.find((x) => x.id === moveId)!;
        const pos = positionFromFen(rec.fenAfter);
        const uciLine: string[] = [];
        for (const san of out.factSheet.refutation_line_san) {
          const mvv = parseSan(pos, san);
          if (!mvv) break;
          uciLine.push(makeUci(mvv));
          pos.play(mvv);
        }
        return { startFen: rec.fenAfter, sanLine: out.factSheet.refutation_line_san.slice(0, uciLine.length), uciLine };
      },
      async reportExplanation(r) {
        const note = JSON.stringify({ note: r.note, moveId: r.moveId ?? null, templateIds: r.templateIds });
        await db.run("INSERT INTO template_events (id, event, note, template_id, content_item_id, created_at) VALUES (?, 'PLAYER_REPORT', ?, ?, ?, ?)",
          [ids.newId(), note, r.templateIds[0] ?? null, r.contentItemId ?? null, time.nowIso()]);
      },
      async pendingReports() {
        return Number((await db.get<{ c: number }>("SELECT COUNT(*) AS c FROM template_events WHERE event = 'PLAYER_REPORT' AND exported_at IS NULL"))?.c ?? 0);
      },
      async exportReports() {
        const r = await collectReports();
        await markReportsExported(r.rows, r.now);
        return { fileName: r.fileName, text: r.text, count: r.count };
      },
    },

    training: trainingSvc,

    lichess: {
      status: lichessStatus,
      isOnline: () => deps.connectivity.isOnline(),
      async liveGameLock() { const reason = await botLockReason(); return { locked: reason !== null, reason }; },
      /**
       * Clears a stuck bot-game lock (M-2 audit). Conservative by design: it lifts only when /api/account/playing says no game
       * is running, or, when that cannot be asked (offline, signed out), when the player explicitly confirms the game is over.
       * Never while Lichess says a game is running, and never while the app is still streaming a live bot game.
       */
      async clearLiveGameLock(opts) {
        if (hasOngoingLichessGame()) return { cleared: false, message: 'A bot game is still in progress in the app. Finish or resign it first.' };
        if (!persistedLock) return { cleared: true, message: 'No game lock is set.' };
        if (await deps.connectivity.isOnline().catch(() => false)) {
          const r = await fetchNowPlaying(queue, getToken);
          if (r.kind === 'playing') return { cleared: false, message: 'Lichess says you are still playing a game. Finish it first.' };
          if (r.kind === 'clear' && lockReleasableByLichess(persistedLock)) { await releasePersistedLock('LICHESS_CONFIRMED'); return { cleared: true, message: 'Lichess confirms no game is running. Analysis is unlocked.' }; }
          if (r.kind === 'clear' && !opts?.confirmedGameOver) return { cleared: false, message: 'The game was only just started, so Lichess may not list it yet. Try again in a minute.' };
        }
        if (!opts?.confirmedGameOver) return { cleared: false, message: 'Lichess could not be asked (offline or signed out). Confirm that your game is over to unlock analysis.' };
        await releasePersistedLock('PLAYER_CONFIRMED');
        return { cleared: true, message: 'Analysis is unlocked because you confirmed the game is over.' };
      },
      async signIn() {
        if (!(await deps.connectivity.isOnline())) throw new Error('Lichess features need internet');
        if (!deps.oauthRedirect) throw new NotImplementedError('lichess.signIn', 'no OAuth redirect handler on this platform');
        oauthConfig.botBridge = await readBotSetting(); // board:play + challenge:write only when bot sparring is on
        if (interactiveLichessSignIn) throw new Error('Lichess sign-in is already open.');
        interactiveLichessSignIn = true;
        try {
          const { url } = await oauth.beginSignIn();
          const callback = await deps.oauthRedirect.openAndWait(url);
          await oauth.completeSignIn(callback);
          await configureLinkedSync();
          return lichessStatus();
        } finally { interactiveLichessSignIn = false; }
      },
      async resumeSignIn(callbackUrl) {
        if (interactiveLichessSignIn || !await oauth.matchesPendingCallback(callbackUrl)) return null;
        await requirePlayer();
        if (!await oauth.resumeSignIn(callbackUrl)) return null;
        await configureLinkedSync();
        return lichessStatus();
      },
      async signOut() { await oauth.signOut(); await deps.resetBackgroundSync?.(); return lichessStatus(); },
      async syncGames() {
        const r = await gamesSync.sync();
        const cursor = await db.get<{ last_game_sync_ms: number }>('SELECT last_game_sync_ms FROM lichess_link WHERE id=1');
        if (cursor) await deps.setBackgroundSyncCursor?.(cursor.last_game_sync_ms);
        await db.run("INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, 'LICHESS_SYNC', ?, ?)",
          [ids.newId(), JSON.stringify({ imported: r.newGameIds.length, skipped: r.skipped, errors: r.errors.length }), time.nowIso()]);
        void runPipeline(() => pipeline.analysePending());
        return { imported: r.newGameIds.length };
      },
      async importPgn(text, opts = {}): Promise<PgnImportSummary> {
        // FR-LICH-05 / M-2: finished games only (importPgn refuses Result "*"); analysis runs after the import, never live.
        { const lock = await botLockReason(); if (lock) throw new LiveGameAnalysisBlockedError(lock); }
        const playerName = opts.playerName?.trim() || (await oauth.getLinkedAccount())?.username || (await profileRepo.get())?.displayName || undefined;
        const r = await importOtbPgn(db, text, { ...(playerName ? { playerName } : {}), ...(opts.playerColor ? { playerColor: opts.playerColor } : {}) }, { ids, time });
        if (r.gameIds.length) void runPipeline(() => pipeline.analysePending());
        return { imported: r.gameIds.length, duplicates: r.duplicates, errors: r.errors, gameIds: r.gameIds };
      },
      async importGameUrl(url, opts = {}) {
        await requirePlayer(); await assertNoLiveGame('Importing a saved game');
        if (!await deps.connectivity.isOnline()) throw new Error('Reconnect to import this game.');
        const pgn = await fetchGamePgn(queue, url);
        await assertNoLiveGame('Importing a saved game');
        return services.lichess.importPgn(pgn, opts);
      },
      bot: {
        availability: botAvailability,
        async challenge(input) {
          await assertUpdateAllowsNewGame();
          const av = await botAvailability();
          if (!av.available) throw new Error(av.reason ?? 'Bot sparring is not available');
          if (botGame?.ongoing) throw new Error('A bot game is already in progress.');
          { const lock = await botLockReason(); if (lock) throw new Error(lock); }
          if (await gamesRepo.getActive()) throw new Error('Finish or resign your current game first.');
          botEnabled = true;
          const color = input.color === 'WHITE' ? 'white' : input.color === 'BLACK' ? 'black' : 'random';
          const startedAtMs = time.nowMs();
          let lockKey: string | null = null;
          let challenged: Awaited<ReturnType<BotBridge['challengeBot']>>;
          try {
            challenged = await bridge!.challengeBot(input.botUsername, {
              initialSec: input.initialSec, incrementSec: input.incrementSec, color,
              // The lock row is written BEFORE the request leaves the phone (a crash after it still leaves a lock).
              beforeSend: async () => {
                assertConfirmedUpdateCleared();
                lockKey = await persistBotIntent({ botName: input.botUsername, botId: input.botUsername.toLowerCase(), initialSec: input.initialSec, incrementSec: input.incrementSec, startedAtMs });
              },
              beforeDispatch: assertConfirmedUpdateCleared,
            });
          } catch (e) {
            // A definite refusal (HTTP 4xx) means no game exists. Anything else (timeout, 5xx, dropped connection) may have
            // started a game: the lock then stays until Lichess or the player confirms.
            if (lockKey && e instanceof RequiredApplicationUpdateError) await markBotGameEnded({ lichessGameId: '', lockKey }, undefined, 'UPDATE_REQUIRED');
            else if (lockKey && e instanceof LichessHttpError && e.status >= 400 && e.status < 500) await markBotGameEnded({ lichessGameId: '', lockKey }, undefined, 'CHALLENGE_REFUSED');
            else if (lockKey) endChallengePending(lockKey);
            throw e;
          }
          const { challengeId, bot } = challenged;
          await attachBotGameId(lockKey!, challengeId);
          const local: Omit<BotLocal, 'session'> = {
            lichessGameId: challengeId, botName: bot.name ?? input.botUsername, botId: (bot.id ?? input.botUsername).toLowerCase(), moves: [],
            whiteMs: input.initialSec * 1000, blackMs: input.initialSec * 1000, status: 'created', ongoing: true,
            initialSec: input.initialSec, incrementSec: input.incrementSec, startedAtMs, persisted: 0, finalised: false, lockKey: lockKey!,
          };
          const session = await bridge!.startGame(challengeId, {
            onState: (st) => onBotState(st), onEnd: (st) => onBotEnd(st), onConnection: (c) => onBotConnection(c),
            onError: (e) => { if (botGame) { botGame.message = e.message; notifyBot(); } },
          });
          botGame = { ...local, session };
          if (session.lastState) onBotState(session.lastState);
          if (!session.ongoing) { botGame.ongoing = false; await finaliseBotGame(botGame); }
          return botView(botGame);
        },
        async current() { return botGame ? botView(botGame) : null; },
        async move(uci) {
          const b = botGame;
          if (!b || !b.ongoing) throw new Error('No bot game in progress');
          const view = botView(b);
          const turn = view.fen.split(' ')[1] === 'w' ? 'WHITE' : 'BLACK';
          if (view.playerColor !== turn) throw new Error('Wait for the bot to move');
          playUci(view.fen, uci); // legality (throws on an illegal move)
          const next = [...b.moves, uci];
          await bridge!.sendMove(b.session, uci, () => persistBotMoves(b, next));
          b.moves = next;
          notifyBot();
          return botView(b);
        },
        async resign() {
          const b = botGame;
          if (!b || !b.ongoing) throw new Error('No bot game in progress');
          await bridge!.resign(b.session);
          return botView(b);
        },
        subscribe(cb) { botListeners.add(cb); return () => { botListeners.delete(cb); }; },
      },
      studies: {
        async pushGame(gameId, studyId) {
          await requireLichessOnline();
          const g = await gamesRepo.getById(gameId);
          if (!g || g.status !== 'COMPLETED') throw new Error('Only a finished game can be sent to a study.');
          const pgn = await exportGamePgn(db, gameId);
          const chapterId = await studies.pushGamePgn(studyId, pgn, `${g.opponentName} ${g.startedAt.slice(0, 10)}`, g.playerColor === 'WHITE' ? 'white' : 'black');
          return { chapterId };
        },
        async status(arsenalId, studyId) {
          await requireLichessOnline();
          const st = await studies.getSyncStatus(arsenalId, studyId);
          return studyView(arsenalId, studyId, st.state);
        },
        async push(arsenalId, studyId, force) {
          await requireLichessOnline();
          try {
            const r = await studies.pushRepertoire(arsenalId, studyId, { force: !!force });
            return { ...studyView(arsenalId, studyId, r.state), message: r.pushed ? 'Arsenal pushed to the Lichess study.' : STUDY_MESSAGE.IN_SYNC };
          } catch (e) {
            if (e instanceof StudySyncConflictError) return studyView(arsenalId, studyId, e.state);
            throw e;
          }
        },
        async pull(arsenalId, studyId, takeRemote) {
          await requireLichessOnline();
          const st = await studies.pullStudy(arsenalId, studyId);
          if (st.state === 'IN_SYNC') return studyView(arsenalId, studyId, 'IN_SYNC');
          if (!st.canApply && !takeRemote) return studyView(arsenalId, studyId, st.state);
          const r = await training.repertoire.importPgn(arsenalId, st.remotePgn);
          const ver = (await db.get<{ version: number }>('SELECT version FROM repertoires WHERE id = ?', [arsenalId]))?.version ?? r.version;
          await studies.confirmPull(arsenalId, studyId, st.remoteHash, ver);
          return { ...studyView(arsenalId, studyId, 'IN_SYNC'),
            message: st.state === 'CONFLICT' ? 'Lichess lines merged into your arsenal. Push to send your own extra lines to the study.' : `Pulled from Lichess (${r.nodesAdded} new moves).` };
        },
      },
    },

    plans: plansSvc,
    analytics: analyticsSvc,

    backup: backupSvc,

    settings: {
      get: readSettings,
      async update(patch) {
        const cur = await readSettings();
        if (patch.dailyMinutes !== undefined && (!Number.isInteger(patch.dailyMinutes) || patch.dailyMinutes < 15 || patch.dailyMinutes > 120)) {
          throw new Error('Choose between 15 and 120 minutes.');
        }
        if (patch.blindSubmissionThreshold !== undefined && !isBlindSubmissionThreshold(patch.blindSubmissionThreshold)) {
          throw new Error('Choose a whole puzzle rating of zero or more.');
        }
        if (patch.woodpeckerCooldownHours !== undefined && !cal.isWoodpeckerCooldownHours(patch.woodpeckerCooldownHours)) {
          throw new Error('Choose a whole number from 48 to 72 hours.');
        }
        const next = { ...cur, ...patch };
        const ui = { theme: next.theme, fadingBoardDefault: next.fadingBoardDefault, backupReminderWeekly: next.backupReminderWeekly, keepAwake: next.keepAwake, botSparring: next.botSparring, boardTheme: next.boardTheme, pieceTheme: next.pieceTheme, soundEnabled: next.soundEnabled ?? true,hapticsEnabled: next.hapticsEnabled ?? true };
        await profileRepo.updateSettings({
          touch_move_strict: next.touchMoveDefault, daily_minutes: next.dailyMinutes ?? cal.DEFAULT_SETTINGS.daily_minutes,
          ...(patch.blindSubmissionThreshold !== undefined ? { blind_submission_threshold: patch.blindSubmissionThreshold } : {}),
          ...(patch.woodpeckerCooldownHours !== undefined ? { woodpecker_cooldown_hours: patch.woodpeckerCooldownHours } : {}),
          shock_injection_rate: Math.max(0, Math.min(50, next.shockPct)) / 100, ui,
        }, time.nowIso());
        // FR-DATA-02: switching the weekly backup reminder on / off re-plans the notification (the OS permission is asked
        // only when the player turns it ON).
        if (patch.backupReminderWeekly !== undefined && patch.backupReminderWeekly !== cur.backupReminderWeekly) await syncReminders(patch.backupReminderWeekly);
        if (patch.dailyMinutes !== undefined && patch.dailyMinutes !== cur.dailyMinutes) await training.plans.week();
        await saveProgress('SETTINGS_CHANGED');
        return readSettings();
      },
      async engineStatus() {
        return {
          primary: engine.impl, nativeOk: nativeConfigured && engine.currentImpl !== 'STOCKFISH_WASM' && engine.failovers === 0,
          wasmFallbackActive: engineFallback(), lc0Enabled: budgets?.lc0Enabled ?? false, lc0Mode: budgets?.lc0Enabled ? 'AUTO' : 'OFF',
          ...(budgets?.benchmarkNps !== undefined ? { benchmarkNps: budgets.benchmarkNps } : {}), ...(budgets ? { measuredAt: budgets.measuredAt } : {}),
        };
      },
      async licences() {
        return {
          app: { name: APP_NAME, licence: 'GPL-3.0-or-later' },
          sourceUrl: 'https://github.com/ahilsakthi/Chess-Instinct',
          thirdParty: [
            { name: 'Stockfish', licence: 'GPL-3.0' }, { name: 'stockfish.js (WASM)', licence: 'GPL-3.0' },
            { name: 'chessground', licence: 'GPL-3.0-or-later' }, { name: 'chessops', licence: 'GPL-3.0-or-later' },
            { name: 'sql.js', licence: 'MIT' }, { name: 'Capacitor', licence: 'MIT' }, { name: '@capacitor-community/sqlite', licence: 'MIT' },
            { name: 'React', licence: 'MIT' }, { name: 'zustand', licence: 'MIT' }, { name: 'ts-fsrs', licence: 'MIT' },
            { name: 'Lichess puzzle database', licence: 'CC0' },
          ],
        };
      },
    },
  };

  const files: RealServicesHandle['files'] = {
    exportBackup: () => saveBackupFile(),
    async exportSelfReport(format) {
      try {
        const r = await services.analytics.selfReport(format);
        return await handOff(typeof r.data === 'string' ? textBytes(r.data) : r.data, r.fileName, 'share', r.mime);
      } catch (e) { return { ok: false, via: 'share', fileName: '', error: e instanceof Error ? e.message : String(e) }; }
    },
    async exportGamePgn(gameId) {
      try {
        const g = await gamesRepo.getById(gameId);
        if (!g || g.status !== 'COMPLETED') return { ok: false, via: 'share', fileName: '', error: 'Only a finished game can be exported.' };
        const pgn = await exportGamePgn(db, gameId);
        return await handOff(textBytes(pgn), `game-${g.startedAt.slice(0, 10)}-${gameId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'game'}.pgn`, 'share', 'application/x-chess-pgn');
      } catch (e) { return { ok: false, via: 'share', fileName: '', error: e instanceof Error ? e.message : String(e) }; }
    },
    async exportProblemReport() {
      const unavailable = (error: string): FileExportOutcome => ({ ok: false, via: 'share', fileName: '', error });
      try {
        const version = accountChangeVersion;
        const owner = await accounts?.current();
        if (!owner) return unavailable('Sign in to share a report.');
        const rows = await db.all<Parameters<typeof problemReport>[0][number]>(
          'SELECT time,build,screen,action FROM cloud_errors WHERE player_id=? ORDER BY time DESC,id DESC LIMIT 50', [owner.playerId]);
        if ((await accounts?.current())?.playerId !== owner.playerId || version !== accountChangeVersion)
          return unavailable('Account changed. Open Settings again.');
        if (!rows.length) return unavailable('No problems recorded.');
        return await handOff(textBytes(problemReport(rows)), 'chess-boy-problems.txt', 'share', 'text/plain');
      } catch { return unavailable('Could not open the report. Try again.'); }
    },
    async exportExplanationReports() {
      const r = await collectReports();
      if (r.count === 0) return { ok: false, via: 'share', fileName: r.fileName, count: 0, error: 'There are no new explanation reports to share.' };
      const out = await handOff(textBytes(r.text), r.fileName, 'share', 'text/markdown');
      if (out.ok) await markReportsExported(r.rows, r.now); // only a confirmed hand-off consumes the reports
      return { ...out, count: r.count };
    },
  };

  // ---- in-app update (D-26): let committed games finish and require compatible updates before starting another ----
  let updateOffer: Extract<UpdateCheckResult, { available: true }> | null = null;
  // A failed Preferences write must not let a known requirement disappear on reopen.
  const savedRequiredVersions = await loadingRequiredVersions;
  let requiredUpdateVersion = Math.max(0, ...savedRequiredVersions.map((result) => {
    const saved = result.status === 'fulfilled' ? result.value : null;
    return saved && /^\d{1,10}$/.test(saved) ? Number(saved) : 0;
  }));
  const persistRequiredUpdateVersion = async (version: number): Promise<void> => {
    await Promise.allSettled(updatePolicyStores.map(async (store) => {
      if (version > 0) await store.set(requiredUpdateKey, String(version));
      else await store.remove(requiredUpdateKey);
    }));
  };
  type UpdateAttempt = {
    stage: 'preparing' | 'backup' | 'download' | 'installing' | 'confirmation';
    finish: (phase: AppUpdatePhase) => void;
  };
  let updateAttempt: UpdateAttempt | null = null;
  let unsubscribeUpdate: (() => void) | null = null;
  let cancellingUpdateDownload: Promise<void> | null = null;
  let pendingUpdateCheck: Promise<UpdateCheckResult> | null = null;
  const updateListeners = new Set<(status: AppUpdateStatus) => void>();
  let lastUpdateCheckMs = -Infinity;
  const refreshUpdate = (u: AppUpdater): Promise<UpdateCheckResult> => {
    if (pendingUpdateCheck) return pendingUpdateCheck;
    pendingUpdateCheck = (async (): Promise<UpdateCheckResult> => {
      try {
        const installed = await u.installedVersion();
        const installedKnownOffer = requiredUpdateVersion > 0 && installed.versionCode >= requiredUpdateVersion;
        if (installedKnownOffer) {
          updateOffer = null;
          requiredUpdateVersion = 0;
          await persistRequiredUpdateVersion(0);
        }
        const result = await checkForUpdate(deps.http, installed, undefined, requiredUpdateVersion);
        // A stable rollback supersedes the saved floor. Transport and malformed responses never do.
        if (requiredUpdateVersion && (result.status === 'up-to-date' || result.status === 'needs-newer-android')) {
          updateOffer = null;
          requiredUpdateVersion = 0;
          await persistRequiredUpdateVersion(0);
        }
        if (result.status === 'available') {
          updateOffer = result;
          if (requiredUpdateVersion !== result.versionCode) {
            requiredUpdateVersion = result.versionCode;
            await persistRequiredUpdateVersion(requiredUpdateVersion);
          }
        }
        return updateOffer ?? (installedKnownOffer && result.status === 'unknown' ? { status: 'up-to-date', available: false } : result);
      } catch {
        return updateOffer ?? { status: 'unknown', available: false, reason: 'http-error' };
      }
    })().finally(() => { lastUpdateCheckMs = time.nowMs(); pendingUpdateCheck = null; });
    return pendingUpdateCheck;
  };
  const assertUpdateAllowsNewGame = async (): Promise<void> => {
    const updater = deps.updater;
    if (!updater?.available()) return;
    // A fresh check at launch or resume covers quick taps without another network round trip.
    if (!updateOffer && (pendingUpdateCheck || time.nowMs() - lastUpdateCheckMs >= 60_000)) await refreshUpdate(updater);
    assertConfirmedUpdateCleared();
  };
  const assertConfirmedUpdateCleared = (): void => {
    if (requiredUpdateVersion > 0) {
      const status = statusForOffer(updateOffer, 'BLOCK');
      for (const listener of updateListeners) listener(status);
      throw new RequiredApplicationUpdateError();
    }
  };
  const statusForOffer = (offer: typeof updateOffer, gate: AppUpdateStatus['gate']): AppUpdateStatus => ({
    gate, requiresBackup: true, ...(offer ? { versionName: offer.versionName, notes: offer.notes } : {}),
    ...(offer?.size ? { sizeMb: Math.max(1, Math.round(offer.size / 1_048_576)) } : {}),
  });
  const gameBlocksInstallation = async () => !!(await gamesRepo.getActive()) || !!pendingGameStarts
    || !!botGame?.ongoing || !!persistedLock || hasOngoingLichessGame();
  const appUpdate: AppUpdateService | undefined = deps.updater && deps.updater.available() ? ((u: AppUpdater): AppUpdateService => ({
    subscribe(listener) { updateListeners.add(listener); return () => { updateListeners.delete(listener); }; },
    async check() {
      try {
        const r = await refreshUpdate(u);
        // The release needs a newer Android than this phone has: no gate, just one plain line the person can dismiss.
        if (!requiredUpdateVersion) {
          if (r.status === 'needs-newer-android') return { gate: 'NONE', policyResolved: true, androidNotice: { requiredSdk: r.requiredSdk, deviceSdk: r.deviceSdk } };
          return { gate: 'NONE', policyResolved: r.status === 'up-to-date' };
        }
        const online = await deps.connectivity.isOnline().catch(() => false);
        // Game state is read AFTER the network calls so a game started meanwhile is seen.
        const gameActive = !!(await gamesRepo.getActive()) || !!botGame?.ongoing;
        const botLockActive = (await botLockReason().catch(() => 'unknown')) !== null;
        const gate = shouldBlockForUpdate({ available: true, online, gameActive, botLockActive, androidTooOld: false });
        return statusForOffer(updateOffer, gate);
      } catch { return requiredUpdateVersion > 0 ? statusForOffer(updateOffer, 'BLOCK') : { gate: 'NONE' }; }
    },
    async needsInstallPermission() { return !(await u.canInstall()); },
    async openInstallPermission() { await u.openInstallSettings(); },
    async start(onPhase) {
      if (disposed || (updateAttempt && updateAttempt.stage !== 'confirmation')) return;
      unsubscribeUpdate?.(); unsubscribeUpdate = null;
      const current = () => !disposed && updateAttempt === attempt;
      const attempt: UpdateAttempt = { stage: 'preparing', finish(phase) {
        if (!current()) return;
        updateAttempt = null;
        unsubscribeUpdate?.(); unsubscribeUpdate = null;
        onPhase(phase);
      } };
      updateAttempt = attempt;
      const fail = (message: string) => attempt.finish({ phase: 'FAILED', message });
      try {
        await cancellingUpdateDownload;
        if (!current()) return;
        if (!updateOffer) await refreshUpdate(u);
        if (!current()) return;
        const offer = updateOffer;
        if (!offer) return fail('The update could not be loaded. Check your internet and try again.');
        const verifyOffer = () => {
          if (!current()) return false;
          const matches = updateOffer?.versionCode === offer.versionCode && updateOffer.apkUrl === offer.apkUrl && updateOffer.sha256 === offer.sha256;
          if (!matches) fail('The available update changed. Check for the update and try again.');
          return matches;
        };
        const allowed = await u.canInstall();
        if (!verifyOffer()) return;
        if (!allowed) return fail('Allow updates in Android settings, then try again.');
        if (await gameBlocksInstallation()) return fail('Finish the game in progress before installing the update.');
        if (!verifyOffer()) return;
        attempt.stage = 'backup';
        onPhase({ phase: 'BACKING_UP' });
        if (!current()) return;
        let backupError = 'Could not prepare your backup. Check free space on your phone and try again.';
        const saved = await saveBackupFile(true, {
          onTransfer: fraction => {
            if (current() && attempt.stage === 'backup') onPhase({ phase: 'BACKING_UP', fraction });
          },
          onPicker: () => {
            backupError = 'Could not confirm the backup. Choose a writable folder and tap Save.';
            if (current() && attempt.stage === 'backup') onPhase({ phase: 'CHOOSING_BACKUP' });
          },
          onSaving: () => {
            backupError = 'Could not confirm the backup. Check free space or choose another folder.';
            if (current() && attempt.stage === 'backup') onPhase({ phase: 'SAVING_BACKUP' });
          },
        });
        if (!verifyOffer()) return;
        if (saved.cancelled) return attempt.finish({ phase: 'BACKUP_CANCELLED' });
        if (saved.ok !== true) return fail(!deps.exportFile ? 'Android file saving is unavailable. Restore file access and try again.'
          : backupError);
        onPhase({ phase: 'BACKUP_SAVED' });
        if (!current()) return;
        attempt.stage = 'download';
        onPhase({ phase: 'DOWNLOADING', fraction: null });
        if (!current()) return;
        await u.download({ apkUrl: offer.apkUrl, sha256: offer.sha256, size: offer.size }, (p) => {
          if (current() && attempt.stage === 'download') onPhase({ phase: 'DOWNLOADING', fraction: p.total > 0 ? Math.min(1, p.received / p.total) : null });
        });
        if (!current()) return;
        // Android has already checked the APK hash. Revalidate the offer and game state.
        onPhase({ phase: 'VERIFYING' });
        if (!verifyOffer()) return;
        if (await gameBlocksInstallation()) return fail('Finish the game in progress before installing the update.');
        if (!verifyOffer()) return;
        attempt.stage = 'installing';
        onPhase({ phase: 'PREPARING_INSTALL' });
        if (!current()) return;
        const off = await u.install((r) => {
          if (!current() || r.status === 'pending_user_action') return;
          if (r.status === 'success') attempt.finish({ phase: 'DONE' });
          else if (r.status === 'aborted') attempt.finish({ phase: 'CANCELLED' });
          else fail('Android could not install this update. Please try again in a moment.');
        });
        if (!current()) { off(); return; }
        unsubscribeUpdate = off;
        attempt.stage = 'confirmation';
        onPhase({ phase: 'CONFIRM' });
      } catch (e) {
        const code = (e as { code?: string } | null)?.code;
        if (code === 'CANCELLED') attempt.finish({ phase: 'CANCELLED' });
        else if (code === 'HASH_MISMATCH') fail('The download was damaged, so it was not installed. Please try again.');
        else if (code === 'NETWORK_ERROR') fail('The download stopped. Check your internet and try again.');
        else fail('The update could not be installed. Please try again.');
      }
    },
    async cancel() {
      const attempt = updateAttempt;
      if (!attempt || attempt.stage === 'installing' || attempt.stage === 'confirmation') return;
      if (attempt.stage === 'download') {
        const stop = u.cancelDownload().catch(() => undefined).finally(() => {
          if (cancellingUpdateDownload === stop) cancellingUpdateDownload = null;
        });
        cancellingUpdateDownload = stop;
        attempt.finish({ phase: 'CANCELLED' });
        await stop;
      } else {
        attempt.finish({ phase: 'BACKUP_CANCELLED' });
      }
    },
  }))(deps.updater) : undefined;
  if (appUpdate) Object.assign(services, { appUpdate });

  const puzzlePackApi = { progress: () => packProgress, subscribe(cb: (p: PuzzlePackProgress) => void) { packListeners.add(cb); return () => { packListeners.delete(cb); }; } };
  Object.assign(services, { files, puzzlePack: puzzlePackApi, syncReminders });
  if (accounts && googleCloud) {
    beforeAccountChange = async () => {
      const lock = await botLockReason();
      if (lock) throw new Error('Finish your Lichess game before changing accounts.');
      accountChangeVersion++;
      clearStartupLesson();
      await pauseComputerWatch();
      await oauth.signOut(); await deps.closeStreams?.(); await deps.resetBackgroundSync?.();
      botGame = null; persistedLock = null; remoteClearAtMs = -Infinity;
    };
    const afterHomePaint = (version: number, generation: number) => {
      const current = () => !disposed && version === accountChangeVersion && generation === bootGeneration;
      if (!deferBootTasks || !current()) return;
      deferBootTasks = false;
      if (generation === 0) startImports();
      startMaintenance();
      void track(pruneExpiredExplorerCache(db, time.nowIso()));
      void track(syncReminders(false));
      void startPuzzlePackImport();
      if (deps.seedDefaultSets !== false) void track(accounts.withAccount(async ({ account }) => {
        if (account && current()) await attachBriefings(db);
      }));
    };
    services.account = {
      async status() {
        const [online, player] = await Promise.all([deps.connectivity.isOnline().catch(() => false), accounts.current()]);
        return { player, cloud: googleCloud.status(), online };
      },
      async signIn(options = {}) {
        if (!(await deps.connectivity.isOnline())) throw new Error('Connect to the internet to sign in.');
        const signInGeneration = ++bootGeneration;
        await waitForBackground();
        // Prepare an empty schema while the picker is open, without reading user data.
        void deps.warmRestoreEngine?.().catch(() => performance.mark('chess:restore-warmup-failed'));
        await accounts.signIn(options);
        performance.mark('restore:bound');
        // Restore before starter sets are seeded, so an empty new phone never looks like a competing history.
        await syncCloud('MANUAL', true);
        performance.mark('restore:synced');
        prepareStartupLesson();
        await errors.flush();
        await seedEverything(db, deferBootTasks);
        performance.mark('restore:seeded');
        await seedTargets();
        await refreshOrchestrator();
        await saveProgress('ACCOUNT_READY');
        if (deps.firstPaint) {
          const generation = lessonGeneration;
          const version = accountChangeVersion;
          const clear = () => {
            if (generation === lessonGeneration) clearStartupLesson();
            afterHomePaint(version, signInGeneration);
          };
          void deps.firstPaint().then(clear, clear);
        }
        performance.mark('restore:ready');
      },
      async signOut() {
        ++bootGeneration;
        await waitForBackground();
        if (await accounts.current()) { await googleCloud.enqueueSave('SIGN_OUT'); await syncCloud('MANUAL'); }
        await accounts.signOut();
        clearCloudRetry();
      },
      async sync() { await requirePlayer(); await syncCloud('MANUAL'); await seedEverything(db); await refreshOrchestrator(); },
      async resolveConflict(choice) {
        clearStartupLesson();
        await requirePlayer();
        try { await googleCloud.resolveConflict(choice === 'LOCAL' ? 'PHONE' : 'CLOUD'); } finally { scheduleCloudRetry(); }
        await seedEverything(db); await refreshOrchestrator();
      },
      subscribe(listener) { const a = accounts.subscribe(listener), c = googleCloud.subscribe(() => listener()); return () => { a(); c(); }; },
    };
    if (bootAllowed) {
      if (!deps.firstPaint) queueCloud();
      else {
        awaitingInitialPaint = true;
        prepareStartupLesson();
        const bootLesson = lessonGeneration;
        const bootVersion = accountChangeVersion;
        // A manual sync, ordinary save or disposal supersedes this initial request.
        const afterPaint = () => {
          if (lessonGeneration === bootLesson) clearStartupLesson();
          afterHomePaint(bootVersion, 0);
          if (awaitingInitialPaint) queueCloud();
          awaitingInitialPaint = false;
        };
        void deps.firstPaint().then(afterPaint, afterPaint);
      }
    }
  }
  return {
    services: services as AppServices & NativeServiceExtras,
    core: { games, coach, training, pipeline, backup, lichessQueue: queue, gamesSync },
    files,
    puzzlePack: puzzlePackApi,
    syncReminders,
    extras: {
      analytics: analyticsSvc,
      novelty: { start: (root) => novelty.start(root), status: () => novelty.status(), cancel: () => novelty.cancel() },
      gameService: { analysePosition: (fen, ctx) => analysePositionImpl(fen, ctx) },
      backup: { deleteAllData: (opts) => backupSvc.deleteAllData(opts) },
    },
    idle: waitForBackground,
    dispose() {
      clearStartupLesson();
      disposed = true; clearCloudRetry(); clearAutoSave();
      unsubscribeUpdate?.(); unsubscribeUpdate = null;
      updateListeners.clear();
      setLive(null); stopLifecycle?.();
      bridge?.dispose(); bg.dispose();
      void Promise.resolve(deps.closeStreams?.()).catch(() => undefined);
    },
  };
}
