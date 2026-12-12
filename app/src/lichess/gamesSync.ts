// Lichess games + ratings sync (FR-LICH-02, BO-10) and OTB PGN import (FR-LICH-05).
// Imported games are inserted COMPLETED with analysis_status PENDING; the returned ids go to the
// background analysis pipeline. Ongoing Lichess games are NEVER imported (Invariant 5).
import { parsePgn } from 'chessops/pgn';
import type { Db, IdSource, TimeSource } from '../shared/platform';
import { cryptoIds, systemTime } from '../shared/platform';
import type { Color, GameSource } from '../shared/types';
import { LICHESS_HOST, LichessHttpError, NotSignedInError, PermanentGameImportError, bearer, parseNdjson, safePath, sha256Hex, withQuery } from './common';
import { replayGame, parseTimeControlHeader, timeSpentMs, type ReplayedGame } from './pgnReplay';
import type { LichessQueue } from './queue';

export const GAMES_EXPORT_URL = (username: string) => `${LICHESS_HOST}/api/games/user/${encodeURIComponent(username)}`;
export const USER_URL = (username: string) => `${LICHESS_HOST}/api/user/${encodeURIComponent(username)}`;

const FINISHED_STATUSES = new Set(['mate', 'resign', 'stalemate', 'timeout', 'draw', 'outoftime', 'cheat', 'variantEnd', 'unknownFinish', 'insufficientMaterialClaim']);
const ONGOING_STATUSES = new Set(['created', 'started']);

export interface LichessGameJson {
  id: string;
  rated?: boolean;
  variant?: string;
  speed?: string;
  createdAt: number;
  lastMoveAt?: number;
  status: string;
  players: Record<'white' | 'black', { user?: { name: string; id: string; title?: string }; rating?: number; aiLevel?: number }>;
  winner?: 'white' | 'black';
  opening?: { eco?: string; name?: string };
  moves?: string;
  clocks?: number[]; // centiseconds remaining after each move
  clock?: { initial: number; increment: number };
  initialFen?: string;
  pgn?: string;
}

export interface GamesSyncDeps {
  queue: LichessQueue;
  db: Db;
  getToken: () => Promise<string | null>;
  time?: TimeSource;
  ids?: IdSource;
}

export interface SyncResult { newGameIds: string[]; skipped: number; errors: string[]; }

interface GameRow {
  source: GameSource; externalId: string | null; playerColor: Color; opponentName: string;
  opponentRating: number | null; playerRating: number | null; initialSec: number; incrementSec: number;
  result: '1-0' | '0-1' | '1/2-1/2' | '*'; termination: string | null; eco: string | null; openingName: string | null;
  pgn: string; startedAt: string; completedAt: string | null; engineProfile: 'HUMAN_OPPONENT' | 'LICHESS_BOT' | null;
}

/** Inserts one game + its moves in a single transaction. Returns false when external_id already exists. */
async function insertGame(db: Db, ids: IdSource, row: GameRow, replay: ReplayedGame, clocksMs: Array<number | null>): Promise<string | null> {
  return db.transaction(async (db) => {
    if (row.externalId) {
      const dup = await db.get('SELECT id FROM games WHERE external_id = ?', [row.externalId]);
      if (dup) return null;
    }
    const gameId = ids.newId();
    const moves = replay.moves.map((m, i) => ({ ...m, clockMs: clocksMs[i] ?? m.clockMs }));
    const spent = timeSpentMs(moves, row.initialSec * 1000, row.incrementSec * 1000);
    const lastClock = (side: Color) => {
      for (let i = moves.length - 1; i >= 0; i--) if (moves[i]!.side === side && moves[i]!.clockMs !== null) return moves[i]!.clockMs!;
      return row.initialSec * 1000;
    };
    await db.run(
      `INSERT INTO games (id, source, external_id, engine_profile, player_color, opponent_name, opponent_rating, player_rating_at_start,
        time_control_initial_sec, time_control_increment_sec, starting_fen, current_fen, white_clock_ms, black_clock_ms,
        status, result, termination_reason, eco_code, opening_name, pgn_full, analysis_status, started_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
      [gameId, row.source, row.externalId, row.engineProfile, row.playerColor, row.opponentName, row.opponentRating, row.playerRating,
        row.initialSec, row.incrementSec, replay.startFen, replay.finalFen, lastClock('WHITE'), lastClock('BLACK'),
        row.result, row.termination, row.eco, row.openingName, row.pgn, row.startedAt, row.completedAt],
    );
    // Ten parameters per move:90 rows stay below SQLite's historical999-parameter limit and bound bridge IPC.
    for (let start = 0; start < moves.length; start += 90) {
      const batch = moves.slice(start, start + 90);
      await db.run(
        `INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san, clock_remaining_ms, time_spent_ms)
         VALUES ${batch.map(() => '(?,?,?,?,?,?,?,?,?,?)').join(',')}`,
        batch.flatMap((m, index) => [ids.newId(), gameId, m.ply, m.side, m.fenBefore, m.fenAfter, m.uci, m.san, m.clockMs, spent[start + index] ?? null]),
      );
    }
    return gameId;
  });
}

function resultOf(g: LichessGameJson): GameRow['result'] {
  if (g.winner === 'white') return '1-0';
  if (g.winner === 'black') return '0-1';
  return FINISHED_STATUSES.has(g.status) ? '1/2-1/2' : '*';
}

/** Builds a PGN for a Lichess JSON game when pgnInJson was not honoured. */
function pgnFromJson(g: LichessGameJson): string {
  const head = [`[Site "${LICHESS_HOST}/${g.id}"]`, `[Result "${resultOf(g)}"]`];
  if (g.initialFen) head.push(`[FEN "${g.initialFen}"]`, '[SetUp "1"]');
  return `${head.join('\n')}\n\n${g.moves ?? ''} ${resultOf(g)}\n`;
}

export class LichessGamesSync {
  private readonly time: TimeSource;
  private readonly ids: IdSource;
  constructor(private readonly deps: GamesSyncDeps) {
    this.time = deps.time ?? systemTime;
    this.ids = deps.ids ?? cryptoIds;
  }

  private async link(): Promise<{ username: string; since: number }> {
    const row = await this.deps.db.get<{ lichess_username: string; last_game_sync_ms: number }>(
      'SELECT lichess_username, last_game_sync_ms FROM lichess_link WHERE id = 1');
    if (!row) throw new NotSignedInError();
    return { username: row.lichess_username, since: row.last_game_sync_ms };
  }

  /** On app open + daily WorkManager job. BACKGROUND priority. */
  async syncGames(opts: { max?: number; pageSize?: number } = {}): Promise<SyncResult> {
    const { username, since } = await this.link();
    const token = await this.deps.getToken();
    if (opts.max !== undefined && (!Number.isInteger(opts.max) || opts.max < 1)) throw new Error('Import count must be a positive whole number');
    if (opts.pageSize !== undefined && (!Number.isInteger(opts.pageSize) || opts.pageSize < 1 || opts.pageSize > 300)) throw new Error('Page size must be a whole number from1 to300');
    const basePage = opts.pageSize ?? 300;
    let remaining = opts.max ?? Infinity;
    let cursor = since;
    const out: SyncResult = { newGameIds: [], skipped: 0, errors: [] };
    while (remaining > 0) {
      // Inclusive boundaries avoid losing other games created at the same millisecond. Allow extra boundary duplicates,
      // with an explicit1000-row memory ceiling rather than ever requesting the whole account history.
      const boundary = cursor > 0 ? Number((await this.deps.db.get<{ count: number }>('SELECT COUNT(*) count FROM games WHERE external_id IS NOT NULL AND started_at=?', [new Date(cursor).toISOString()]))?.count ?? 0) : 0;
      const limit = Math.min(1000, remaining, basePage + boundary);
      const url = withQuery(GAMES_EXPORT_URL(username), { since: cursor > 0 ? cursor : undefined, max: limit, sort: 'dateAsc', clocks: true, opening: true, pgnInJson: true });
      const res = await this.deps.queue.send({ method: 'GET', url, headers: { Accept: 'application/x-ndjson', ...(token ? bearer(token) : {}) }, timeoutMs: 120_000 }, { priority: 'BACKGROUND', timeoutMs: 120_000 });
      if (res.status !== 200) throw new LichessHttpError(res.status, safePath(url));
      const page = parseNdjson<LichessGameJson>(res.body);
      if (page.length > limit) { out.errors.push('The game server exceeded the requested page size'); break; }
      let newest = cursor, retryAt = Infinity;
      for (const g of page) {
        if (!Number.isSafeInteger(g.createdAt) || g.createdAt <= 0) { out.errors.push('A game has an invalid creation date'); retryAt = cursor; continue; }
        newest = Math.max(newest, g.createdAt);
        if (ONGOING_STATUSES.has(g.status)) { retryAt = Math.min(retryAt, g.createdAt); out.skipped++; continue; }
        if (!FINISHED_STATUSES.has(g.status) || (g.variant && g.variant !== 'standard' && g.variant !== 'fromPosition')) { out.skipped++; continue; }
        try {
          const id = await this.importLichessGame(g, username);
          if (id) out.newGameIds.push(id); else out.skipped++;
        } catch (error) { retryAt = Math.min(retryAt, g.createdAt); out.errors.push(`${g.id}: ${(error as Error).message}`); }
      }
      const next = Math.max(cursor, Math.min(newest, retryAt));
      if (next > cursor) await this.deps.db.run('UPDATE lichess_link SET last_game_sync_ms=? WHERE id=1', [next]);
      remaining -= page.length;
      if (page.length < limit || retryAt < Infinity || remaining <= 0) break;
      if (next <= cursor && limit >= 1000) { out.errors.push('Too many games share one date boundary. The import stopped without skipping them.'); break; }
      if (next <= cursor && boundary === 0) { out.errors.push('The game server did not advance the import page'); break; }
      cursor = next;
    }
    return out;
  }

  /**
   * Ingests one Lichess game JSON (e.g. a line staged by the background WorkManager job). Idempotent on the Lichess
   * game id. Ongoing games and non-standard variants are never imported (Invariant 5). Returns the new game id or null.
   */
  async ingestGameJson(json: string | LichessGameJson): Promise<string | null> {
    let g: LichessGameJson;
    try { g = typeof json === 'string' ? JSON.parse(json) as LichessGameJson : json; }
    catch { throw new PermanentGameImportError('Invalid game JSON'); }
    if (!g || typeof g !== 'object' || typeof g.id !== 'string' || !/^[A-Za-z0-9]{8,12}$/.test(g.id) || !Number.isSafeInteger(g.createdAt) || g.createdAt <= 0 || !g.players?.white || !g.players?.black) throw new PermanentGameImportError('Invalid game metadata');
    if (ONGOING_STATUSES.has(g.status) || !FINISHED_STATUSES.has(g.status)) return null;
    if (g.variant && g.variant !== 'standard' && g.variant !== 'fromPosition') return null;
    const { username } = await this.link();
    return this.importLichessGame(g, username);
  }

  private async importLichessGame(g: LichessGameJson, username: string): Promise<string | null> {
    const me = username.toLowerCase();
    const isWhite = g.players.white.user?.id?.toLowerCase() === me || g.players.white.user?.name?.toLowerCase() === me;
    const isBlack = g.players.black.user?.id?.toLowerCase() === me || g.players.black.user?.name?.toLowerCase() === me;
    if (!isWhite && !isBlack) throw new PermanentGameImportError('player not in game');
    const playerColor: Color = isWhite ? 'WHITE' : 'BLACK';
    const opp = isWhite ? g.players.black : g.players.white;
    const mine = isWhite ? g.players.white : g.players.black;
    const pgn = g.pgn ?? pgnFromJson(g);
    let replay: ReplayedGame;
    try { const parsed = parsePgn(pgn)[0]; if (!parsed) throw new Error(); replay = replayGame(parsed); }
    catch { throw new PermanentGameImportError('Invalid or illegal game PGN'); }
    // Prefer [%clk] from the PGN; fall back to the clocks array (centiseconds).
    const clocks = replay.moves.map((m, i) => m.clockMs ?? (g.clocks?.[i] !== undefined ? g.clocks[i]! * 10 : null));
    return insertGame(this.deps.db, this.ids, {
      source: 'LICHESS_IMPORT', externalId: g.id, playerColor,
      opponentName: opp.user?.name ?? (opp.aiLevel ? `Stockfish level ${opp.aiLevel}` : 'Anonymous'),
      opponentRating: opp.rating ?? null, playerRating: mine.rating ?? null,
      initialSec: g.clock?.initial ?? 0, incrementSec: g.clock?.increment ?? 0,
      result: resultOf(g), termination: g.status,
      eco: g.opening?.eco ?? replay.headers.get('ECO') ?? null, openingName: g.opening?.name ?? replay.headers.get('Opening') ?? null,
      pgn, startedAt: new Date(g.createdAt).toISOString(), completedAt: g.lastMoveAt ? new Date(g.lastMoveAt).toISOString() : null,
      engineProfile: opp.user?.title === 'BOT' || opp.aiLevel ? 'LICHESS_BOT' : 'HUMAN_OPPONENT',
    }, replay, clocks);
  }

  /** Public profile ratings → rating_history (rapid/classical/blitz/puzzle). Records only changed values. */
  async syncRatings(): Promise<number> {
    const { username } = await this.link();
    const url = USER_URL(username);
    const res = await this.deps.queue.send({ method: 'GET', url, headers: { Accept: 'application/json' } }, { priority: 'BACKGROUND' });
    if (res.status !== 200) throw new LichessHttpError(res.status, safePath(url));
    const user = JSON.parse(res.body) as { perfs?: Record<string, { rating?: number; games?: number }> };
    const map: Array<[string, string]> = [['rapid', 'LICHESS_RAPID'], ['classical', 'LICHESS_CLASSICAL'], ['blitz', 'LICHESS_BLITZ'], ['puzzle', 'LICHESS_PUZZLE']];
    let n = 0;
    for (const [perf, source] of map) {
      const p = user.perfs?.[perf];
      if (typeof p?.rating !== 'number' || p.games === 0) continue;
      const last = await this.deps.db.get<{ rating: number }>(
        'SELECT rating FROM rating_history WHERE source = ? ORDER BY recorded_at DESC LIMIT 1', [source]);
      if (last && last.rating === p.rating) continue;
      await this.deps.db.run('INSERT INTO rating_history (id, source, rating, recorded_at) VALUES (?, ?, ?, ?)',
        [this.ids.newId(), source, Math.round(p.rating), this.time.nowIso()]);
      n++;
    }
    return n;
  }

  async sync(opts: { max?: number } = {}): Promise<SyncResult & { ratingsRecorded: number }> {
    const games = await this.syncGames(opts);
    let ratingsRecorded = 0;
    try { ratingsRecorded = await this.syncRatings(); } catch (e) { games.errors.push(`ratings: ${(e as Error).message}`); }
    return { ...games, ratingsRecorded };
  }
}

// ------------------------------------------------------------------ opponent scouting download (FR-OPEN-09)
export class UnknownLichessUserError extends Error { constructor(u: string) { super(`No Lichess player named "${u}" was found`); this.name = 'UnknownLichessUserError'; } }

/**
 * Downloads an opponent's recent finished games as PGN through the single global queue (games export endpoint,
 * BRD §5.2). Ongoing games are never requested (the export excludes them by default; Invariant 5).
 */
export async function fetchUserGamesPgn(queue: LichessQueue, username: string, opts: { max?: number; token?: string | null } = {}): Promise<string> {
  const url = withQuery(GAMES_EXPORT_URL(username), { max: opts.max ?? 60, clocks: true, opening: true, ongoing: false, finished: true });
  const res = await queue.send({
    method: 'GET', url, headers: { Accept: 'application/x-chess-pgn', ...(opts.token ? bearer(opts.token) : {}) }, timeoutMs: 90_000,
  }, { priority: 'INTERACTIVE', timeoutMs: 90_000 });
  if (res.status === 404) throw new UnknownLichessUserError(username);
  if (res.status !== 200) throw new LichessHttpError(res.status, safePath(url));
  return res.body;
}

// ------------------------------------------------------------------ OTB PGN import (FR-LICH-05)
export interface ImportPgnOptions {
  /** Name as written in the PGN White/Black headers (case-insensitive). */
  playerName?: string;
  /** Used when the name does not identify the player's side. */
  playerColor?: Color;
}
export interface ImportPgnResult { gameIds: string[]; duplicates: number; errors: Array<{ index: number; message: string }>; }

/**
 * Imports one or many OTB games (file picker, paste, share-to-app). Optional [%clk] comments become
 * clock times. Re-importing the same game is a no-op (content hash in external_id, prefixed "otb:").
 */
export async function importPgn(db: Db, text: string, opts: ImportPgnOptions = {}, deps: { ids?: IdSource; time?: TimeSource } = {}): Promise<ImportPgnResult> {
  const ids = deps.ids ?? cryptoIds;
  const time = deps.time ?? systemTime;
  const out: ImportPgnResult = { gameIds: [], duplicates: 0, errors: [] };
  const games = parsePgn(text);
  for (let index = 0; index < games.length; index++) {
    const g = games[index]!;
    try {
      const replay = replayGame(g);
      if (replay.moves.length === 0) throw new Error('game has no moves');
      const h = replay.headers;
      const white = h.get('White') ?? '?';
      const black = h.get('Black') ?? '?';
      const name = opts.playerName?.trim().toLowerCase();
      let playerColor: Color | undefined;
      if (name && white.toLowerCase() === name) playerColor = 'WHITE';
      else if (name && black.toLowerCase() === name) playerColor = 'BLACK';
      else playerColor = opts.playerColor;
      if (!playerColor) throw new Error('cannot tell which side you played: pass playerName or playerColor');
      const tc = parseTimeControlHeader(h.get('TimeControl'));
      const rating = (k: string) => { const v = Number(h.get(k)); return Number.isFinite(v) && v > 0 ? v : null; };
      const rawResult = h.get('Result');
      if (rawResult !== '1-0' && rawResult !== '0-1' && rawResult !== '1/2-1/2') {
        // M-2 / Invariant 5: a game without a result may still be running (e.g. a live game pasted from Lichess), and an
        // imported game is analysed with the engine. Only finished games (decisive result or draw) are accepted.
        throw new Error('game has no final result (Result "*"): only finished games can be imported');
      }
      const result = rawResult;
      const hashSource = [white, black, h.get('Date') ?? '', h.get('Round') ?? '', replay.startFen, replay.moves.map((m) => m.uci).join(' ')].join('|');
      const externalId = `otb:${(await sha256Hex(hashSource)).slice(0, 32)}`;
      const date = h.get('Date')?.replace(/\./g, '-');
      const startedAt = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T00:00:00.000Z` : time.nowIso();
      const id = await insertGame(db, ids, {
        source: 'OTB_PGN_UPLOAD', externalId, playerColor,
        opponentName: playerColor === 'WHITE' ? black : white,
        opponentRating: rating(playerColor === 'WHITE' ? 'BlackElo' : 'WhiteElo'),
        playerRating: rating(playerColor === 'WHITE' ? 'WhiteElo' : 'BlackElo'),
        initialSec: tc.initialSec, incrementSec: tc.incrementSec, result, termination: h.get('Termination') ?? null,
        eco: h.get('ECO') ?? null, openingName: h.get('Opening') ?? null,
        pgn: reconstructPgnText(text, index, games.length), startedAt, completedAt: startedAt, engineProfile: 'HUMAN_OPPONENT',
      }, replay, replay.moves.map((m) => m.clockMs));
      if (id) out.gameIds.push(id); else out.duplicates++;
    } catch (e) {
      out.errors.push({ index, message: (e as Error).message });
    }
  }
  return out;
}

/** Best-effort slice of the original text for game `index` (keeps the user's comments verbatim). */
function reconstructPgnText(text: string, index: number, total: number): string {
  if (total === 1) return text.trim();
  const starts: number[] = [];
  const re = /^\s*\[Event\s/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) starts.push(m.index);
  if (starts.length !== total) return text.trim();
  return text.slice(starts[index], starts[index + 1] ?? text.length).trim();
}
