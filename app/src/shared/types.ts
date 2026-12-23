// Shared domain types — the single contract every module builds against.
// Changing this file requires updating all dependants. Spec: docs/BRD.md.

export type Color = 'WHITE' | 'BLACK';
export type Phase = 'OPENING' | 'MIDDLEGAME' | 'ENDGAME';
export type MistakeTier = 'BEST' | 'GOOD' | 'INACCURACY' | 'MISTAKE' | 'BLUNDER';
export type TimeFlag = 'NORMAL' | 'IMPULSIVE_BLITZ' | 'TIME_SINKHOLE';

export interface ClockPressurePosition { id: string; playerColor: Color; fen: string; clockRemainingMs: number; }

export interface WoodpeckerCycleSummary {
  cycleId: string;
  setId: string;
  title: string;
  cycle: number;
  cycleDays: number;
  startedAt: string;
  completedAt: string;
  final: boolean;
  totalPuzzles: number;
  attempted: number;
  correct: number;
  timedAttempts: number;
  puzzleTimeMs: number | null;
  elapsedMs: number | null;
  /** True when the player started this round before the previous round's cooldown ended. */
  cooldownOverridden: boolean;
}

/** BRD §5.1 game modes. */
export type GameMode =
  | 'SPARRING' | 'COACHING' | 'TORTURE' | 'BRIDGE' | 'FATIGUE' | 'CALIBRATION'
  | 'CHAOS' | 'ENDGAME' | 'LINE_TEST' | 'SWINDLE' | 'CONVERSION';

/** Modes where all feedback is locked until the game ends (FR-RULE-04). */
export const TOURNAMENT_MODES: readonly GameMode[] = [
  'SPARRING', 'TORTURE', 'FATIGUE', 'BRIDGE', 'CALIBRATION', 'CHAOS', 'LINE_TEST', 'SWINDLE', 'CONVERSION',
] as const;
/** Modes with immediate feedback (teaching contexts). */
export const TEACHING_MODES: readonly GameMode[] = ['COACHING', 'ENDGAME'] as const;

export type GameSource =
  | 'IN_APP_SPARRING' | 'IN_APP_COACHING' | 'IN_APP_TORTURE' | 'IN_APP_BRIDGE' | 'IN_APP_FATIGUE'
  | 'IN_APP_CALIBRATION' | 'IN_APP_CHAOS' | 'IN_APP_ENDGAME' | 'IN_APP_LINE_TEST' | 'IN_APP_SWINDLE'
  | 'IN_APP_CONVERSION' | 'LICHESS_IMPORT' | 'LICHESS_BOT_BRIDGE' | 'OTB_PGN_UPLOAD';

export const MODE_TO_SOURCE: Record<GameMode, GameSource> = {
  SPARRING: 'IN_APP_SPARRING', COACHING: 'IN_APP_COACHING', TORTURE: 'IN_APP_TORTURE',
  BRIDGE: 'IN_APP_BRIDGE', FATIGUE: 'IN_APP_FATIGUE', CALIBRATION: 'IN_APP_CALIBRATION',
  CHAOS: 'IN_APP_CHAOS', ENDGAME: 'IN_APP_ENDGAME', LINE_TEST: 'IN_APP_LINE_TEST',
  SWINDLE: 'IN_APP_SWINDLE', CONVERSION: 'IN_APP_CONVERSION',
};

export type EngineProfile =
  | 'LADDER_SPARRING_HUMANLIKE' | 'LADDER_CLUB_PLUS' | 'LADDER_MASTER' | 'LADDER_HARD_APEX'
  | 'BOA' | 'PRACTICAL_NIGHTMARE' | 'LICHESS_BOT' | 'HUMAN_OPPONENT';

/**
 * Engine implementations. LICHESS_CLOUD marks analysis served by the Lichess cloud-eval API (post-game analysis
 * only; never used to choose moves, so the games.engine_impl CHECK constraint deliberately does not list it —
 * fen_eval_cache.source does).
 */
export type EngineImpl = 'STOCKFISH_NATIVE' | 'STOCKFISH_WASM' | 'LC0_MAIA' | 'LC0' | 'STOCKFISH_LIMITED' | 'LICHESS_CLOUD';

// ---------------------------------------------------------------- engine I/O
export interface EnginePositionHistory { startingFen: string; moves: string[] }
export interface SearchLimits {
  /** Actual committed moves before this position, for repetition and draw-claim awareness. */
  history?: EnginePositionHistory;
  depth?: number;
  movetimeMs?: number;
  nodes?: number;
  multiPv?: number;
}

export interface PvLine {
  /** UCI moves of the principal variation, first move first. */
  moves: string[];
  /** Centipawns from the SIDE TO MOVE's perspective; null when mate is set. */
  cp: number | null;
  /** Moves to mate from side to move's perspective (+ = side to move mates); null otherwise. */
  mate: number | null;
  depth: number;
  multipv: number;
}

export interface AnalysisResult {
  /** Exact validated history identity; absent for a position-only/cloud result. */
  historyKey?: string;
  fen: string;
  lines: PvLine[]; // sorted by multipv ascending (1 = best)
  depth: number;
  engine: EngineImpl;
  engineVersion?: string;
  /** The engine's actual `bestmove` (differs from PV1 under UCI_LimitStrength / Skill Level); null = none. */
  bestMove?: string | null;
  /** Nodes searched (benchmark NPS). */
  nodes?: number;
}

/** Low-level UCI engine (native plugin, WASM, or Node test engine). */
export interface UciEngine {
  readonly impl: EngineImpl;
  init(): Promise<void>;
  setOption(name: string, value: string | number | boolean): Promise<void>;
  newGame(): Promise<void>;
  analyse(fen: string, limits: SearchLimits): Promise<AnalysisResult>;
  stop(): Promise<void>;
  quit(): Promise<void>;
}

export interface DeviceBudgets {
  /** Per-mode search limits chosen by the benchmark (BRD §3.8, §3.9). */
  perMode: Partial<Record<GameMode | 'ANALYSIS' | 'COACH_LIVE' | 'NIGHTMARE', SearchLimits>>;
  threads: number;
  hashMb: number;
  lc0Enabled: boolean;
  benchmarkNps?: number;
  measuredAt: string;
}

// ---------------------------------------------------------------- coaching
export interface BoardArrow { orig: string; dest: string; brush: 'red' | 'green' | 'blue' | 'yellow'; }

export interface CoachingFactSheet {
  error_tier: MistakeTier;
  win_prob_drop: number;
  played_move_san: string;
  best_move_san: string;
  is_near_equal: boolean;
  alternative_moves_san: string[];
  tactical_motifs_allowed: string[];
  positional_laws_broken: string[];
  opponent_threat_before_move: { uci: string; san: string; target_square: string } | null;
  refutation_line_san: string[];
  best_line_san: string[];
  board_arrows: BoardArrow[];
  highlighted_squares: string[];
  phase: Phase;
}

export interface RenderedAutopsy {
  layer1_tactical_refutation: string;
  layer2_positional_cause: string;
  layer3_missed_prophylaxis: string;
  layer4_superior_plan: string;
  template_ids: string[];
  generation_source: 'DETERMINISTIC_TEMPLATE' | 'GENERIC_FALLBACK_TEMPLATE';
}

// ---------------------------------------------------------------- clock
export interface ClockState {
  whiteMs: number;
  blackMs: number;
  incrementMs: number;
  /** ISO timestamp while the side-to-move clock runs in the foreground; null when frozen (D-17). */
  runningSince: string | null;
}

/** One extra period of a multi-period control: after a side's `afterMove`-th move, `addSec` is added to its clock. */
export interface TimeControlStage { afterMove: number; addSec: number; }

export interface TimeControl {
  initialSec: number;
  /** Per-move increment, from move 1 (also during later stages). */
  incrementSec: number;
  preset?: string;
  /** Optional multi-period stages, e.g. 90/40+30+30 = 5400 s, +30 s/move, stages [{ afterMove: 40, addSec: 1800 }]. */
  stages?: TimeControlStage[];
}

/** Registered multi-period presets (the schema stores only `time_control_preset`; stages are rebuilt from it). */
export const TIME_CONTROL_STAGE_PRESETS: Readonly<Record<string, readonly TimeControlStage[]>> = {
  '90/40+30+30': [{ afterMove: 40, addSec: 1800 }],
};

// ---------------------------------------------------------------- evaluation perspective (binding convention)
/**
 * Stored evaluation conventions (integration decision; every module reads/writes these the same way):
 *  - PvLine.cp / PvLine.mate: centipawns / mate distance from the SIDE TO MOVE in the analysed position.
 *  - game_moves.eval_before_cp: best-line eval of fen_before, centipawns from the MOVER's perspective
 *    (the side that played this move). Mate is stored as ±1000 (CP_CLAMP).
 *  - game_moves.eval_after_cp: eval of fen_after (after the move was played), still from the MOVER's perspective
 *    (i.e. the negated side-to-move eval of fen_after). ΔW = max(0, W(eval_before_cp) − W(eval_after_cp)).
 *  - games.eval_at_move_15: PAWNS (not centipawns) from the PLAYER's perspective, taken from the position after
 *    White's and Black's 15th moves (30 plies after the starting position); null when the game was shorter.
 *  - games.clock_reserve_pct_move_15: the player's remaining clock after his 15th move, 0..100 % of the initial time.
 *  - [%eval] in exported PGN: White's perspective (Lichess convention), converted from the mover's view on export.
 */
export const EVAL_CONVENTION = { moveEvalPerspective: 'MOVER', moveEvalUnit: 'CP', gameEval15Perspective: 'PLAYER', gameEval15Unit: 'PAWNS' } as const;

// ---------------------------------------------------------------- Google account/cloud ports (BRD v17)
export interface GoogleAccount {
  /** Stable OpenID subject, never an email address. */
  subject: string;
  name: string;
  email?: string;
  photoUrl?: string;
}
export interface GooglePlayer extends GoogleAccount { playerId: string; }
export type GoogleAuthorizedRequest = Omit<import('./platform').HttpRequest, 'method'> & {
  method: import('./platform').HttpRequest['method'] | 'PATCH';
};
/** Native Google sign-in and authorized HTTP. Access/refresh tokens never cross into JS or SQLite. */
export interface GoogleAuth {
  readonly driveMetadataVersions?: boolean;
  signIn(): Promise<GoogleAccount>;
  /** Cached identity after an earlier sign-in; must work offline. */
  restore(): Promise<GoogleAccount | null>;
  signOut(): Promise<void>;
  request(request: GoogleAuthorizedRequest): Promise<import('./platform').HttpResponse>;
  /** One privacy-safe breadcrumb from a previous native process failure; native stores it encrypted. */
  consumeCrash?(): Promise<CloudErrorEvent | null>;
}
export type CloudRow = Record<string, unknown>;
export interface CloudSnapshot {
  format: 'chess-instinct-state/1';
  playerId: string;
  schemaVersion: number;
  savedAt: string;
  /** Deliberately visible in the JSON file, in addition to the complete table data. */
  games: CloudRow[];
  rating: number | null;
  tables: Record<string, CloudRow[]>;
}
export interface CloudErrorEvent { id: string; time: string; build: string; screen: string; action: string; message: string; }
export interface CloudConflict {
  phone: { gameCount: number; savedAt: string };
  cloud: { gameCount: number; savedAt: string };
}
export interface PreviewGame { opponent: string; result: string; color: string; date: string; }
export interface GoogleCloudStatus {
  preview?: { playerId: string; games: PreviewGame[] };
  phase: 'SIGNED_OUT' | 'IDLE' | 'OFFLINE' | 'CHECKING' | 'SYNCING' | 'PENDING' | 'CONFLICT' | 'ERROR';
  pending: number;
  savedAt: string | null;
  sheetUrl: string | null;
  message?: string;
  conflict?: CloudConflict;
}
