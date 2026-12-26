// UI-facing service contract (mirrors BRD §5.1). The integrator wires real services
// (gameService, coachService, trainingServices, lichess, backup …) behind this interface.
// Only shared types are used here so this file never depends on other workstreams' code.
import type {
  AutopsyOutput, ClaimableDraw, AutomaticEnd,
} from '../shared/ports';
import type {
  BoardArrow, ClockPressurePosition, ClockState, Color, DeviceBudgets, EngineImpl, EngineProfile, GameMode, GameSource, MistakeTier, Phase, PvLine,
  TimeControl, TimeFlag, GooglePlayer, GoogleCloudStatus, WoodpeckerCycleSummary,
} from '../shared/types';

// ---------------------------------------------------------------- games
export type GameStatus = 'ACTIVE' | 'COMPLETED' | 'ABORTED_SYSTEM';
export type GameResult = '1-0' | '0-1' | '1/2-1/2' | '*';
export type InterruptionReason = 'BACKGROUNDED' | 'APP_KILLED' | 'CRASH' | 'SCREEN_OFF';

export interface CreateGameOptions {
  /** Explicit opt-in to casual local bot help; absent for every tournament/human game. */
  casualBotId?: string;
  localPlayerGame?: boolean;
  mode: GameMode;
  engineProfile: EngineProfile;
  engineStrengthCap?: number;
  playerColor: Color;
  timeControl: TimeControl;
  startingFen?: string;
  /** Identifies the authored lesson when launched from the endgame curriculum. */
  endgameLessonId?: string;
  touchMoveStrict?: boolean;
  /** LINE_TEST only: the repertoire line (leaf node id) the engine follows while the game stays in book (FR-OPEN-06). */
  lineTestId?: string;
}

export interface MoveView { ply: number; san: string; uci: string; side: Color; }

/** Everything the live board needs. Never contains eval / lines / hints (Invariant 2, FR-RULE-04). */
export interface LiveGameView {
  localPlayerGame?: boolean;
  canAbortBeforeFirstMove?: boolean;
  casual?: { takeBacksRemaining: number; freeHintAvailable: boolean };
  id: string;
  mode: GameMode;
  engineProfile: EngineProfile;
  engineImpl: EngineImpl;
  engineStrengthCap?: number;
  playerColor: Color;
  startingFen: string;
  fen: string;
  moves: MoveView[];
  clock: ClockState;
  timeControl: TimeControl;
  status: GameStatus;
  result: GameResult;
  terminationReason?: string;
  /** Draw claims that are legal right now (FR-END-05). The claim button shows only when non-empty. */
  claimable: ClaimableDraw[];
  automaticEnd: AutomaticEnd | null;
  touchMoveStrict: boolean;
  /** True when the native engine crashed and the WASM fallback took over (§6.1.5). */
  engineFallback: boolean;
  opponentName: string;
  /** COACHING: the clock is frozen while the autopsy overlay is shown; `resume()` restarts it. */
  coachingHold?: boolean;
}

/** COACHING mode pause payload (§6.1.2). */
export interface CoachingPause {
  moveId: string;
  fenBefore: string;
  /** Position right after the flagged player move (the committed, blundered FEN). */
  fenAfter: string;
  autopsy: AutopsyOutput;
}

export interface CommitMoveInput { gameId: string; uci: string; clientMoveId: string; clientTimeSpentMs: number; }
export interface CommitMoveResult { game: LiveGameView; coaching?: CoachingPause; }

export interface GameSummary {
  localPlayerGame?: boolean;
  /** null for imported games (Lichess / OTB), which have no in-app mode; see `source`. */
  id: string; mode: GameMode | null; source?: GameSource; engineProfile: EngineProfile; playerColor: Color; opponentName: string;
  result: GameResult; status: GameStatus; startedAt: string; completedAt?: string;
  openingName?: string; analysisStatus: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'CANCELLED';
}

export interface ReviewMove extends MoveView {
  id: string;
  fenBefore: string;
  fenAfter: string;
  tier?: MistakeTier;
  winProbDrop?: number;
  isNearEqual?: boolean;
  bestMoveSan?: string;
  reason?: string;
  reflection?: string;
  /** Stored centipawns from this move's mover; flip BLACK moves for a White-perspective graph. */
  evalBeforeCp?: number | null;
  evalAfterCp?: number | null;
  timeFlag?: TimeFlag;
  phase?: Phase;
  clockRemainingMs?: number;
  timeSpentMs?: number;
  isRootCause?: boolean;
  /** Engine lines for the position before this move (review only — game is COMPLETED). */
  engineLines?: PvLine[];
}

export interface AutopsyCardData { moveId: string; ply: number; san: string; output: AutopsyOutput; }

export interface RootCauseLink { moveId: string; ply: number; san: string; note: string; isRoot: boolean; }

export interface ReviewView {
  game: GameSummary;
  terminationReason?: string;
  analysisProgress?: { done: number; total: number };
  mistakesReady?: boolean;
  startingFen: string;
  moves: ReviewMove[];
  autopsies: AutopsyCardData[];
  rootCauseChains: { terminalMoveId: string; chain: RootCauseLink[] }[];
  openingDebrief?: OpeningDebrief;
}

export interface GameService {
  retryAnalysis?(gameId: string): Promise<void>;
  cancelAnalysis?(gameId: string): Promise<void>;
  commitLocalMove?(input: CommitMoveInput): Promise<CommitMoveResult>;
  finishLocalGame?(gameId: string, outcome: { kind: 'DRAW' } | { kind: 'RESIGN'; side: Color }): Promise<LiveGameView>;
  abortBeforeFirstMove?(gameId: string): Promise<LiveGameView>;
  takeBack?(gameId: string): Promise<LiveGameView>;
  hint?(gameId: string): Promise<{ san: string; from: string; to: string; free: boolean }>;
  createGame(opts: CreateGameOptions): Promise<LiveGameView>;
  getActiveGame(): Promise<LiveGameView | null>;
  commitMove(input: CommitMoveInput): Promise<CommitMoveResult>;
  claimDraw(gameId: string, rule: ClaimableDraw): Promise<LiveGameView>;
  offerDraw?(gameId: string): Promise<{ accepted: boolean; game: LiveGameView }>;
  resign(gameId: string): Promise<LiveGameView>;
  /** D-17: freeze clocks + log interruption. */
  pause(gameId: string, reason: InterruptionReason): Promise<LiveGameView>;
  /** D-17: restart the side-to-move clock (also ends a COACHING autopsy hold). */
  resume(gameId: string): Promise<LiveGameView>;
  /** Rejects unless the game is COMPLETED (FR-RULE-05). */
  getReview(gameId: string): Promise<ReviewView>;
  saveReflection?(gameId: string, moveId: string, text: string): Promise<string | null>;
  listGames(limit?: number): Promise<GameSummary[]>;
  /**
   * Engine lines for a position of a REVIEWED game only (M-2 / Invariant 5: there is no free-FEN analysis box).
   * Without `ctx` the position must be an exact position of a completed game; with `ctx` it may also be a legal side
   * variation from one of that game's positions.
   */
  analysePosition(fen: string, ctx?: ReviewAnalysisContext): Promise<PvLine[]>;
  /**
   * Opening-to-Middlegame Bridge (FR-OPEN-10, M-9): ends a BRIDGE game at the 15-move cap with NO result ('*').
   * The cap is a normal end of the exercise, not a takeback: no move is reversed. Rejects before the cap is reached.
   */
  endBridgeAtCap(gameId: string): Promise<LiveGameView>;
  /** Ends the game on time when the running clock has reached zero (the screen asks when the clock hits 0); otherwise changes nothing. */
  checkClock?(gameId: string): Promise<LiveGameView>;
}

/** Makes a review position "derived from the reviewed game" (M-2). `fromPly` 0 = the start position. */
export interface ReviewAnalysisContext { gameId: string; fromPly: number; variation?: string[] }

export type PositionThreatRequest =
  | { kind: 'REVIEW'; fen: string; context: ReviewAnalysisContext }
  | { kind: 'STUDY'; studyId: string; nodeId: string };

// ---------------------------------------------------------------- coach
export interface SandboxLine { startFen: string; sanLine: string[]; uciLine: string[]; }
export interface ExplanationReport { moveId?: string; templateIds: string[]; note: string; contentItemId?: string; }

export interface CoachService {
  autopsy(moveId: string): Promise<AutopsyOutput>;
  /** Read-only refutation stepper (FR-COACH-07). */
  sandbox(moveId: string): Promise<SandboxLine>;
  /** Writes a PLAYER_REPORT template_event (FR-MID-08, §3.10). */
  reportExplanation(report: ExplanationReport): Promise<void>;
  /** Number of reports not yet exported. */
  pendingReports(): Promise<number>;
  /** Produces a shareable text file of reports and marks them exported. */
  exportReports(): Promise<{ fileName: string; text: string; count: number }>;
}

// ---------------------------------------------------------------- training
export type ArsenalType = 'CLASSICAL_PRIMARY' | 'SHARP_MUST_WIN' | 'BULLETPROOF_SOLID' | 'SURPRISE_SIDELINE';
export type Coverage = 'WHITE_ALL' | 'BLACK_VS_E4' | 'BLACK_VS_D4_C4_NF3';

export interface ArsenalSummary {
  id: string; name: string; color: Color; coverage: Coverage; arsenalType: ArsenalType;
  lineCount: number; retentionPct: number | null; dueCount: number; version: number;
}

export interface SrsCard {
  nodeId: string; arsenalId: string; fen: string; playerColor: Color; moveNumber: number;
  briefing?: string; isShock?: boolean; firstTime?: boolean;
  /** First-exposure demonstration only; subsequent recall answers are scored normally. */
  expectedUci?: string;
  expectedSan?: string;
  /** Trap / anti-theory warnings for this position (FR-OPEN-07); shown before the answer is given. */
  traps?: string[];
}
export interface SrsSession { cards: SrsCard[]; shockPct: number; }
export interface SrsReviewResult { correct: boolean; expectedSan: string; explanation?: string; requeued: boolean; offerBridgeFen?: string; shockDrillId?: string }

export interface OpeningDebrief {
  gameId: string; exitPly: number | null; deviatedBy: 'PLAYER' | 'OPPONENT' | 'NONE';
  playedSan?: string; bookSan?: string; idea?: string;
  /** Set for blitz Line-Test games: the result is measured against the chosen line. */
  lineTest?: { lineId: string; completedLine: boolean };
}

/** evalCp / scorePct are from `playerColor`'s point of view (the side making the novelty). */
export interface NoveltyLine { sanLine: string[]; evalCp: number; scorePct: number; games: number; playerColor?: Color; }
export type NoveltyJobState = 'IDLE' | 'RUNNING' | 'DONE' | 'CANCELLED' | 'FAILED';
export interface NoveltyJobStatus {
  state: NoveltyJobState; root: string | null; lookups: number; found: number; lines: NoveltyLine[]; complete: boolean; message: string | null;
}
/** A warning attached to a repertoire position: what the opponent threatens / which natural-looking move is a trap. */
export interface TrapAlert { nodeId: string; arsenalId: string; arsenalName: string; moveNumber: number; san: string; fen: string; playerColor: Color; alerts: string[]; source: 'REPERTOIRE_NOTE' | 'BRIEFING'; }
export interface ModelGameLink { exerciseId: string; title: string; gameTitle: string | null; moveNumber: number | null; ecoCode: string | null; }
export interface Dossier { id: string; opponentName: string; summary: string[]; drillCount: number; minutes: number; }
export interface ScoutingDrill {
  kind: 'WEAK_LINE' | 'EXPECTED_LINE' | 'CLOCK_PLAN';
  playerColor: Color | null;
  fen: string | null;
  sanLine: string[];
  uciLine: string[];
  minutes: number;
  note: string;
}

export type MiddlegameKind = 'PILLAR' | 'BLIND' | 'SOLITAIRE' | 'ONLY_MOVE' | 'STRUCTURE' | 'CHAOS' | 'ASSESSMENT';
export interface MiddlegameExercise {
  id: string; kind: MiddlegameKind;
  title: string; fen: string; prompt: string; playerColor: Color; pillar?: string; plies?: number;
  difficulty?: number; structure?: string | null; eco?: string | null;
  /** Blind exercises: moves to play in your head from `fen` before answering (from `solveFen`). */
  announcedSan?: string[];
  /** Position the answer is played from (= fen unless moves are announced). */
  solveFen?: string;
  /** Number of your moves needed before grading (blind trees: the whole line). */
  requiredMoves?: number;
  onlyMove?: boolean;
  prophylaxisPrompt?: string | null;
  model?: import('../domain/modelReplay').ModelCheckpoint;
}
export interface ExerciseResult {
  correct: boolean; expectedSan: string; explanation: string;
  solutionSan?: string[]; alignment?: number; acceptedBy?: 'SOLUTION' | 'ENGINE_NEAR_EQUAL' | null;
  modelAssessment?: import('../domain/modelReplay').ModelAssessment;
}
export interface MiddlegameAnswer { uciLine: string[]; plan?: string; planChoiceId?: string; receiptId?: string; blind?: boolean; fading?: boolean; timeMs?: number; assessment?: boolean; }
export interface WeeklyMiddlegameAssessment {
  attempts: number; passRate: number | null; weakestPillar: string | null; needsWork: boolean; blindAccuracy: number | null;
  byPillar: { pillar: string; attempts: number; passRate: number }[];
}
export interface StructurePlaybook { id: string; title: string; structure: string; summary: string; plansWhite: string[]; plansBlack: string[]; ecoCodes: string[]; }

/** `moves` = how many of your moves the solution needs (opponent replies are played automatically). */
export interface Puzzle { id: string; fen: string; rating: number; themes: string[]; playerColor: Color; blind?: boolean; moves?: number; attemptId?: string; warmupElapsedMs?: number; }
export type TacticsPuzzleMode = 'LADDER' | 'WARMUP' | 'FAILED' | 'ROUND';
/** The specific serve event for a pack puzzle and its originating exercise. */
export interface TacticsPuzzleAttempt { attemptId: string; mode: TacticsPuzzleMode; }
export interface PuzzleResult { correct: boolean; solutionSan: string[]; newRating?: number; }
/** Auto-played opponent reply in a multi-move drill; done = grade the line now. */
export interface DrillReply { replyUci: string | null; done: boolean; }

export interface WoodpeckerState {
  setId: string | null; size: number; cycle: number; cycleDays: number; solved: number;
  cooldownUntil: string | null; locked: boolean; overrideAllowed: boolean;
    deadline?: string; daysLeft?: number; expectedByToday?: number; targetToday?: number; behindBy?: number;
  /** DRAFT = set made, round 1 not started; ACTIVE = a round is being solved; COOLDOWN = round finished, next one waits. */
  status?: 'DRAFT' | 'ACTIVE' | 'COOLDOWN';
  /** Puzzles already attempted (right or wrong) in the current round. */
  attempted?: number;
}

export interface JournalItem {
  id: string; fen: string; playerColor: Color; theme: string; phase: Phase; tier: MistakeTier;
  streak: number; dueAt: string; sourceGameId?: string; reflection?: string; moves?: number; playedSan?: string;
}

export interface EndgamePosition {
  id: string; title: string; fen: string; playerColor: Color; goal: 'WIN' | 'DRAW';
  /** TABLEBASE only with a real Syzygy result; everything else is engine/literature-verified (FR-END-01). */
  verification: 'TABLEBASE' | 'ENGINE' | 'LITERATURE'; pieces: number;
  explanation?: string; level?: string; theme?: string;
  mastery?: import('../domain/endgames').EndgameMastery;
  /** Decomposition drills (FR-END-03). */
  step?: { sourceId: string; index: number; total: number; label: string; stripped: string[] };
}
export interface TablebaseProbe { wdl: number; dtz: number | null; category: string; bestSan: string[]; }
export interface TortureEntry extends EndgamePosition { available: boolean; reason?: string | null; }
export interface TortureFeedbackView { available: boolean; message: string; source: 'LIVE' | 'PRE_VERIFIED' | null; resultKept?: boolean; dtz?: number | null; fiftyMoveWarning?: boolean; }
export interface EndgameSparringView {
  games: number; conversionRate: number | null; avgConversionMoves: number | null; fortressRate: number | null; fiftyMoveIncidents: number; fiftyMoveClaims: number;
}

/**
 * Lighter start (D-29): the rating is provisional from day one. `rating` is the working rating (the refined one, else the
 * player's own Lichess Rapid figure); it stays `provisional` until `assessmentGamesRequired` real Sparring games exist.
 * The Level check (speed test + puzzles) is optional.
 */
export interface CalibrationStatus {
  benchmarkDone: boolean;
  budgets?: DeviceBudgets;
  /** Finished standard Sparring games that count as assessment games (at least 10 moves, or ended by checkmate / the clock). */
  assessmentGamesPlayed: number;
  assessmentGamesRequired: number;
  /** True until assessmentGamesRequired real Sparring games exist. */
  provisional: boolean;
  puzzleTestDone: boolean;
  /** The optional Level check was completed. */
  levelCheckDone: boolean;
  /** The player chose to skip the optional Level check (the Today screen stops offering it). */
  levelCheckSkipped: boolean;
  /** Working rating: refined rating, else the seed. */
  rating: number;
  /** The stored refined rating (null before the first refinement); prefer `rating` for display. */
  calibratedRating: number | null;
  puzzleRating: number | null;
  baselineStartedAt: string | null;
  seedRating: number;
}

export interface TrainingServices {
  calibration: {
    status(): Promise<CalibrationStatus>;
    runBenchmark(): Promise<DeviceBudgets>;
    start(type: 'INITIAL' | 'MONTHLY'): Promise<CalibrationStatus>;
    /** Hides the optional Level check offer on Today (the Progress list still has it). */
    skip(): Promise<CalibrationStatus>;
    puzzleTest(): Promise<Puzzle[]>;
    /** Each answer is the full submitted line (your moves + the auto-played replies); `uci` = first move only (legacy). */
    submitPuzzleTest(answers: { puzzleId: string; uci?: string; uciLine?: string[]; timeMs: number }[]): Promise<CalibrationStatus>;
    complete(): Promise<CalibrationStatus>;
  };
  repertoire: {
    list(): Promise<ArsenalSummary[]>;
    importPgn(arsenalId: string, pgn: string): Promise<ArsenalSummary>;
    lines?(arsenalId: string): Promise<Array<{ lineId: string; sanLine: string[]; retentionPct: number | null; reviews: number }>>;
    tree?(arsenalId: string): Promise<import('../domain/openingsLab').RepertoireTreeNode[]>;
    addMove?(arsenalId: string, input: { parentId: string | null; uci: string }): Promise<import('../domain/openingsLab').RepertoireTreeNode>;
    saveNote?(arsenalId: string, nodeId: string, note: string): Promise<void>;
    pruneLeaf?(arsenalId: string, nodeId: string): Promise<void>;
    saveTrap?(arsenalId: string, nodeId: string, alerts: string[]): Promise<void>;
  };
  srs: {
    /** `repertoireId` drills one opening set; omit it for the mixed session across every set. */
    buildSession(o?: { repertoireId?: string; lineIds?: string[] }): Promise<SrsSession>;
    review(nodeId: string, playedUci: string): Promise<SrsReviewResult>;
    saveShockToRepertoire?(shockDrillId: string): Promise<void>;
  };
  openings: {
    debriefs(): Promise<OpeningDebrief[]>;
    lineTestOptions(): Promise<{ lineId: string; name: string; startingFen: string; playerColor: Color }[]>;
    /** Online only (Lichess Explorer + engine); rejects with a clear message offline / signed out. */
    noveltyScan(ecoRoot: string): Promise<NoveltyLine[]>;
    /** Paginated background scan (M-7): returns at once; poll noveltyStatus. */
    noveltyStart(ecoRoot: string): Promise<NoveltyJobStatus>;
    noveltyStatus(): NoveltyJobStatus;
    noveltyCancel(): void;
    /** Trap & anti-theory alerts for the lines of the player's arsenals (FR-OPEN-07). */
    trapAlerts(arsenalId?: string): Promise<TrapAlert[]>;
    /** Model games linked to a repertoire line (FR-OPEN-03). */
    modelGames(nodeId: string): Promise<ModelGameLink[]>;
  };
  scouting: {
    buildDossier(input: { opponentName: string; lichessUsername?: string; pgnText?: string }): Promise<Dossier>;
    startDrills?(dossierId: string): Promise<ScoutingDrill[]>;
  };
  middlegame: {
    list(kind: MiddlegameKind, pillar?: string, filter?: { structure?: string; minDifficulty?: number; maxDifficulty?: number; exerciseId?: string }): Promise<MiddlegameExercise[]>;
    clockPressure?: {
      positions(gameId: string): Promise<ClockPressurePosition[]>;
      check(gameId: string, moveId: string, uci: string): Promise<ExerciseResult>;
      published(): Promise<MiddlegameExercise[]>;
      checkPublished(exerciseId: string, uci: string): Promise<ExerciseResult>;
    };
    /** Opponent reply for multi-move (blind) trees; never reveals whether the line is right. */
    reply(exerciseId: string, uciLine: string[]): Promise<DrillReply>;
    submit(exerciseId: string, answer: MiddlegameAnswer): Promise<ExerciseResult>;
    pillars(): Promise<{ id: string; name: string; plain: string; done: number; total: number }[]>;
    weeklyAssessment(): Promise<WeeklyMiddlegameAssessment>;
    playbooks(): Promise<StructurePlaybook[]>;
  };
  tactics: {
    downloadablePacks?: import('../data/optionalPuzzlePacks').OptionalPuzzlePacks;
    failedReview?: {
      next(): Promise<(Puzzle & { attemptId: string; source: 'PACK' | 'PRACTICE' | 'CUSTOM' | 'JOURNAL' }) | null>;
      reply(attemptId: string, line: string[]): Promise<DrillReply>;
      submit(attemptId: string, line: string[]): Promise<PuzzleResult>;
    };
    /** ROUND = the next unsolved puzzle of the current Repeat-rounds cycle (null when the round is finished). */
    nextPuzzle(mode: TacticsPuzzleMode, options?: { startWarmup: boolean }): Promise<Puzzle | null>;
    /** Next opponent reply of the solution. silent (blind / calibration) = no early stop on a wrong move. */
    reply(puzzleId: string, uciLine: string[], opts?: { silent?: boolean; attempt?: TacticsPuzzleAttempt }): Promise<DrillReply>;
    /** uciLine = the whole line from the puzzle position (your moves + replies). */
    submit(puzzleId: string, uciLine: string[], timeMs: number, attempt?: TacticsPuzzleAttempt): Promise<PuzzleResult>;
    rating(): Promise<number>;
    failedPuzzles(): Promise<Puzzle[]>;
  };
  woodpecker: {
    state(): Promise<WoodpeckerState>;
    history?(): Promise<WoodpeckerCycleSummary[]>;
    availableCount?(): Promise<number>;
    createSet(size: number): Promise<WoodpeckerState>;
    startCycle(override?: boolean): Promise<WoodpeckerState>;
  };
  journal: {
    due(): Promise<JournalItem[]>;
    reply?(itemId: string, line: string[]): Promise<DrillReply>;
    submit(itemId: string, line: string | string[]): Promise<{ correct: boolean; streak: number; graduated: boolean; bestSan: string; solutionSan?: string[] }>;
  };
  endgames: {
    curriculum(): Promise<EndgamePosition[]>;
    // Deliberately NO free-FEN tablebase probe here (Invariant 5, no free-FEN analysis box): tablebase answers reach the UI only
    // through the endgame curriculum, Syzygy Torture and ENDGAME-practice feedback, all bound to known positions or own games.
    /** Syzygy Torture list: online all ≤ 7-piece positions; offline only pre-verified ones are available. */
    torture(): Promise<{ online: boolean; positions: TortureEntry[] }>;
    /** Exact feedback for the last move of an ENDGAME practice game (teaching drill only). */
    tortureFeedback(gameId: string): Promise<TortureFeedbackView>;
    decompositionNext(sourceId?: string): Promise<EndgamePosition | null>;
    sparring(): Promise<EndgameSparringView>;
  };
}

// ---------------------------------------------------------------- lichess
export interface LichessStatus { signedIn: boolean; username: string | null; online: boolean; lastSyncAt: string | null; }

/** FR-LICH-09 bot sparring. While `ongoing`, all in-app analysis is locked. There is no takeback. */
export interface BotGameView {
  lichessGameId: string; botName: string; playerColor: Color | null; startingFen: string; fen: string; moves: MoveView[];
  whiteMs: number; blackMs: number; status: string; ongoing: boolean; result: GameResult; message?: string;
}
export interface BotSparringService {
  /** Whether bot sparring can be used here (needs sign-in with bot scopes, internet and a streaming client). */
  availability(): Promise<{ available: boolean; reason: string | null }>;
  challenge(input: { botUsername: string; initialSec: number; incrementSec: number; color?: Color | 'RANDOM' }): Promise<BotGameView>;
  current(): Promise<BotGameView | null>;
  /** Committed to SQLite before it is sent (Invariant 2). */
  move(uci: string): Promise<BotGameView>;
  resign(): Promise<BotGameView>;
  subscribe(cb: (v: BotGameView) => void): () => void;
}
export type StudySyncState = 'IN_SYNC' | 'LOCAL_AHEAD' | 'REMOTE_AHEAD' | 'CONFLICT';
export interface StudySyncView { arsenalId: string; studyId: string; state: StudySyncState; message: string; canPush: boolean; canPull: boolean; }
export interface PgnImportSummary { imported: number; duplicates: number; errors: { index: number; message: string }[]; gameIds: string[] }
export interface StudySyncService {
  /** FR-LICH-10: pushes one annotated game (PGN with evals, clocks, arrows, root-cause notes) into a Lichess study. */
  pushGame(gameId: string, studyId: string): Promise<{ chapterId: string | null }>;
  status(arsenalId: string, studyId: string): Promise<StudySyncView>;
  /** force = "keep my repertoire" over remote changes (conflicts are never overwritten silently). */
  push(arsenalId: string, studyId: string, force?: boolean): Promise<StudySyncView>;
  /** takeRemote = "use the Lichess version" when both sides changed. */
  pull(arsenalId: string, studyId: string, takeRemote?: boolean): Promise<StudySyncView>;
}
export interface LichessService {
  status(): Promise<LichessStatus>;
  isOnline(): Promise<boolean>;
  /** Fair-play lock from a Lichess game the app started and has not seen end (M-2 audit). */
  liveGameLock(): Promise<{ locked: boolean; reason: string | null }>;
  /**
   * Lifts that lock only when Lichess confirms no game is running, or (when Lichess cannot be asked) when the player passes
   * `confirmedGameOver: true` after saying "my game is over". Refused while Lichess reports a game in progress.
   */
  clearLiveGameLock(opts?: { confirmedGameOver?: boolean }): Promise<{ cleared: boolean; message: string }>;
  signIn(): Promise<LichessStatus>;
  resumeSignIn?(callbackUrl: string): Promise<LichessStatus | null>;
  /** Also erases the Keystore token. */
  signOut(): Promise<LichessStatus>;
  syncGames(): Promise<{ imported: number }>;
  /**
   * Manual OTB PGN import (FR-LICH-05): pasted text, a picked file or text shared to the app. Only finished games are
   * accepted (a result of "*" is refused: it may be a live game, Invariant 5). Imported games are analysed afterwards.
   */
  importPgn(text: string, opts?: { playerName?: string; playerColor?: Color }): Promise<PgnImportSummary>;
  importGameUrl?(url: string, opts?: { playerName?: string; playerColor?: Color }): Promise<PgnImportSummary>;
  bot: BotSparringService;
  studies: StudySyncService;
}

// ---------------------------------------------------------------- plans
export type SessionStepKind = 'WARMUP' | 'FOCUS' | 'SPARRING' | 'REVIEW';
export interface SessionStep { kind: SessionStepKind; title: string; minutes: number; done: boolean; target: RouteName; targetCount?: number; targetTab?: string; }
export interface TodayPlan { date: string; steps: SessionStep[]; focus: string; restDay: boolean; }
export interface WeekPlan { days: { date: string; label: string; focus: string; minutes: number; done: boolean }[]; weights: Record<string, number>; }
export interface Tournament { name: string; date: string; daysLeft: number; phase: 'BUILD' | 'SHARPEN' | 'TAPER' | 'EVENT_WEEK'; }
export interface PlansService {
  today(): Promise<TodayPlan>;
  week(): Promise<WeekPlan>;
  tournament(): Promise<Tournament | null>;
  setTournament(name: string, date: string): Promise<Tournament>;
  completeStep(kind: SessionStepKind): Promise<TodayPlan>;
}

// ---------------------------------------------------------------- analytics
export interface TrendPoint { date: string; value: number; }
export interface KpiStatus { id: string; label: string; current: number | null; target: number | null; unit: string; better: 'HIGHER' | 'LOWER'; }
export interface WarRoomData {
  days: number;
  baselineDay: number | null; // 1..30 during baseline; null after
  phaseMatrix: { phase: Phase; quiet: number | null; sharp: number | null }[];
  pareto: { theme: string; pointsLost: number; count: number }[];
  openingRadar: { eco: string; name: string; evalAt15: number }[];
  clockVsComplexity: { complexity: number; seconds: number; flag: TimeFlag }[];
  stamina: { moveBucket: string; accuracy: number }[];
  trends: { retention: TrendPoint[]; puzzleRating: TrendPoint[]; sparringAccuracy: TrendPoint[]; lichessRating: TrendPoint[]; calibratedRating: TrendPoint[] };
  kpis: KpiStatus[];
  /** 0-100, or null while nothing but the takeback count has been measured (no honest number yet). */
  readiness: number | null;
}
/** Day-30 KPI target proposal (H-11). `baseline` is the player's own 30-day measurement. */
export interface Day30Proposal { kpiId: string; baseline: number | null; proposedTarget: number; rule: string }
export interface Day30Pending { day: number; proposals: Day30Proposal[] }
export type MonthlyOutcome =
  | { ran: true; rating: number; puzzleRating: number; gamesUsed: number }
  | { ran: false; reason: 'NOT_DUE' | 'NOT_CALIBRATED' | 'RUN_IN_PROGRESS' };
export interface MaintenanceReport { monthly: MonthlyOutcome; day30: Day30Pending | null }

export interface AnalyticsService {
  playerStats?(): Promise<import('../services/playerStats').PlayerStatsSnapshot>;
  warRoom(days: number): Promise<WarRoomData>;
  /** Day-30 KPI proposals waiting for the player (null = none / already decided). Never applied automatically. */
  day30Proposals(): Promise<Day30Pending | null>;
  /** Records ONE decision: the accepted (optionally adjusted) targets are written; `acceptedIds: []` declines all of them. */
  acceptDay30(o?: { acceptedIds?: string[]; targetOverrides?: Record<string, number> }): Promise<string[]>;
  /** Runs whatever monthly re-calibration / Day-30 proposal is due (idempotent). */
  maintenance(): Promise<MaintenanceReport>;
  /** md → text; pdf → PDF 1.4 bytes. */
  selfReport(format: 'pdf' | 'md'): Promise<{ fileName: string; mime: string; data: string | Uint8Array }>;
}

// ---------------------------------------------------------------- backup
export interface BackupService {
  /** Whole SQLite + repertoire PGNs, never the token (FR-DATA-01). */
  export(): Promise<{ fileName: string; bytes: Uint8Array }>;
  restore(file: Uint8Array, options?: { adoptLegacyData?: boolean }): Promise<{ ok: boolean; message: string }>;
  /** Only a confirmed file save counts; generating backup bytes does not. */
  hasLegacyGames?(): Promise<boolean>;
  legacyBackup?(): Promise<Uint8Array>;
  lastSuccessfulExport?(): Promise<{ savedAt: string } | null>;
  /**
   * FR-DATA-03: wipes DB, signs out of Lichess and erases Keystore token. While a game is in progress it rejects
   * (ACTIVE_GAME_IN_PROGRESS) unless `resignActiveGame` is true: then the game is resigned first (recorded as a loss, M-6).
   */
  deleteAllData(opts?: { resignActiveGame?: boolean }): Promise<void>;
}

// ---------------------------------------------------------------- settings
export interface EngineStatus {
  primary: EngineImpl; nativeOk: boolean; wasmFallbackActive: boolean;
  lc0Enabled: boolean; lc0Mode: 'OFF' | 'AUTO'; benchmarkNps?: number; measuredAt?: string;
}
export interface AppSettings {
  soundEnabled?: boolean;
  hapticsEnabled?: boolean;
  dailyMinutes?: number;
  blindSubmissionThreshold?: number;
  woodpeckerCooldownHours?: number;
  theme: 'system' | 'light' | 'dark';
  touchMoveDefault: boolean;
  fadingBoardDefault: boolean;
  shockPct: number;
  backupReminderWeekly: boolean;
  keepAwake: boolean;
  /** Ask for board:play + challenge:write at Lichess sign-in (FR-LICH-09). */
  botSparring: boolean;
  /** Board squares the learner picked (v15). Default keeps the board the app has always shown. */
  boardTheme: 'classic' | 'paper' | 'green' | 'blue';
  /** Piece edge the learner picked (v15). */
  pieceTheme: 'classic' | 'bold';
}
export interface Licence { name: string; licence: string; url?: string; }
export interface SettingsService {
  get(): Promise<AppSettings>;
  update(patch: Partial<AppSettings>): Promise<AppSettings>;
  engineStatus(): Promise<EngineStatus>;
  licences(): Promise<{ app: Licence; sourceUrl: string; thirdParty: Licence[] }>;
}

// ---------------------------------------------------------------- root
// ---------------------------------------------------------------- native files, puzzle pack, reminders
/** Outcome of a file hand-off to Android. `ok` is true ONLY when the save / share was confirmed (C-1). */
export interface FileExportOutcome { ok: boolean; via: 'saveAs' | 'share' | 'download'; fileName: string; uri?: string; cancelled?: boolean; error?: string }
export interface FilesService {
  exportProblemReport?(): Promise<FileExportOutcome>;
  exportBackup(): Promise<FileExportOutcome>;
  exportSelfReport(format: 'pdf' | 'md'): Promise<FileExportOutcome>;
  /** Pending explanation reports; they are marked exported only after a confirmed hand-off. */
  exportExplanationReports(): Promise<FileExportOutcome & { count: number }>;
  /** FR-LICH-10: one game as annotated PGN (share sheet). */
  exportGamePgn(gameId: string): Promise<FileExportOutcome>;
}
export interface PuzzlePackProgress { status: 'IDLE' | 'IMPORTING' | 'IMPORTED' | 'ALREADY_IMPORTED' | 'NO_PACK' | 'FAILED'; imported: number; total: number; error?: string }
export interface PuzzlePackService { progress(): PuzzlePackProgress; subscribe(cb: (p: PuzzlePackProgress) => void): () => void }

// ---------------------------------------------------------------- in-app update (BRD D-26)
export type UpdateGateState = 'BLOCK' | 'ASK_LATER' | 'NONE';
export interface AppUpdateStatus {
  gate: UpdateGateState; versionName?: string; notes?: string; sizeMb?: number;
  /** The native installer requires a confirmed file backup for this attempt. */
  requiresBackup?: boolean;
  /** A local installed-version check confirmed that no previously offered update is still required. */
  policyResolved?: boolean;
  /** The release needs a newer Android than this phone has: one plain dismissible line, never a blocking gate. */
  androidNotice?: { requiredSdk: number; deviceSdk: number | null };
}
/** What the update screen shows while saving the backup, downloading or confirming the installer. */
export type AppUpdatePhase =
  | { phase: 'BACKING_UP'; fraction?: number }
  | { phase: 'CHOOSING_BACKUP' }
  | { phase: 'SAVING_BACKUP' }
  | { phase: 'VERIFYING' }
  | { phase: 'PREPARING_INSTALL' }
  | { phase: 'BACKUP_SAVED' }
  | { phase: 'BACKUP_CANCELLED' }
  | { phase: 'DOWNLOADING'; fraction: number | null }
  | { phase: 'CONFIRM' }
  | { phase: 'DONE' }
  | { phase: 'CANCELLED' }
  | { phase: 'FAILED'; message: string };
export interface AppUpdateService {
  /** Fires when a game-start check discovers a mandatory update between screen refreshes. */
  subscribe?(listener: (status: AppUpdateStatus) => void): () => void;
  /** Never throws. Offline / rate limit / nothing newer all read as gate NONE (the app keeps working). */
  check(): Promise<AppUpdateStatus>;
  /** True while Android still needs the one-time "allow installs from this app" switch. */
  needsInstallPermission(): Promise<boolean>;
  openInstallPermission(): Promise<void>;
  /** Save a confirmed native backup, verify the download and then open Android's installer. */
  start(onPhase: (p: AppUpdatePhase) => void): Promise<void>;
  cancel(): Promise<void>;
}

export interface AppServices {
  /** A catalogue reload must wait for local and online game recovery. */
  trainingRecovery?: { message?: string; gameActive(): Promise<boolean> };
  positionThreats?(request: PositionThreatRequest): Promise<import('../domain/opponentThreats').OpponentThreatReport>;
  reportError?(error: import('../services/errorReporter').ErrorReportInput): Promise<void>;
  watch?: Pick<import('../services/watchPlay').WatchPlay, 'start' | 'current' | 'step' | 'pause' | 'resume' | 'stop'>;
  /** True only for the standalone browser demonstration, whose data is simulated. */
  isDemo?: boolean;
  account?: {
    status(): Promise<{ player: GooglePlayer | null; cloud: GoogleCloudStatus; online?: boolean }>;
    signIn(opts?: { adoptLocalData?: boolean; expectedPlayerId?: string }): Promise<void>;
    signOut(): Promise<void>;
    sync(): Promise<void>;
    resolveConflict(choice: 'LOCAL' | 'CLOUD'): Promise<void>;
    subscribe(listener: () => void): () => void;
  };
  learning?: Pick<import('../domain/learning').LearningService,
    'levels' | 'lesson' | 'submitStep' | 'placement' | 'submitPlacement' | 'skipPlacement' | 'changeLevel' | 'status' | 'next'> & {
      startupNext?(): Awaited<ReturnType<import('../domain/learning').LearningService['next']>> | undefined;
    };
  practice?: Pick<import('../domain/practice').PracticeService,
    'themes' | 'next' | 'hint' | 'submit' | 'reply' | 'due' | 'startTimed' | 'timed' | 'daily' | 'streak' | 'weaknesses' | 'rating' | 'mistakes' | 'openings' | 'openingReply' | 'endgameDrills' | 'endgameResult' | 'startSurvival' | 'survival' | 'checkmates' | 'customs' | 'completedPuzzleIds'> &
    Partial<Pick<import('../domain/practice').PracticeService, 'startRush' | 'rush' | 'rushStats' | 'nextRush' | 'replyRush' | 'submitRush' | 'openingDemo' | 'todaySummary'>>;
  study?: Pick<import('../services/studyService').StudyService,
    'collections' | 'createCollection' | 'addGames' | 'mergeCollections' | 'games' | 'studies' | 'createStudy' | 'tree' | 'addMove' | 'comment' | 'sources' | 'evaluate' | 'analysisSettings' | 'saveAnalysisSettings' | 'exportFen' | 'exportPgn' | 'research' | 'openingTrends' | 'plans' | 'playerDossier' | 'openingExplorer' | 'createExercise' | 'startGuess' | 'guess' | 'guessState'> & Partial<Pick<import('../services/studyService').StudyService,'saveMarks'>>;
  gameService: GameService;
  coach: CoachService;
  training: TrainingServices;
  lichess: LichessService;
  plans: PlansService;
  analytics: AnalyticsService;
  backup: BackupService;
  settings: SettingsService;
  files: FilesService;
  puzzlePack: PuzzlePackService;
  /** Absent in the browser demo build: only the Android app can install updates. */
  appUpdate?: AppUpdateService;
  /** Re-plans local reminders; `askPermission` only from a player action. */
  syncReminders(askPermission?: boolean): Promise<void>;
}

export type RouteName =
  | 'today' | 'play' | 'train' | 'progress'
  | 'learn' | 'calibration' | 'plan' | 'openings' | 'middlegame' | 'tactics' | 'endgames' | 'modes'
  | 'review' | 'analysis' | 'research' | 'warroom' | 'settings' | 'about';
// Additional finished-game analysis workspace (BRD v20).

export type { BoardArrow };
