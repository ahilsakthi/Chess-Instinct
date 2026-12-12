// Zero-takeback live-game service (BRD §5.1 "Arena & zero-takeback gameplay", Invariant 2, D-17, NFR-INTEGRITY).
//
// Guarantees:
//  - A move is legality-checked (chessops) and written in a SQLite transaction BEFORE the engine is asked to reply.
//  - commitMove is idempotent on clientMoveId (the stored result is rebuilt from the DB, so it also works after a kill).
//  - Clocks are server-side: time is deducted from `clock_running_since`, never from client-reported time.
//  - Clocks never run while the app is paused/killed; each pause writes a game_interruptions row.
//  - Tournament modes never return evaluation data; COACHING returns an autopsy when ΔW ≥ 7 %; ENDGAME returns per-move feedback.
//  - There is deliberately no API to revert, replace or remove moves of an active game (CI grep + DB triggers).
import { Chess, isNormal, kingCastlesTo, makeUci, parseUci } from 'chessops';
import type { NormalMove } from 'chessops';
import { castlingSide, normalizeMove } from 'chessops/chess';
import { INITIAL_FEN, makeFen, parseFen } from 'chessops/fen';
import { makeSan } from 'chessops/san';
import type { Db, IdSource, TimeSource } from '../shared/platform';
import type {
  AnalysisProvider, AutopsyOutput, ClaimableDraw, CoachPort, EngineMoveProvider, EvaluateDrawState, GameCompletedHook, MoveDecision,
} from '../shared/ports';
import { MODE_TO_SOURCE, TOURNAMENT_MODES } from '../shared/types';
import type { ClockState, Color, EngineImpl, EnginePositionHistory, EngineProfile, GameMode, GameSource, MistakeTier, TimeControl } from '../shared/types';
import { AuditLogRepo } from '../data/repositories/auditLogRepo';
import { AutopsiesRepo, type StoredAutopsy } from '../data/repositories/autopsiesRepo';
import { GamesRepo, resolveStages, type GameRecord, type GameResult, type GameStatus } from '../data/repositories/gamesRepo';
import { InterruptionsRepo, type InterruptionReason, type InterruptionRecord } from '../data/repositories/interruptionsRepo';
import { MovesRepo, type MoveRecord } from '../data/repositories/movesRepo';
import { PlayerProfileRepo } from '../data/repositories/playerProfileRepo';
import { tensionCounts } from '../domain/complexityIndex';

/** ΔW threshold (percentage points) used everywhere (BRD §3.1, D-15). */
export const COACHING_DELTA_W_THRESHOLD = 7;

/**
 * The cadence at which the UI calls heartbeat(). A killed app loses at most this much unpersisted thinking
 * time; recovery charges it back to the side to move (L-1).
 */
export const HEARTBEAT_INTERVAL_MS = 5000;

// Offer policy: wait for ten full turns to rule out instant opening draws. Accept only tight balance
// in a quiet position, using one bounded local search. The score and variation stay inside the service.
const DRAW_OFFER_MIN_PLIES = 20;
const DRAW_OFFER_MAX_FORCING_MOVES = 2;
const DRAW_OFFER_MAX_ABS_CP = 30;
const DRAW_OFFER_MIN_DEPTH = 6;
const DRAW_OFFER_SEARCH = { depth: 12, movetimeMs: 500, multiPv: 1 } as const;

// ------------------------------------------------------------------------------------------ errors
/** Opening-to-Middlegame Bridge cap: 15 moves by each side, counted from the start of the bridge game (FR-OPEN-10). */
export const BRIDGE_CAP_PLIES = 30;

export type GameServiceErrorCode =
  | 'ACTIVE_GAME_EXISTS' | 'GAME_NOT_FOUND' | 'GAME_NOT_ACTIVE' | 'NOT_YOUR_TURN' | 'ILLEGAL_MOVE' | 'GAME_PAUSED'
  | 'DRAW_NOT_CLAIMABLE' | 'DRAW_OFFER_NOT_ALLOWED' | 'ABORT_NOT_ALLOWED' | 'NOT_A_BRIDGE_GAME' | 'BRIDGE_CAP_NOT_REACHED' | 'BRIDGE_CAP_REACHED' | 'REVIEW_UNAVAILABLE' | 'INVALID_FEN' | 'INVALID_TIME_CONTROL' | 'CLIENT_MOVE_ID_CONFLICT';

export class GameServiceError extends Error {
  constructor(readonly code: GameServiceErrorCode, message: string) {
    super(message);
    this.name = 'GameServiceError';
  }
}

// ------------------------------------------------------------------------------------------ public types
export interface GameServiceDeps {
  db: Db;
  time: TimeSource;
  ids: IdSource;
  drawRules: EvaluateDrawState;
  engine: EngineMoveProvider;
  /** Internal, on-device analysis for bot draw offers. Scores are never returned to the player. */
  drawOfferAnalysis?: AnalysisProvider;
  coach?: CoachPort;
  onGameCompleted?: GameCompletedHook;
  /** Runs inside the new game's transaction, before an engine-first move can start. */
  onGameCreated?: (gameId: string, input: CreateGameInput, transaction: Db) => Promise<void>;
}

export interface CreateGameInput {
  mode: GameMode;
  engineProfile: EngineProfile;
  engineStrengthCap?: number;
  playerColor: Color;
  timeControl: TimeControl;
  startingFen?: string;
  endgameLessonId?: string;
  lineTestId?: string;
  /** Accepted for the §5.1 signature; enforced by the board UI (no per-game column exists in the schema). */
  touchMoveStrict?: boolean;
  opponentName?: string;
  playerRatingAtStart?: number;
  casualBotId?: string;
  localPlayerGame?: boolean;
}

export interface CommitMoveInput {
  gameId: string;
  uci: string;
  clientMoveId: string;
  /** Telemetry only — never used for the clock. */
  clientTimeSpentMs?: number;
}

export interface MoveView {
  ply: number;
  side: Color;
  uci: string;
  san: string;
  fenAfter: string;
  clockRemainingMs: number | null;
  timeSpentMs: number | null;
}

export interface ActiveGameView {
  gameId: string;
  mode: GameMode | null;
  source: GameSource;
  playerColor: Color;
  engineProfile: EngineProfile | null;
  engineStrengthCap: number | null;
  opponentName: string;
  timeControl: TimeControl;
  startingFen: string;
  fen: string;
  sideToMove: Color;
  moves: Array<Pick<MoveView, 'ply' | 'side' | 'uci' | 'san'>>;
  /** Stored clocks; the side to move has been running since `clock.runningSince` (null = frozen). */
  clock: ClockState;
  paused: boolean;
  /** True when the engine owes a reply (e.g. after a kill between the player's commit and the reply). */
  awaitingEngine: boolean;
  /** COACHING: clock frozen while the autopsy overlay is shown; call resumeAfterCoaching(). */
  coachingHold: boolean;
  claimableDraws: ClaimableDraw[];
  interruptionCount: number;
  startedAt: string;
}

export interface CreateGameResult {
  game: ActiveGameView;
  engineReply: MoveView | null;
  engineReplyPending: boolean;
}

interface CommitResultBase {
  gameId: string;
  /** The player's committed move; null when the flag fell before the move could be made. */
  move: MoveView | null;
  engineReply: MoveView | null;
  /** Engine reply not yet committed (engine failed / illegal reply / still owed): call continueEngineTurn(). */
  engineReplyPending: boolean;
  clock: ClockState;
  status: GameStatus;
  result: GameResult;
  terminationReason: string | null;
  claimableDraws: ClaimableDraw[];
  /** True when this clientMoveId had already been committed and the stored result is returned. */
  duplicate: boolean;
}
/** Tournament modes: reply + clocks only — no evaluation fields exist on this type (FR-RULE-04). */
export interface TournamentCommitResult extends CommitResultBase { mode: Exclude<GameMode, 'COACHING' | 'ENDGAME'> | null; }
export interface CoachingCommitResult extends CommitResultBase {
  mode: 'COACHING';
  /** Only flagged moves pause play. Judgment calls are informational. */
  autopsy: AutopsyOutput | null;
  coachingHold: boolean;
}
export interface MoveFeedback {
  tier: MistakeTier | null;
  winProbDrop: number;
  isNearEqual: boolean;
  bestMoveSan: string | null;
  autopsy: AutopsyOutput | null;
}
export interface EndgameCommitResult extends CommitResultBase { mode: 'ENDGAME'; feedback: MoveFeedback | null; }
export type CommitMoveResult = TournamentCommitResult | CoachingCommitResult | EndgameCommitResult;

export interface GameEndResult {
  gameId: string;
  status: GameStatus;
  result: GameResult;
  terminationReason: string | null;
  clock: ClockState;
}

export interface GameReview {
  game: GameRecord;
  mode: GameMode | null;
  moves: MoveRecord[];
  interruptions: InterruptionRecord[];
  autopsies: StoredAutopsy[];
}

// ------------------------------------------------------------------------------------------ helpers
const SOURCE_TO_MODE = new Map<GameSource, GameMode>(
  (Object.entries(MODE_TO_SOURCE) as Array<[GameMode, GameSource]>).map(([m, s]) => [s, m]),
);
const modeOf = (source: GameSource): GameMode | null => SOURCE_TO_MODE.get(source) ?? null;
const isTournament = (mode: GameMode | null) => mode === null || TOURNAMENT_MODES.includes(mode);
const toColor = (c: 'white' | 'black'): Color => (c === 'white' ? 'WHITE' : 'BLACK');
const toCo = (c: Color): 'white' | 'black' => (c === 'WHITE' ? 'white' : 'black');
const other = (c: Color): Color => (c === 'WHITE' ? 'BLACK' : 'WHITE');
const fenKey = (fen: string) => fen.split(' ').slice(0, 4).join(' ');

function positionFromFen(fen: string): Chess {
  const setup = parseFen(fen);
  if (setup.isErr) throw new GameServiceError('INVALID_FEN', `Invalid FEN: ${fen}`);
  const pos = Chess.fromSetup(setup.value);
  if (pos.isErr) throw new GameServiceError('INVALID_FEN', `Illegal position: ${fen}`);
  return pos.value;
}

/** Parses a UCI string, accepts both e1g1 and e1h1 castling, returns the chessops move + canonical UCI. */
function resolveMove(pos: Chess, uci: string): { move: NormalMove; uci: string } | null {
  const parsed = typeof uci === 'string' ? parseUci(uci.trim()) : undefined;
  if (!parsed || !isNormal(parsed)) return null;
  const move = normalizeMove(pos, parsed) as NormalMove;
  if (!pos.isLegal(move)) return null;
  const side = castlingSide(pos, move);
  const canonical = side ? { from: move.from, to: kingCastlesTo(pos.turn, side) } : move;
  return { move, uci: makeUci(canonical) };
}

const elapsedSince = (runningSince: string | null, nowMs: number): number =>
  runningSince ? Math.max(0, nowMs - Date.parse(runningSince)) : 0;

function clockMs(clock: ClockState, side: Color): number { return side === 'WHITE' ? clock.whiteMs : clock.blackMs; }
function withSide(clock: ClockState, side: Color, ms: number): { whiteMs: number; blackMs: number } {
  return side === 'WHITE' ? { whiteMs: ms, blackMs: clock.blackMs } : { whiteMs: clock.whiteMs, blackMs: ms };
}

const toMoveView = (m: MoveRecord): MoveView => ({
  ply: m.ply, side: m.side, uci: m.uci, san: m.san, fenAfter: m.fenAfter, clockRemainingMs: m.clockRemainingMs, timeSpentMs: m.timeSpentMs,
});

function automaticResult(end: string, mover: Color): Exclude<GameResult, '*'> {
  if (end === 'CHECKMATE') return mover === 'WHITE' ? '1-0' : '0-1';
  return '1/2-1/2';
}

function isUniqueActiveViolation(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /UNIQUE constraint failed: games\.status|idx_one_active_game|another game is already active/i.test(msg);
}

interface ApplyOptions {
  nowMs: number;
  clientMoveId: string | null;
  /** Elapsed time to charge the mover; defaults to now - runningSince. */
  elapsedMs?: number;
  engineImpl?: EngineImpl;
  engineVersion?: string;
  /** Leave the next clock frozen after this move (COACHING autopsy overlay). */
  freezeAfter?: boolean;
}
interface ApplyOutcome { move: MoveRecord | null; completed: boolean; }

interface EngineTurnOutcome { completedGameId: string | null; }

// ------------------------------------------------------------------------------------------ service
export class GameService {
  private readonly db: Db;
  private readonly time: TimeSource;
  private readonly ids: IdSource;
  private readonly drawRules: EvaluateDrawState;
  private readonly engine: EngineMoveProvider;
  private readonly drawOfferAnalysis?: AnalysisProvider;
  private readonly coach?: CoachPort;
  private readonly onGameCompleted?: GameCompletedHook;
  private readonly onGameCreated?: GameServiceDeps['onGameCreated'];
  private readonly games: GamesRepo;
  private readonly moves: MovesRepo;
  private readonly interruptions: InterruptionsRepo;
  private readonly autopsies: AutopsiesRepo;
  private readonly audit: AuditLogRepo;
  private readonly profile: PlayerProfileRepo;

  private queue: Promise<unknown> = Promise.resolve();
  private recovered = false;
  private readonly coachingHold = new Set<string>();
  private readonly engineTurns = new Map<string, Promise<EngineTurnOutcome>>();
  private readonly drawOffers = new Map<string, Promise<{ accepted: boolean }>>();
  private readonly decisionGeneration = new Map<string, number>();
  private readonly engineAnalysisHolds = new Set<string>();

  constructor(deps: GameServiceDeps) {
    this.db = deps.db;
    this.time = deps.time;
    this.ids = deps.ids;
    this.drawRules = deps.drawRules;
    this.engine = deps.engine;
    this.drawOfferAnalysis = deps.drawOfferAnalysis;
    this.coach = deps.coach;
    this.onGameCompleted = deps.onGameCompleted;
    this.onGameCreated = deps.onGameCreated;
    this.games = new GamesRepo(this.db);
    this.moves = new MovesRepo(this.db);
    this.interruptions = new InterruptionsRepo(this.db);
    this.autopsies = new AutopsiesRepo(this.db);
    this.audit = new AuditLogRepo(this.db);
    this.profile = new PlayerProfileRepo(this.db);
  }

  // ---------------------------------------------------------------- public API

  /** R21.6: a casual branch invalidates any reply already being searched on the old branch.
   * The callback runs under the game lock and must not call another public game method. */
  async withCasualGameLock<T>(gameId: string, fn: () => Promise<T>): Promise<T> {
    return this.serial(async () => {
      const g = await this.requireActive(gameId);
      if (g.source !== 'IN_APP_COACHING' || !(await this.db.get('SELECT game_id FROM casual_play WHERE game_id = ?', [gameId])))
        throw new Error('This action is available only in a casual bot game.');
      this.decisionGeneration.set(gameId, (this.decisionGeneration.get(gameId) ?? 0) + 1);
      this.coachingHold.delete(gameId);
      return fn();
    });
  }

  /** Starts a game. Fails if any game is ACTIVE (also enforced by idx_one_active_game). */
  async createGame(input: CreateGameInput): Promise<CreateGameResult> {
    if (input.casualBotId && (input.mode !== 'COACHING' || !this.onGameCreated))
      throw new Error('A casual bot needs the registered casual game flow.');
    if (input.localPlayerGame && (input.mode !== 'COACHING' || input.casualBotId || !this.onGameCreated))
      throw new Error('A two-player game needs its own registered local game flow.');
    const tc = input.timeControl;
    if (!tc || !(tc.initialSec > 0) || !(tc.incrementSec >= 0) || !Number.isFinite(tc.initialSec) || !Number.isFinite(tc.incrementSec))
      throw new GameServiceError('INVALID_TIME_CONTROL', 'Clocks are always on: initialSec must be > 0 and incrementSec >= 0');
    for (const st of resolveStages(tc)) {
      if (!Number.isInteger(st.afterMove) || st.afterMove < 1 || !(st.addSec > 0) || !Number.isFinite(st.addSec))
        throw new GameServiceError('INVALID_TIME_CONTROL', 'Each time-control stage needs afterMove >= 1 and addSec > 0');
    }
    const pos = positionFromFen(input.startingFen ?? INITIAL_FEN);
    if (pos.isEnd()) throw new GameServiceError('INVALID_FEN', 'Starting position is already finished');
    const startingFen = makeFen(pos.toSetup());
    const source = MODE_TO_SOURCE[input.mode];
    if (!source) throw new GameServiceError('INVALID_FEN', `Unknown mode ${String(input.mode)}`);

    const gameId = await this.serial(async () => {
      await this.ensureRecovered();
      if (await this.games.getActive()) throw new GameServiceError('ACTIVE_GAME_EXISTS', 'A game is already active: finish, resign or claim a draw first');
      const id = this.ids.newId();
      const ms = Math.round(tc.initialSec * 1000);
      try {
        await this.db.transaction(async (tx) => {
          await new GamesRepo(tx).insert({
          id, source, engineProfile: input.engineProfile, engineStrengthCap: input.engineStrengthCap ?? null,
          playerColor: input.playerColor, opponentName: input.opponentName ?? input.engineProfile,
          opponentRating: input.engineStrengthCap ?? null, playerRatingAtStart: input.playerRatingAtStart ?? null,
          timeControl: tc, startingFen, halfmoveClock: pos.halfmoves, startedAt: this.time.nowIso(),
          clock: { whiteMs: ms, blackMs: ms, incrementMs: Math.round(tc.incrementSec * 1000), runningSince: this.time.nowIso() },
          });
          await this.onGameCreated?.(id, input, tx);
        });
      } catch (e) {
        if (isUniqueActiveViolation(e)) throw new GameServiceError('ACTIVE_GAME_EXISTS', 'A game is already active');
        throw e;
      }
      return id;
    });

    let engineReply: MoveView | null = null;
    if (!input.localPlayerGame && toColor(pos.turn) !== input.playerColor) {
      await this.runEngineTurn(gameId, null);
      const first = await this.moves.getByPly(gameId, 1);
      engineReply = first ? toMoveView(first) : null;
    }
    const game = await this.viewOf(gameId);
    return { game, engineReply, engineReplyPending: game.awaitingEngine };
  }

  /**
   * Call on every app start/resume. Restores the exact FEN and clocks. On the first call of a new
   * GameService instance (= process start) a clock left "running" by a killed process is frozen at its
   * last checkpoint and an APP_KILLED interruption is logged (D-17).
   */
  async getActiveGame(): Promise<ActiveGameView | null> {
    const id = await this.serial(async () => {
      await this.ensureRecovered();
      return (await this.games.getActive())?.id ?? null;
    });
    return id ? this.viewOf(id) : null;
  }

  /** App left the foreground: freeze the side-to-move clock and log an interruption. */
  async onAppPause(reason: InterruptionReason = 'BACKGROUNDED'): Promise<ActiveGameView | null> {
    const res = await this.serial(async () => {
      await this.ensureRecovered();
      const g = await this.games.getActive();
      if (!g) return { id: null, completed: null };
      const now = this.time.nowMs();
      const side = this.sideToMove(g);
      if (g.clock.runningSince !== null) {
        const left = clockMs(g.clock, side) - elapsedSince(g.clock.runningSince, now);
        if (left <= 0) { await this.completeOnTime(g, side); return { id: null, completed: g.id }; }
        const c = withSide(g.clock, side, left);
        await this.db.transaction(async (tx) => {
          const interruptions = new InterruptionsRepo(tx);
          await new GamesRepo(tx).updateClock(g.id, c.whiteMs, c.blackMs, null);
          if (!(await interruptions.getOpen(g.id))) await interruptions.open(this.ids.newId(), g.id, this.time.nowIso(), reason);
        });
      } else if (!(await this.interruptions.getOpen(g.id))) {
        await this.interruptions.open(this.ids.newId(), g.id, this.time.nowIso(), reason);
      }
      return { id: g.id, completed: null };
    });
    if (res.completed) await this.fireCompleted(res.completed);
    return res.id ? this.viewOf(res.id) : null;
  }

  /** App returned to the foreground: close open interruptions and restart the side-to-move clock. */
  async onAppResume(): Promise<ActiveGameView | null> {
    const id = await this.serial(async () => {
      await this.ensureRecovered();
      const g = await this.games.getActive();
      if (!g) return null;
      const nowIso = this.time.nowIso();
      await this.db.transaction(async (tx) => {
        await new InterruptionsRepo(tx).closeOpen(g.id, nowIso);
        if (g.clock.runningSince === null && !this.coachingHold.has(g.id) && !this.engineAnalysisHolds.has(g.id))
          await new GamesRepo(tx).updateClock(g.id, g.clock.whiteMs, g.clock.blackMs, nowIso);
      });
      return g.id;
    });
    return id ? this.viewOf(id) : null;
  }

  /** COACHING: the player closed the autopsy overlay ("Resume Live Game"); restart their clock. */
  async resumeAfterCoaching(gameId: string): Promise<ActiveGameView> {
    await this.serial(async () => {
      await this.ensureRecovered();
      const g = await this.requireActive(gameId);
      this.coachingHold.delete(gameId);
      if (g.clock.runningSince === null && !(await this.interruptions.getOpen(gameId)))
        await this.games.updateClock(g.id, g.clock.whiteMs, g.clock.blackMs, this.time.nowIso());
    });
    return this.viewOf(gameId);
  }

  /**
   * Periodic clock checkpoint (call every few seconds while the board is visible). Persists the running
   * clock so a kill refunds at most one interval, and detects flag fall while a side is thinking.
   */
  async heartbeat(): Promise<ActiveGameView | GameEndResult | null> {
    const res = await this.serial(async () => {
      await this.ensureRecovered();
      const g = await this.games.getActive();
      if (!g) return { id: null, completed: null };
      if (g.clock.runningSince === null) return { id: g.id, completed: null };
      const side = this.sideToMove(g);
      const left = clockMs(g.clock, side) - elapsedSince(g.clock.runningSince, this.time.nowMs());
      if (left <= 0) { await this.completeOnTime(g, side); return { id: null, completed: g.id }; }
      const c = withSide(g.clock, side, left);
      await this.games.updateClock(g.id, c.whiteMs, c.blackMs, this.time.nowIso());
      return { id: g.id, completed: null };
    });
    if (res.completed) { await this.fireCompleted(res.completed); return this.endResultOf(res.completed); }
    return res.id ? this.viewOf(res.id) : null;
  }

  /**
   * Commits the player's move (legality-checked, clock deducted from runningSince, written in a transaction),
   * then asks the engine for its reply and commits that the same way. Idempotent on clientMoveId.
   */
  async commitMove(input: CommitMoveInput): Promise<CommitMoveResult> {
    if (!input.clientMoveId) throw new GameServiceError('CLIENT_MOVE_ID_CONFLICT', 'clientMoveId is required');
    const a = await this.serial(async () => {
      await this.ensureRecovered();
      const prev = await this.moves.getByClientMoveId(input.clientMoveId);
      if (prev) {
        if (prev.gameId !== input.gameId) throw new GameServiceError('CLIENT_MOVE_ID_CONFLICT', 'clientMoveId belongs to another game');
        return { duplicate: true as const, move: prev, completed: false };
      }
      const g = await this.requireActive(input.gameId);
      if (await this.isLocalGame(g.id)) throw new Error('Use the two-player board to make this move.');
      // Server-side bridge cap (audit L4): the UI ends the exercise at the cap, but the service itself accepts no move beyond ply 30.
      if (g.source === 'IN_APP_BRIDGE' && ((await this.moves.last(g.id))?.ply ?? 0) >= BRIDGE_CAP_PLIES)
        throw new GameServiceError('BRIDGE_CAP_REACHED', `The Bridge exercise is capped at ${BRIDGE_CAP_PLIES / 2} moves each; end it`);
      const pos = positionFromFen(g.currentFen);
      if (toColor(pos.turn) !== g.playerColor) throw new GameServiceError('NOT_YOUR_TURN', 'It is not your move');
      if (g.clock.runningSince === null) throw new GameServiceError('GAME_PAUSED', 'Game is paused — resume first');
      const resolved = resolveMove(pos, input.uci);
      if (!resolved) throw new GameServiceError('ILLEGAL_MOVE', `Illegal move: ${String(input.uci)}`);
      const out = await this.applyMove(g, pos, resolved, { nowMs: this.time.nowMs(), clientMoveId: input.clientMoveId });
      return { duplicate: false as const, ...out };
    });
    if (a.completed) await this.fireCompleted(input.gameId);

    // Engine reply (also resumes a reply owed after a kill when a duplicate clientMoveId is retried).
    if (a.move) {
      const g = await this.games.getById(input.gameId);
      const last = await this.moves.last(input.gameId);
      if (g && g.status === 'ACTIVE' && last && last.id === a.move.id && this.sideToMove(g) !== g.playerColor) {
        await this.runEngineTurn(input.gameId, last);
      }
    }
    return this.buildCommitResult(input.gameId, a.move ? a.move.ply : null, a.duplicate);
  }

  /** Requests the engine's owed reply (after an engine failure, or after a kill/resume). No-op if not the engine's turn. */
  async continueEngineTurn(gameId: string): Promise<CommitMoveResult> {
    const playerPly = await this.serial(async () => {
      await this.ensureRecovered();
      const g = await this.requireGame(gameId);
      const last = await this.moves.last(gameId);
      return last && last.side === g.playerColor ? last.ply : null;
    });
    const playerMove = playerPly !== null ? await this.moves.getByPly(gameId, playerPly) : null;
    await this.runEngineTurn(gameId, playerMove);
    return this.buildCommitResult(gameId, playerPly, false);
  }

  /** Local two-player moves share the same legality, clock and completion rules as computer games. */
  async commitLocalPly(input: CommitMoveInput): Promise<CommitMoveResult> {
    if (!input.clientMoveId) throw new GameServiceError('CLIENT_MOVE_ID_CONFLICT', 'clientMoveId is required');
    const outcome = await this.serial(async () => {
      await this.ensureRecovered();
      if (!(await this.isLocalGame(input.gameId))) throw new Error('This action is only for a two-player game.');
      const previous = await this.moves.getByClientMoveId(input.clientMoveId);
      if (previous) {
        if (previous.gameId !== input.gameId || previous.uci !== input.uci)
          throw new GameServiceError('CLIENT_MOVE_ID_CONFLICT', 'This move request was already used.');
        return { move: previous, completed: false, duplicate: true };
      }
      const g = await this.requireActive(input.gameId);
      if (g.source !== 'IN_APP_COACHING') throw new Error('This is not a two-player game.');
      if (g.clock.runningSince === null) throw new GameServiceError('GAME_PAUSED', 'Resume the game first.');
      const pos = positionFromFen(g.currentFen), resolved = resolveMove(pos, input.uci);
      if (!resolved) throw new GameServiceError('ILLEGAL_MOVE', 'That move is not legal.');
      return { ...await this.applyMove(g, pos, resolved, { nowMs: this.time.nowMs(), clientMoveId: input.clientMoveId }), duplicate: false };
    });
    if (outcome.completed) await this.fireCompleted(input.gameId);
    return this.buildCommitResult(input.gameId, outcome.move?.ply ?? null, outcome.duplicate);
  }

  async finishLocalGame(gameId: string, outcome: { kind: 'DRAW' } | { kind: 'RESIGN'; side: Color }): Promise<void> {
    await this.serial(async () => {
      await this.ensureRecovered();
      if (!(await this.isLocalGame(gameId))) throw new Error('This action is only for a two-player game.');
      const g = await this.requireActive(gameId);
      if (outcome.kind === 'DRAW') await this.finish(g, '1/2-1/2', 'AGREED_DRAW');
      else if (outcome.kind === 'RESIGN' && (outcome.side === 'WHITE' || outcome.side === 'BLACK'))
        await this.finish(g, outcome.side === 'WHITE' ? '0-1' : '1-0', 'RESIGNATION');
      else throw new Error('Choose a draw or the side that resigns.');
    });
    await this.fireCompleted(gameId);
  }

  /** Offers a draw on the player's running turn in a registered casual game against a local bot. */
  async offerDraw(gameId: string): Promise<{ accepted: boolean }> {
    const pending = this.drawOffers.get(gameId);
    if (pending) return pending;
    const offer = this.resolveDrawOffer(gameId).finally(() => this.drawOffers.delete(gameId));
    this.drawOffers.set(gameId, offer);
    return offer;
  }

  /** Claims a FIFTY_MOVE or THREEFOLD draw; only succeeds when drawRules reports it claimable now. */
  async claimDraw(input: { gameId: string; rule: ClaimableDraw }): Promise<GameEndResult> {
    await this.serial(async () => {
      await this.ensureRecovered();
      const g = await this.requireActive(input.gameId);
      const fens = await this.fensOf(g);
      if (!this.drawRules(fens).claimable.includes(input.rule))
        throw new GameServiceError('DRAW_NOT_CLAIMABLE', `${input.rule} draw cannot be claimed in this position`);
      await this.finish(g, '1/2-1/2', `${input.rule}_CLAIM`);
    });
    await this.fireCompleted(input.gameId);
    return this.endResultOf(input.gameId);
  }

  async resign(gameId: string): Promise<GameEndResult> {
    await this.serial(async () => {
      await this.ensureRecovered();
      const g = await this.requireActive(gameId);
      await this.finish(g, g.playerColor === 'WHITE' ? '0-1' : '1-0', 'RESIGNATION');
    });
    await this.fireCompleted(gameId);
    return this.endResultOf(gameId);
  }

  /** Approved exception: close an accidental start before this player has ever moved, without a rated result. */
  async abortBeforeFirstMove(gameId: string): Promise<GameEndResult> {
    await this.serial(async () => {
      await this.ensureRecovered();
      const g = await this.requireActive(gameId);
      const moves = await this.moves.listByGame(gameId);
      const branched = await this.db.get('SELECT 1 FROM casual_branches WHERE game_id=? LIMIT 1', [gameId]);
      if (!g.source.startsWith('IN_APP_') || moves.some((m) => m.side === g.playerColor) || moves.length > 1 || branched
        || (await this.isLocalGame(gameId) && moves.length > 0))
        throw new GameServiceError('ABORT_NOT_ALLOWED', 'You can abort only before your first move.');
      this.decisionGeneration.set(gameId, (this.decisionGeneration.get(gameId) ?? 0) + 1);
      const side = this.sideToMove(g);
      const remaining = Math.max(0, clockMs(g.clock, side) - elapsedSince(g.clock.runningSince, this.time.nowMs()));
      const clock = withSide(g.clock, side, remaining);
      const pgn = await this.buildPgn(g, moves.map((m) => m.san), '*', 'ABORT_BEFORE_FIRST_MOVE');
      await this.games.complete(gameId, { result: '*', terminationReason: 'ABORT_BEFORE_FIRST_MOVE', completedAt: this.time.nowIso(), pgnFull: pgn, ...clock });
      await this.games.setAnalysisStatus(gameId, 'DONE');
      this.coachingHold.delete(gameId);
    });
    // No completion hook: an abort cannot count as a win/loss, calibration evidence or completed plan work.
    return this.endResultOf(gameId);
  }

  /**
   * Opening-to-Middlegame Bridge (FR-OPEN-10, M-9): the exercise is capped at 15 moves each (30 plies). At the cap the game
   * is completed with NO result ('*', termination BRIDGE_CAP). This is not a takeback: nothing is reversed or removed, only
   * a finished exercise is closed. It refuses for any other mode and before the cap (migration 003 enforces the same in SQL).
   */
  async endBridgeAtCap(gameId: string): Promise<GameEndResult> {
    await this.serial(async () => {
      await this.ensureRecovered();
      const g = await this.requireActive(gameId);
      if (g.source !== 'IN_APP_BRIDGE') throw new GameServiceError('NOT_A_BRIDGE_GAME', 'Only an Opening-to-Middlegame Bridge game ends at a move cap');
      const sans = (await this.moves.listByGame(g.id)).map((m) => m.san);
      if (sans.length < BRIDGE_CAP_PLIES) throw new GameServiceError('BRIDGE_CAP_NOT_REACHED', `The Bridge exercise ends after ${BRIDGE_CAP_PLIES / 2} moves each; keep playing`);
      const side = this.sideToMove(g);
      const left = clockMs(g.clock, side) - elapsedSince(g.clock.runningSince, this.time.nowMs());
      if (left <= 0) { await this.completeOnTime(g, side); return; } // a fallen flag still decides the game
      const c = withSide(g.clock, side, left);
      const pgn = await this.buildPgn(g, sans, '*', 'BRIDGE_CAP');
      await this.games.complete(g.id, { result: '*', terminationReason: 'BRIDGE_CAP', completedAt: this.time.nowIso(), pgnFull: pgn, ...c });
      this.coachingHold.delete(g.id);
    });
    await this.fireCompleted(gameId);
    return this.endResultOf(gameId);
  }

  /** Full game data for post-game review — only for COMPLETED games (FR-RULE-05). */
  async getReview(gameId: string): Promise<GameReview> {
    const g = await this.games.getById(gameId);
    if (!g) throw new GameServiceError('GAME_NOT_FOUND', `Game ${gameId} not found`);
    if (g.status !== 'COMPLETED') throw new GameServiceError('REVIEW_UNAVAILABLE', 'Review is available only after the game is completed');
    const [moves, interruptions, autopsies] = await Promise.all([
      this.moves.listByGame(gameId), this.interruptions.listByGame(gameId), this.autopsies.listByGame(gameId),
    ]);
    return { game: g, mode: modeOf(g.source), moves, interruptions, autopsies };
  }

  // ---------------------------------------------------------------- internals

  /** Serialises state-changing sections of this instance (never call serial() from inside serial()). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** First operation of a new instance: freeze a clock left running by a killed process (D-17). */
  private async ensureRecovered(): Promise<void> {
    if (this.recovered) return;
    const g = await this.games.getActive();
    if (g && g.clock.runningSince !== null) {
      const since = g.clock.runningSince;
      // L-1: the kill happened somewhere in the last checkpoint interval and that time was never charged.
      // Charge the whole interval (capped by the real time that passed) so killing the app cannot refund clock.
      const side = this.sideToMove(g);
      const charge = Math.min(HEARTBEAT_INTERVAL_MS, elapsedSince(since, this.time.nowMs()));
      const c = withSide(g.clock, side, Math.max(0, clockMs(g.clock, side) - charge));
      await this.db.transaction(async (tx) => {
        const interruptions = new InterruptionsRepo(tx);
        await new GamesRepo(tx).updateClock(g.id, c.whiteMs, c.blackMs, null);
        if (!(await interruptions.getOpen(g.id))) await interruptions.open(this.ids.newId(), g.id, since, 'APP_KILLED');
      });
    }
    this.recovered = true;
  }

  private async requireGame(gameId: string): Promise<GameRecord> {
    const g = await this.games.getById(gameId);
    if (!g) throw new GameServiceError('GAME_NOT_FOUND', `Game ${gameId} not found`);
    return g;
  }

  private async requireActive(gameId: string): Promise<GameRecord> {
    const g = await this.requireGame(gameId);
    if (g.status !== 'ACTIVE') throw new GameServiceError('GAME_NOT_ACTIVE', `Game ${gameId} is ${g.status}`);
    return g;
  }

  private sideToMove(g: GameRecord): Color { return g.currentFen.split(' ')[1] === 'b' ? 'BLACK' : 'WHITE'; }

  private async isLocalGame(gameId: string): Promise<boolean> {
    return !!await this.db.get('SELECT 1 FROM local_play WHERE game_id=?', [gameId]);
  }

  private async fensOf(g: GameRecord, moves?: MoveRecord[]): Promise<string[]> {
    const list = moves ?? (await this.moves.listByGame(g.id));
    return [g.startingFen, ...list.map((m) => m.fenAfter)];
  }

  private async resolveDrawOffer(gameId: string): Promise<{ accepted: boolean }> {
    const declined = { accepted: false };
    const analysis = this.drawOfferAnalysis;
    const snapshot = await this.serial(async () => {
      await this.ensureRecovered();
      const g = await this.requireActive(gameId);
      if (g.source !== 'IN_APP_COACHING' || await this.isLocalGame(gameId)
        || !(await this.db.get('SELECT 1 FROM casual_play WHERE game_id = ?', [gameId]))) {
        throw new GameServiceError('DRAW_OFFER_NOT_ALLOWED', 'Only a casual game against a computer supports draw offers.');
      }
      const side = this.sideToMove(g);
      if (side !== g.playerColor) throw new GameServiceError('NOT_YOUR_TURN', 'Offer a draw on your turn.');
      if (g.clock.runningSince === null) throw new GameServiceError('GAME_PAUSED', 'Resume the game before offering a draw.');
      if (clockMs(g.clock, side) <= elapsedSince(g.clock.runningSince, this.time.nowMs())) {
        await this.completeOnTime(g, side);
        return { kind: 'FLAGGED' } as const;
      }
      if (!analysis) return { kind: 'DECLINED' } as const;
      const moves = await this.moves.listByGame(gameId);
      if (moves.length < DRAW_OFFER_MIN_PLIES) return { kind: 'DECLINED' } as const;
      const draw = this.drawRules(await this.fensOf(g, moves));
      const pos = positionFromFen(g.currentFen);
      if (draw.automatic || draw.claimable.length || pos.isCheck()) return { kind: 'DECLINED' } as const;
      const { checks, captures } = tensionCounts(pos);
      if (checks + captures > DRAW_OFFER_MAX_FORCING_MOVES) return { kind: 'DECLINED' } as const;
      return { kind: 'SEARCH', fen: g.currentFen, history: { startingFen: g.startingFen, moves: moves.map((m) => m.uci) },
        generation: this.decisionGeneration.get(gameId) ?? 0 } as const;
    });
    if (snapshot.kind === 'FLAGGED') await this.fireCompleted(gameId);
    if (snapshot.kind !== 'SEARCH' || !analysis) return declined;

    // Search outside the lock. Moves, pause, flag fall and resignation can continue normally.
    const accept = await this.drawOfferAccepted(analysis, snapshot.fen, snapshot.history);
    const outcome = await this.serial(async () => {
      const g = await this.games.getById(gameId);
      if (!g || g.status !== 'ACTIVE' || g.currentFen !== snapshot.fen || (this.decisionGeneration.get(gameId) ?? 0) !== snapshot.generation
        || this.sideToMove(g) !== g.playerColor || g.clock.runningSince === null) return { accepted: false, completed: false };
      if (accept) {
        const accepted = await this.finish(g, '1/2-1/2', 'AGREED_DRAW');
        return { accepted, completed: true };
      }
      if (clockMs(g.clock, g.playerColor) <= elapsedSince(g.clock.runningSince, this.time.nowMs())) {
        await this.completeOnTime(g, g.playerColor);
        return { accepted: false, completed: true };
      }
      return { accepted: false, completed: false };
    });
    if (outcome.completed) await this.fireCompleted(gameId);
    return { accepted: outcome.accepted };
  }

  private async drawOfferAccepted(analysis: AnalysisProvider, fen: string, history: EnginePositionHistory): Promise<boolean> {
    try {
      const result = await analysis.analyse(fen, { ...DRAW_OFFER_SEARCH, history });
      const line = result.lines.find((candidate) => candidate.multipv === 1);
      if (result.fen !== fen || result.engine === 'LICHESS_CLOUD' || !line || line.depth < DRAW_OFFER_MIN_DEPTH
        || line.mate !== null || line.cp === null || !Number.isFinite(line.cp) || Math.abs(line.cp) > DRAW_OFFER_MAX_ABS_CP
        || line.moves.length === 0) return false;
      const position = positionFromFen(fen);
      return line.moves.every((uci) => {
        const resolved = resolveMove(position, uci);
        if (!resolved) return false;
        position.play(resolved.move);
        return true;
      });
    } catch {
      return false; // An unavailable or incomplete search cannot justify accepting an offer.
    }
  }

  /** Applies a legal move for the side to move. Caller holds the serial lock. */
  private async applyMove(g: GameRecord, pos: Chess, resolved: { move: NormalMove; uci: string }, o: ApplyOptions): Promise<ApplyOutcome> {
    const mover = toColor(pos.turn);
    const elapsed = Math.max(0, Math.round(o.elapsedMs ?? elapsedSince(g.clock.runningSince, o.nowMs)));
    const left = clockMs(g.clock, mover) - elapsed;
    if (left <= 0) {
      await this.completeOnTime(g, mover);
      return { move: null, completed: true };
    }
    const san = makeSan(pos, resolved.move);
    const after = pos.clone();
    after.play(resolved.move);
    const fenAfter = makeFen(after.toSetup());
    const prior = await this.moves.listByGame(g.id);
    // Increment from move 1; multi-period stages (e.g. 90/40+30+30) add time after this side's N-th move.
    const moverMoveNo = prior.filter((m) => m.side === mover).length + 1;
    const stageBonusMs = resolveStages(g.timeControl)
      .filter((st) => st.afterMove === moverMoveNo).reduce((n, st) => n + Math.round(st.addSec * 1000), 0);
    const afterIncrement = left + g.clock.incrementMs + stageBonusMs;
    const fens = [...(await this.fensOf(g, prior)), fenAfter];
    const draw = this.drawRules(fens);
    const nowIso = new Date(o.nowMs).toISOString();
    const runningSince = o.freezeAfter || g.clock.runningSince === null ? null : this.time.nowIso();
    const c = withSide(g.clock, mover, afterIncrement);
    const record = {
      id: this.ids.newId(), gameId: g.id, ply: prior.length + 1, side: mover, fenBefore: g.currentFen, fenAfter,
      uci: resolved.uci, san, clientMoveId: o.clientMoveId, clockRemainingMs: afterIncrement, timeSpentMs: elapsed,
      engineName: o.engineImpl ?? null, engineVersion: o.engineVersion ?? null, createdAt: nowIso,
    };
    await this.db.transaction(async (tx) => {
      const games = new GamesRepo(tx);
      await new MovesRepo(tx).insert(record);
      if (draw.automatic) {
        const result = automaticResult(draw.automatic, mover);
        await games.updateLiveState(g.id, {
          currentFen: fenAfter, whiteMs: c.whiteMs, blackMs: c.blackMs, runningSince: null, halfmoveClock: after.halfmoves, engineImpl: o.engineImpl,
        });
        const pgn = await this.buildPgn(g, [...prior.map((m) => m.san), san], result, draw.automatic, new PlayerProfileRepo(tx));
        await games.complete(g.id, {
          result, terminationReason: draw.automatic, completedAt: this.time.nowIso(), pgnFull: pgn, whiteMs: c.whiteMs, blackMs: c.blackMs,
        });
      } else {
        await games.updateLiveState(g.id, {
          currentFen: fenAfter, whiteMs: c.whiteMs, blackMs: c.blackMs, runningSince, halfmoveClock: after.halfmoves, engineImpl: o.engineImpl,
        });
      }
    });
    const stored = await this.moves.getByPly(g.id, record.ply);
    return { move: stored, completed: draw.automatic !== null };
  }

  /** Flag fall: loss on time, unless the opponent has insufficient mating material (draw). */
  private async completeOnTime(g: GameRecord, flagged: Color): Promise<void> {
    const pos = positionFromFen(g.currentFen);
    const opponentCannotMate = pos.hasInsufficientMaterial(toCo(other(flagged)));
    const result: Exclude<GameResult, '*'> = opponentCannotMate ? '1/2-1/2' : flagged === 'WHITE' ? '0-1' : '1-0';
    const reason = opponentCannotMate ? 'TIMEOUT_VS_INSUFFICIENT_MATERIAL' : 'TIME_FORFEIT';
    const c = withSide(g.clock, flagged, 0);
    const sans = (await this.moves.listByGame(g.id)).map((m) => m.san);
    const pgn = await this.buildPgn(g, sans, result, reason);
    await this.games.complete(g.id, { result, terminationReason: reason, completedAt: this.time.nowIso(), pgnFull: pgn, ...c });
    this.coachingHold.delete(g.id);
  }

  /** Ends the game and reports whether the requested result applied. A fallen flag takes precedence. */
  private async finish(g: GameRecord, result: Exclude<GameResult, '*'>, reason: string): Promise<boolean> {
    const side = this.sideToMove(g);
    const left = clockMs(g.clock, side) - elapsedSince(g.clock.runningSince, this.time.nowMs());
    if (left <= 0) { await this.completeOnTime(g, side); return false; }
    const c = withSide(g.clock, side, left);
    const sans = (await this.moves.listByGame(g.id)).map((m) => m.san);
    const pgn = await this.buildPgn(g, sans, result, reason);
    await this.games.complete(g.id, { result, terminationReason: reason, completedAt: this.time.nowIso(), pgnFull: pgn, ...c });
    this.coachingHold.delete(g.id);
    return true;
  }

  /** Engine turn with in-flight de-duplication per game. */
  private runEngineTurn(gameId: string, playerMove: MoveRecord | null): Promise<EngineTurnOutcome> {
    const existing = this.engineTurns.get(gameId);
    if (existing) return existing;
    const p = this.engineTurnImpl(gameId, playerMove).finally(() => { this.engineTurns.delete(gameId); this.engineAnalysisHolds.delete(gameId); });
    this.engineTurns.set(gameId, p);
    return p.then(async (o) => { if (o.completedGameId) await this.fireCompleted(o.completedGameId); return o; });
  }

  private async engineTurnImpl(gameId: string, playerMove: MoveRecord | null): Promise<EngineTurnOutcome> {
    // 1. Snapshot (locked).
    const snap = await this.serial(async () => {
      const g = await this.games.getById(gameId);
      if (!g || g.status !== 'ACTIVE' || this.sideToMove(g) === g.playerColor || await this.isLocalGame(gameId)) return null;
      const moves = await this.moves.listByGame(gameId);
      if (g.source === 'IN_APP_BRIDGE' && moves.length >= BRIDGE_CAP_PLIES) return null; // the engine never plays ply 31 of a Bridge game
      const engineSide = this.sideToMove(g);
      const remainingMs = Math.max(0, clockMs(g.clock, engineSide) - elapsedSince(g.clock.runningSince, this.time.nowMs()));
      return { g, moves, fens: await this.fensOf(g, moves), expectedPly: moves.length + 1, remainingMs, generation: this.decisionGeneration.get(gameId) ?? 0 };
    });
    if (!snap) return { completedGameId: null };
    const mode = modeOf(snap.g.source);

    // 2. Engine decision (unlocked, so pause/heartbeat/resign can interleave).
    let decision: MoveDecision | null = null;
    let engineError: string | null = null;
    try {
      const casual = snap.g.source === 'IN_APP_COACHING' ? await this.db.get<{ bot_id: string }>('SELECT bot_id FROM casual_play WHERE game_id = ?', [gameId]) : undefined;
      decision = await this.engine.chooseMove({
        fen: snap.g.currentFen, profile: snap.g.engineProfile ?? 'LADDER_SPARRING_HUMANLIKE', mode: mode ?? 'SPARRING',
        ...(snap.g.engineStrengthCap !== null ? { strengthCap: snap.g.engineStrengthCap } : {}),
        history: snap.fens, remainingMs: snap.remainingMs,
        ...(casual ? { casualBotId: casual.bot_id } : {}),
      });
    } catch (e) {
      engineError = e instanceof Error ? e.message : String(e);
    }
    const decisionAtMs = this.time.nowMs();

    // 3. Teaching feedback for the player's move (never in tournament modes).
    let autopsy: AutopsyOutput | null = null;
    const wantFeedback = !isTournament(mode) && this.coach && playerMove && playerMove.winProbDrop === null && playerMove.side === snap.g.playerColor
      && !(await this.db.get('SELECT game_id FROM casual_play WHERE game_id = ?', [gameId]));
    if (wantFeedback && playerMove && this.coach) {
      if (decision) await this.serial(async () => {
        const current = await this.games.getById(gameId);
        if (!current || current.status !== 'ACTIVE' || current.currentFen !== snap.g.currentFen || current.clock.runningSince === null) return;
        const side = this.sideToMove(current), remaining = clockMs(current.clock, side) - Math.max(0, decisionAtMs - Date.parse(current.clock.runningSince));
        if (remaining <= 0) return;
        const clock = withSide(current.clock, side, remaining);
        await this.games.updateClock(gameId, clock.whiteMs, clock.blackMs, null);
        this.engineAnalysisHolds.add(gameId);
      });
      try {
        autopsy = await this.coach.autopsy({
          fenBefore: playerMove.fenBefore, playedUci: playerMove.uci, moverColor: playerMove.side,
          history: { startingFen: snap.g.startingFen,moves: snap.moves.filter((move) => move.ply < playerMove.ply).map((move) => move.uci) },
        });
      } catch (e) {
        await this.safeAudit('COACH_AUTOPSY_FAILED', { gameId, ply: playerMove.ply, error: e instanceof Error ? e.message : String(e) });
      }
    }
    const finding = autopsy?.factSheet;
    const flagged = !!finding && !finding.is_near_equal
      && (finding.error_tier === 'BLUNDER' || finding.win_prob_drop >= COACHING_DELTA_W_THRESHOLD);

    // 4. Commit feedback + engine reply (locked).
    return this.serial(async () => {
      const current = await this.games.getById(gameId);
      if (!current || current.status !== 'ACTIVE' || (this.decisionGeneration.get(gameId) ?? 0) !== snap.generation || current.currentFen !== snap.g.currentFen)
        return { completedGameId: null };
      if (autopsy && playerMove) {
        const fs = autopsy.factSheet;
        await this.db.transaction(async (tx) => {
          const autopsies = new AutopsiesRepo(tx);
          await new MovesRepo(tx).setFeedback(playerMove.id, {
            winProbDrop: fs.win_prob_drop, mistakeTier: fs.error_tier ?? null, isNearEqual: !!fs.is_near_equal,
            bestMoveSan: fs.best_move_san ?? null, phase: fs.phase ?? null,
          });
          if ((flagged || (mode === 'COACHING' && fs.is_near_equal && fs.alternative_moves_san.length > 0)) && !(await autopsies.getByMoveId(playerMove.id)))
            await autopsies.insert(this.ids.newId(), playerMove.id, autopsy as AutopsyOutput, this.time.nowIso());
        });
      }
      const g = await this.games.getById(gameId);
      if (!g || g.status !== 'ACTIVE' || this.sideToMove(g) === g.playerColor) return { completedGameId: null };
      if ((this.decisionGeneration.get(gameId) ?? 0) !== snap.generation || g.currentFen !== snap.g.currentFen)
        return { completedGameId: null };
      const count = (await this.moves.listByGame(gameId)).length;
      if (count + 1 !== snap.expectedPly) return { completedGameId: null };
      if (g.source === 'IN_APP_BRIDGE' && count >= BRIDGE_CAP_PLIES) return { completedGameId: null };
      if (!decision) {
        await this.safeAudit('ENGINE_REPLY_FAILED', { gameId, ply: snap.expectedPly, error: engineError });
        return { completedGameId: null };
      }
      const pos = positionFromFen(g.currentFen);
      const resolved = resolveMove(pos, decision.uci);
      if (!resolved) {
        await this.safeAudit('ENGINE_ILLEGAL_MOVE', { gameId, ply: snap.expectedPly, uci: decision.uci, impl: decision.impl });
        return { completedGameId: null };
      }
      if (this.engineAnalysisHolds.has(gameId) && !(await this.interruptions.getOpen(gameId)))
        g.clock.runningSince = this.time.nowIso(); // only the next side's clock resumes; teaching time is never charged
      const elapsedMs = g.clock.runningSince ? Math.max(0, decisionAtMs - Date.parse(g.clock.runningSince)) : 0;
      const freezeAfter = mode === 'COACHING' && flagged;
      const out = await this.applyMove(g, pos, resolved, {
        nowMs: this.time.nowMs(), clientMoveId: null, elapsedMs, engineImpl: decision.impl,
        ...(decision.analysis?.engineVersion ? { engineVersion: decision.analysis.engineVersion } : {}), freezeAfter,
      });
      if (freezeAfter && !out.completed) this.coachingHold.add(gameId);
      return { completedGameId: out.completed ? gameId : null };
    });
  }

  private async buildCommitResult(gameId: string, playerPly: number | null, duplicate: boolean): Promise<CommitMoveResult> {
    const g = await this.requireGame(gameId);
    const mode = modeOf(g.source);
    const moves = await this.moves.listByGame(gameId);
    const playerMove = playerPly !== null ? moves.find((m) => m.ply === playerPly) ?? null : null;
    const replyCandidate = moves.find((m) => m.ply === (playerPly ?? 0) + 1) ?? null;
    const engineReply = replyCandidate && replyCandidate.side !== g.playerColor ? replyCandidate : null;
    const active = g.status === 'ACTIVE';
    const base: CommitResultBase = {
      gameId,
      move: playerMove ? toMoveView(playerMove) : null,
      engineReply: engineReply ? toMoveView(engineReply) : null,
      engineReplyPending: active && this.sideToMove(g) !== g.playerColor && !(await this.isLocalGame(gameId)),
      clock: { ...g.clock },
      status: g.status,
      result: g.result,
      terminationReason: g.terminationReason,
      claimableDraws: active ? this.drawRules(await this.fensOf(g, moves)).claimable : [],
      duplicate,
    };
    if (mode === 'COACHING') {
      const stored = playerMove ? await this.autopsies.getByMoveId(playerMove.id) : null;
      return { ...base, mode, autopsy: stored ? { factSheet: stored.factSheet, rendered: stored.rendered } : null, coachingHold: this.coachingHold.has(gameId) };
    }
    if (mode === 'ENDGAME') {
      let feedback: MoveFeedback | null = null;
      if (playerMove && playerMove.winProbDrop !== null) {
        const stored = await this.autopsies.getByMoveId(playerMove.id);
        feedback = {
          tier: playerMove.mistakeTier, winProbDrop: playerMove.winProbDrop, isNearEqual: playerMove.isNearEqual,
          bestMoveSan: playerMove.bestMoveSan, autopsy: stored ? { factSheet: stored.factSheet, rendered: stored.rendered } : null,
        };
      }
      return { ...base, mode, feedback };
    }
    return { ...base, mode: mode as TournamentCommitResult['mode'] };
  }

  private async viewOf(gameId: string): Promise<ActiveGameView> {
    const g = await this.requireGame(gameId);
    const moves = await this.moves.listByGame(gameId);
    const interruptions = await this.interruptions.listByGame(gameId);
    const active = g.status === 'ACTIVE';
    const side = this.sideToMove(g);
    return {
      gameId: g.id, mode: modeOf(g.source), source: g.source, playerColor: g.playerColor, engineProfile: g.engineProfile,
      engineStrengthCap: g.engineStrengthCap, opponentName: g.opponentName, timeControl: g.timeControl,
      startingFen: g.startingFen, fen: g.currentFen, sideToMove: side,
      moves: moves.map((m) => ({ ply: m.ply, side: m.side, uci: m.uci, san: m.san })),
      clock: { ...g.clock }, paused: g.clock.runningSince === null,
      awaitingEngine: active && side !== g.playerColor && !this.engineTurns.has(gameId) && !(await this.isLocalGame(gameId)),
      coachingHold: this.coachingHold.has(gameId),
      claimableDraws: active ? this.drawRules(await this.fensOf(g, moves)).claimable : [],
      interruptionCount: interruptions.length, startedAt: g.startedAt,
    };
  }

  private async endResultOf(gameId: string): Promise<GameEndResult> {
    const g = await this.requireGame(gameId);
    return { gameId, status: g.status, result: g.result, terminationReason: g.terminationReason, clock: { ...g.clock } };
  }

  private async fireCompleted(gameId: string): Promise<void> {
    this.coachingHold.delete(gameId);
    if (!this.onGameCompleted) return;
    try {
      await this.onGameCompleted(gameId);
    } catch (e) {
      await this.safeAudit('GAME_COMPLETED_HOOK_FAILED', { gameId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  private async safeAudit(event: string, detail: Record<string, unknown>): Promise<void> {
    try { await this.audit.insert(this.ids.newId(), event, detail, this.time.nowIso()); } catch { /* audit must never break play */ }
  }

  private async buildPgn(g: GameRecord, sans: string[], result: string, termination: string, profile: PlayerProfileRepo = this.profile): Promise<string> {
    const player = (await profile.get())?.displayName ?? 'Player';
    const [white, black] = g.playerColor === 'WHITE' ? [player, g.opponentName] : [g.opponentName, player];
    const date = g.startedAt.slice(0, 10).replace(/-/g, '.');
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const headers: Array<[string, string]> = [
      ['Event', `Chess Instinct ${modeOf(g.source) ?? g.source}`], ['Site', 'Chess Instinct (on-device)'], ['Date', date],
      ['White', white], ['Black', black], ['Result', result],
      ['TimeControl', `${g.timeControl.initialSec}+${g.timeControl.incrementSec}`], ['Termination', termination],
    ];
    if (g.startingFen !== INITIAL_FEN) headers.push(['SetUp', '1'], ['FEN', g.startingFen]);
    const parts = g.startingFen.split(' ');
    let fullmove = Number(parts[5] ?? '1') || 1;
    let whiteToMove = parts[1] !== 'b';
    const tokens: string[] = [];
    sans.forEach((san, i) => {
      if (whiteToMove) tokens.push(`${fullmove}.`);
      else if (i === 0) tokens.push(`${fullmove}...`);
      tokens.push(san);
      if (!whiteToMove) fullmove++;
      whiteToMove = !whiteToMove;
    });
    tokens.push(result);
    return `${headers.map(([k, v]) => `[${k} "${esc(v)}"]`).join('\n')}\n\n${tokens.join(' ')}\n`;
  }
}
