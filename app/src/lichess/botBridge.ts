// Bot sparring bridge (FR-LICH-09, Invariant 5): the player's normal Lichess account challenges a
// Lichess BOT account and plays through the Board API. The player's account is never converted to
// a BOT account (the account-upgrade endpoint is not referenced anywhere in app/src). Takebacks are
// never offered or accepted (Invariant 2). All in-app analysis is locked while any game is ongoing.
//
// ENDPOINTS FROM MEMORY — verify against https://lichess.org/api docs in CI:
//   GET  /api/user/{username}                       → { id, username, title: 'BOT' | ... }
//   POST /api/challenge/{username}                  form: rated, clock.limit, clock.increment, color, variant
//   GET  /api/board/game/stream/{gameId}            NDJSON: gameFull, gameState, chatLine, opponentGone
//   POST /api/board/game/{gameId}/move/{uci}
//   POST /api/board/game/{gameId}/resign | /abort
//   GET  /api/account/playing                       → { nowPlaying: [{ gameId, fullId, ... }] }
//
// Lock lifetime (M-3): the analysis lock is NOT lifted by a dropped stream. A drop starts a reconnect loop (backoff);
// each attempt asks /api/account/playing: still playing → reopen the stream (Lichess re-sends gameFull, which resyncs
// the whole game); no longer playing → open it one last time to read the final state; cannot tell (offline, 401, 5xx)
// → keep the lock and try again later. Only a terminal gameState/gameFull, or that confirmation, ends the session.
import type { Db, HttpRequest, LineStream, NdjsonStreamClient } from '../shared/platform';
import { LICHESS_HOST, LichessError, LichessHttpError, NotSignedInError, bearer, formEncode, safePath } from './common';
import { systemScheduler, type LichessQueue, type Scheduler } from './queue';

const USER_URL = (u: string) => `${LICHESS_HOST}/api/user/${encodeURIComponent(u)}`;
export const CHALLENGE_URL = (u: string) => `${LICHESS_HOST}/api/challenge/${encodeURIComponent(u)}`;
export const BOARD_STREAM_URL = (id: string) => `${LICHESS_HOST}/api/board/game/stream/${encodeURIComponent(id)}`;
export const BOARD_MOVE_URL = (id: string, uci: string) => `${LICHESS_HOST}/api/board/game/${encodeURIComponent(id)}/move/${encodeURIComponent(uci)}`;
export const BOARD_RESIGN_URL = (id: string) => `${LICHESS_HOST}/api/board/game/${encodeURIComponent(id)}/resign`;
export const BOARD_ABORT_URL = (id: string) => `${LICHESS_HOST}/api/board/game/${encodeURIComponent(id)}/abort`;
/** Games the signed-in account is playing right now (documented core-API endpoint; used to confirm a game really ended). */
export const ACCOUNT_PLAYING_URL = `${LICHESS_HOST}/api/account/playing`;
/** Reconnect delays after a stream drop (the last one repeats). PROPOSED values. */
export const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [1000, 2000, 5000, 10_000, 30_000];

export class BotBridgeDisabledError extends LichessError { constructor() { super('Bot sparring is switched off in Settings'); } }
export class MissingScopeError extends LichessError { constructor(scope: string) { super(`Sign in again with bot sparring enabled (missing ${scope})`); } }
export class NotABotError extends LichessError { constructor(u: string) { super(`${u} is not a Lichess BOT account; only bots can be challenged from the app`); } }
export class LiveGameAnalysisBlockedError extends LichessError {
  constructor(reason: string) { super(`Analysis is locked: ${reason}`); }
}

// ------------------------------------------------------------------ streaming port
/**
 * Long-lived NDJSON GET. The shared HttpClient returns whole bodies only, so ANDROID provides a native
 * streaming implementation. Game streams are exempt from the single-flight queue (they stay open for
 * the whole game); every other bridge call (moves, challenge, resign) goes through the queue.
 */
export type { LineStream, NdjsonStreamClient };

// ------------------------------------------------------------------ live-game guard
export interface LiveGameContext {
  /** True unless the opponent is a verified Lichess BOT. Unknown ⇒ true (fail closed). */
  isLiveHumanGame: boolean;
  ongoing: boolean;
}
const registry = new Set<LiveGameContext>();

/**
 * Used by the UI and analysis entry points before showing ANY engine output.
 * Throws for an ongoing game (bot games: FR-LICH-09 lock; human games: Invariant 5) and whenever a
 * live human game is registered as ongoing.
 */
export function assertNoAnalysisForLiveHumanGames(ctx?: LiveGameContext | null): void {
  if (ctx?.ongoing) throw new LiveGameAnalysisBlockedError(ctx.isLiveHumanGame ? 'live game against a human' : 'bot game in progress');
  for (const s of registry) {
    if (s.ongoing && s.isLiveHumanGame) throw new LiveGameAnalysisBlockedError('live game against a human');
  }
}
/** True while any Lichess game started through the bridge is still in progress. */
export function hasOngoingLichessGame(): boolean {
  for (const s of registry) if (s.ongoing) return true;
  return false;
}

// ------------------------------------------------------------------ account-wide live-game probe (Invariant 5)
export type NowPlayingResult =
  | { kind: 'playing'; gameIds: string[] }
  | { kind: 'clear' }
  /** No token (signed out, discarded or revoked): the app cannot know. */
  | { kind: 'signedOut' }
  /** Signed in but Lichess did not answer usefully (rate limit, 5xx, timeout, malformed body). */
  | { kind: 'unknown' };

/**
 * Asks Lichess which games the signed-in account is playing right now (GET /api/account/playing, one queued request).
 * Used before any engine output: a game in progress ANYWHERE on the account (Lichess app, website, another device) locks
 * analysis. Never blocks behind a rate-limit pause: trySend resolves null after `timeoutMs`.
 * RESIDUAL RISK (documented, accepted): offline, or signed out, the app cannot know whether a live game is running
 * elsewhere; the fair-play rule then rests on the player.
 */
export async function fetchNowPlaying(queue: LichessQueue, getToken: () => Promise<string | null>, timeoutMs = 8000): Promise<NowPlayingResult> {
  let token: string | null;
  try { token = await getToken(); } catch { return { kind: 'unknown' }; }
  if (!token) return { kind: 'signedOut' };
  try {
    const res = await queue.trySend({ method: 'GET', url: ACCOUNT_PLAYING_URL, headers: { ...bearer(token), Accept: 'application/json' } }, { priority: 'INTERACTIVE', timeoutMs });
    if (!res) return { kind: 'unknown' };
    if (res.status === 401) return { kind: 'signedOut' };
    if (res.status !== 200) return { kind: 'unknown' };
    const body = JSON.parse(res.body) as { nowPlaying?: Array<{ gameId?: string; fullId?: string }> };
    if (!Array.isArray(body.nowPlaying)) return { kind: 'unknown' };
    return body.nowPlaying.length === 0 ? { kind: 'clear' } : { kind: 'playing', gameIds: body.nowPlaying.map((g) => g.gameId ?? g.fullId ?? '?') };
  } catch {
    return { kind: 'unknown' };
  }
}

// ------------------------------------------------------------------ session
export interface BoardPlayer { id?: string; name?: string; title?: string | null; rating?: number; aiLevel?: number; }
export interface BotGameState {
  moves: string[];
  wtimeMs: number;
  btimeMs: number;
  status: string;
  winner?: 'white' | 'black';
}
export interface BotGameHandlers {
  /** Opponent's moves arrive here; the caller persists them (DATA) before rendering. */
  onState?: (s: BotGameState, session: BotGameSession) => void;
  onEnd?: (s: BotGameState, session: BotGameSession) => void;
  onError?: (e: Error, session: BotGameSession) => void;
  /** The stream dropped (RECONNECTING) or came back (OPEN). The game, and its analysis lock, carry on either way. */
  onConnection?: (c: BotConnection, session: BotGameSession) => void;
}

export type BotConnection = 'OPEN' | 'RECONNECTING' | 'CLOSED';

export class BotGameSession implements LiveGameContext {
  isLiveHumanGame = true;
  ongoing = true;
  myColor: 'white' | 'black' | null = null;
  opponent: BoardPlayer | null = null;
  lastState: BotGameState | null = null;
  stream: LineStream | null = null;
  /** OPEN while a stream is attached; RECONNECTING while the loop below runs; CLOSED once the session ended. */
  connection: BotConnection = 'OPEN';
  /** Reconnect attempts since the last message from Lichess. */
  reconnects = 0;
  /** /api/account/playing said the game is over (the final state is then read from one last stream open). */
  confirmedEnded = false;
  /** The game turned out not to be against a BOT: it is never played or shown, and the lock holds until Lichess confirms it ended. */
  foreign = false;
  /** @internal reconnect timer handle */
  timer: unknown = null;
  constructor(readonly gameId: string) {}
  /** FR-LICH-09: always true while ongoing, for bot games too. */
  get analysisLocked(): boolean { return this.ongoing; }
}

export interface BotBridgeDeps {
  queue: LichessQueue;
  stream: NdjsonStreamClient;
  db: Db;
  getToken: () => Promise<string | null>;
  /** Settings switch; board:play/challenge:write are only requested when this is on. */
  enabled: boolean;
  /** Timer source for reconnect backoff (tests pass the FakeClock). */
  scheduler?: Scheduler;
  reconnectBackoffMs?: readonly number[];
}

export interface ChallengeOptions {
  initialSec: number; incrementSec: number; color?: 'white' | 'black' | 'random';
  /** After bot verification and before enqueue. The caller persists its intent here. */
  beforeSend?: () => Promise<void>;
  /** Final policy check at the actual request boundary, after queue delays. */
  beforeDispatch?: () => void;
}

export class BotBridge {
  private readonly sessions = new Set<BotGameSession>();
  private disposed = false;
  constructor(private readonly deps: BotBridgeDeps) {}

  /**
   * Is `gameId` still among the games the account is playing? true / false, or null when that cannot be established
   * (offline, signed out, rate limited, server error): the caller must then keep the lock.
   */
  async stillPlaying(gameId: string): Promise<boolean | null> {
    try {
      const token = await this.deps.getToken();
      if (!token) return null;
      const res = await this.deps.queue.send({ method: 'GET', url: ACCOUNT_PLAYING_URL, headers: { ...bearer(token), Accept: 'application/json' } }, { priority: 'INTERACTIVE' });
      if (res.status !== 200) return null;
      const body = JSON.parse(res.body) as { nowPlaying?: Array<{ gameId?: string; fullId?: string }> };
      if (!Array.isArray(body.nowPlaying)) return null;
      return body.nowPlaying.some((g) => g.gameId === gameId || (typeof g.fullId === 'string' && g.fullId.startsWith(gameId)));
    } catch {
      return null;
    }
  }

  /** App teardown: stops every reconnect timer and closes every stream. The sessions stop counting as live games. */
  dispose(): void {
    this.disposed = true;
    for (const s of this.sessions) {
      if (s.timer !== null) { (this.deps.scheduler ?? systemScheduler).clearTimeout(s.timer); s.timer = null; }
      s.connection = 'CLOSED';
      try { s.stream?.close(); } catch { /* already closed */ }
      registry.delete(s);
    }
    this.sessions.clear();
  }

  private async auth(): Promise<{ token: string; username: string }> {
    if (!this.deps.enabled) throw new BotBridgeDisabledError();
    const token = await this.deps.getToken();
    const link = await this.deps.db.get<{ lichess_username: string; scopes: string }>('SELECT lichess_username, scopes FROM lichess_link WHERE id = 1');
    if (!token || !link) throw new NotSignedInError();
    const scopes = JSON.parse(link.scopes) as string[];
    for (const s of ['board:play', 'challenge:write']) if (!scopes.includes(s)) throw new MissingScopeError(s);
    return { token, username: link.lichess_username };
  }

  /** Refuses anything that is not a Lichess BOT account. */
  async verifyBot(username: string): Promise<BoardPlayer> {
    const url = USER_URL(username);
    const res = await this.deps.queue.send({ method: 'GET', url, headers: { Accept: 'application/json' } }, { priority: 'INTERACTIVE' });
    if (res.status === 404) throw new NotABotError(username);
    if (res.status !== 200) throw new LichessHttpError(res.status, safePath(url));
    const user = JSON.parse(res.body) as { id?: string; username?: string; title?: string; disabled?: boolean };
    if (user.title !== 'BOT' || user.disabled) throw new NotABotError(username);
    return { id: user.id, name: user.username, title: user.title };
  }

  /** Casual challenge to a verified bot. Returns the challenge id (= game id once accepted). */
  async challengeBot(username: string, opts: ChallengeOptions): Promise<{ challengeId: string; bot: BoardPlayer }> {
    const { token } = await this.auth();
    const bot = await this.verifyBot(username);
    const url = CHALLENGE_URL(username);
    await opts.beforeSend?.();
    const res = await this.deps.queue.send({
      method: 'POST', url,
      headers: { ...bearer(token), 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: formEncode({
        rated: false, 'clock.limit': opts.initialSec, 'clock.increment': opts.incrementSec,
        color: opts.color ?? 'random', variant: 'standard',
      }),
    }, { priority: 'INTERACTIVE', beforeDispatch: opts.beforeDispatch });
    if (res.status !== 200 && res.status !== 201) throw new LichessHttpError(res.status, safePath(url));
    const json = JSON.parse(res.body) as { id?: string; challenge?: { id: string } };
    const challengeId = json.challenge?.id ?? json.id;
    if (!challengeId) throw new LichessError('Lichess did not return a challenge id');
    return { challengeId, bot };
  }

  /**
   * Opens the Board API game stream. The session stays "live human" until gameFull proves a BOT opponent. Also used to
   * resume a persisted game after an app restart: the stream's first gameFull restores the whole state, and the
   * session holds the analysis lock from the moment it is created.
   */
  async startGame(gameId: string, handlers: BotGameHandlers = {}): Promise<BotGameSession> {
    const { token, username } = await this.auth();
    const scheduler = this.deps.scheduler ?? systemScheduler;
    const backoff = this.deps.reconnectBackoffMs?.length ? this.deps.reconnectBackoffMs : DEFAULT_RECONNECT_BACKOFF_MS;
    const session = new BotGameSession(gameId);
    registry.add(session);
    this.sessions.add(session);
    const me = username.toLowerCase();
    const unknownFinish = (): BotGameState => session.lastState ?? { moves: [], wtimeMs: 0, btimeMs: 0, status: 'unknownFinish' };
    const end = (s: BotGameState) => {
      if (!session.ongoing) return;
      session.ongoing = false;
      session.connection = 'CLOSED';
      if (session.timer !== null) { scheduler.clearTimeout(session.timer); session.timer = null; }
      registry.delete(session);
      this.sessions.delete(session);
      session.stream?.close();
      handlers.onEnd?.(s, session);
    };
    const toState = (raw: { moves?: string; wtime?: number; btime?: number; status?: string; winner?: 'white' | 'black' }): BotGameState => ({
      moves: (raw.moves ?? '').split(' ').filter(Boolean), wtimeMs: raw.wtime ?? 0, btimeMs: raw.btime ?? 0,
      status: raw.status ?? 'started', winner: raw.winner,
    });
    const heard = () => {
      session.reconnects = 0;
      if (session.connection !== 'OPEN' && session.ongoing) { session.connection = 'OPEN'; handlers.onConnection?.('OPEN', session); }
    };
    const onLine = (line: string) => {
      if (!line.trim()) return; // keep-alive
      if (session.foreign) return; // never read a game that is not against a BOT
      let ev: { type?: string; white?: BoardPlayer; black?: BoardPlayer; state?: Record<string, unknown> } & Record<string, unknown>;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'gameFull') {
        heard();
        const white = ev.white ?? {}; const black = ev.black ?? {};
        session.myColor = white.id?.toLowerCase() === me ? 'white' : black.id?.toLowerCase() === me ? 'black' : null;
        session.opponent = session.myColor === 'white' ? black : session.myColor === 'black' ? white : null;
        if (!session.myColor || session.opponent?.title !== 'BOT') {
          // Never continue a game that is not against a BOT (Invariant 5): try to abort, stop reading it, and KEEP THE
          // LOCK. A sent abort is not proof the game ended (Lichess may refuse it after a few moves), so the session only
          // ends once /api/account/playing confirms the game is gone (M-3 audit).
          session.isLiveHumanGame = true;
          session.foreign = true;
          void this.deps.queue.trySend({ method: 'POST', url: BOARD_ABORT_URL(gameId), headers: bearer(token) });
          handlers.onError?.(new NotABotError(session.opponent?.name ?? 'opponent'), session);
          try { session.stream?.close(); } catch { /* already closed */ }
          scheduleForeignCheck();
          return;
        }
        session.isLiveHumanGame = false;
        const st = toState(ev.state as never);
        session.lastState = st;
        handlers.onState?.(st, session);
        if (st.status !== 'started' && st.status !== 'created') end(st);
      } else if (ev.type === 'gameState') {
        if (session.isLiveHumanGame) return; // ignore anything before a verified gameFull
        heard();
        const st = toState(ev as never);
        session.lastState = st;
        handlers.onState?.(st, session);
        if (st.status !== 'started' && st.status !== 'created') end(st);
      }
    };

    const openStream = (bearerToken: string) => {
      if (!session.ongoing || this.disposed) return;
      const ls = this.deps.stream.open(
        { method: 'GET', url: BOARD_STREAM_URL(gameId), headers: { ...bearer(bearerToken), Accept: 'application/x-ndjson' } }, onLine);
      session.stream = ls;
      ls.done.then(() => onDrop(ls, null), (e: unknown) => onDrop(ls, e instanceof Error ? e : new LichessError('stream failed')));
    };
    const onDrop = (ls: LineStream, err: Error | null) => {
      if (!session.ongoing || session.stream !== ls) return; // already ended, or a newer stream replaced this one
      if (session.foreign) return; // the foreign-game poll below owns the lock
      if (session.confirmedEnded) { end(unknownFinish()); return; } // the last read of a finished game closed: use what we have
      if (err) handlers.onError?.(err, session);
      scheduleReconnect();
    };
    const scheduleReconnect = () => {
      if (!session.ongoing || session.timer !== null || this.disposed) return;
      if (session.connection !== 'RECONNECTING') { session.connection = 'RECONNECTING'; handlers.onConnection?.('RECONNECTING', session); }
      const delay = backoff[Math.min(session.reconnects, backoff.length - 1)]!;
      session.reconnects++;
      session.timer = scheduler.setTimeout(() => { session.timer = null; void reconnect(); }, delay);
    };
    const reconnect = async () => {
      if (!session.ongoing || this.disposed) return;
      const playing = await this.stillPlaying(gameId);
      if (!session.ongoing || this.disposed) return;
      if (playing === null) { scheduleReconnect(); return; } // cannot confirm: the lock stays
      if (playing === false) session.confirmedEnded = true;
      const t = (await this.deps.getToken().catch(() => null)) ?? token;
      openStream(t);
    };

    /** A game that is not against a BOT: poll until Lichess says it is no longer being played; only then lift the lock. */
    const scheduleForeignCheck = () => {
      if (!session.ongoing || session.timer !== null || this.disposed) return;
      const delay = backoff[Math.min(session.reconnects, backoff.length - 1)]!;
      session.reconnects++;
      session.timer = scheduler.setTimeout(() => { session.timer = null; void foreignCheck(); }, delay);
    };
    const foreignCheck = async () => {
      if (!session.ongoing || this.disposed) return;
      const playing = await this.stillPlaying(gameId);
      if (!session.ongoing || this.disposed) return;
      if (playing === false) { end({ moves: [], wtimeMs: 0, btimeMs: 0, status: 'aborted' }); return; }
      if (playing === true) {
        const t = (await this.deps.getToken().catch(() => null)) ?? token;
        void this.deps.queue.trySend({ method: 'POST', url: BOARD_ABORT_URL(gameId), headers: bearer(t) });
      }
      scheduleForeignCheck(); // still playing, or cannot tell: the lock stays
    };

    openStream(token);
    return session;
  }

  /**
   * Sends the player's move. `persist` MUST commit the move to SQLite (transaction) first —
   * Invariant 2: committed before the reply is requested. No takeback path exists.
   */
  async sendMove(session: BotGameSession, uci: string, persist: () => Promise<void>): Promise<void> {
    if (!session.ongoing || session.isLiveHumanGame) throw new LichessError('No bot game in progress');
    if (session.connection !== 'OPEN') throw new LichessError('Reconnecting to Lichess: try again in a moment');
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) throw new LichessError('Invalid move');
    const { token } = await this.auth();
    await persist();
    const url = BOARD_MOVE_URL(session.gameId, uci);
    const res = await this.deps.queue.send({ method: 'POST', url, headers: bearer(token) }, { priority: 'INTERACTIVE' });
    if (res.status !== 200) throw new LichessHttpError(res.status, safePath(url));
  }

  async resign(session: BotGameSession): Promise<void> {
    const { token } = await this.auth();
    const url = BOARD_RESIGN_URL(session.gameId);
    const res = await this.deps.queue.send({ method: 'POST', url, headers: bearer(token) }, { priority: 'INTERACTIVE' });
    if (res.status !== 200) throw new LichessHttpError(res.status, safePath(url));
  }
}
