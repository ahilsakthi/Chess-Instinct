import { LichessQueue } from '../../src/lichess/queue';
import { LichessGamesSync, importPgn } from '../../src/lichess/gamesSync';
import { NotSignedInError } from '../../src/lichess/common';
import { freshDb } from '../shared/testDb';
import { FakeClock, MockHttp, json, seqIds } from './helpers';

const ME = { user: { id: 'ahil', name: 'Ahil' }, rating: 1608 };
const OPP = { user: { id: 'rival', name: 'Rival' }, rating: 1650 };

function lichessGame(id: string, createdAt: number, extra: Record<string, unknown> = {}) {
  return {
    id, rated: true, variant: 'standard', speed: 'rapid', createdAt, lastMoveAt: createdAt + 600_000, status: 'mate', winner: 'white',
    players: { white: ME, black: OPP }, opening: { eco: 'C50', name: 'Italian Game' }, clock: { initial: 600, increment: 5, totalTime: 800 },
    moves: 'e4 e5 Nf3 Nc6 Bc4 Nf6 O-O',
    clocks: [60000, 60000, 59000, 58800, 58000, 57000, 56000],
    pgn: [
      `[Event "Rated rapid game"]`, `[Site "https://lichess.org/${id}"]`, '[White "Ahil"]', '[Black "Rival"]', '[Result "1-0"]',
      '[TimeControl "600+5"]', '[ECO "C50"]', '', '1. e4 { [%eval 0.2] [%clk 0:10:00] } 1... e5 { [%clk 0:10:00] } 2. Nf3 { [%clk 0:09:55] }',
      '2... Nc6 { [%clk 0:09:50] } 3. Bc4 { [%clk 0:09:47] } 3... Nf6 { [%clk 0:09:30] } 4. O-O { [%clk 0:09:40.5] } 1-0', '',
    ].join('\n'),
    ...extra,
  };
}

async function setup(link = true) {
  const clock = new FakeClock();
  const db = await freshDb();
  const http = new MockHttp();
  const queue = new LichessQueue({ http, time: clock, scheduler: clock });
  if (link) await db.run("INSERT INTO lichess_link (id, lichess_username, scopes) VALUES (1, 'Ahil', '[]')");
  const sync = new LichessGamesSync({ queue, db, getToken: async () => 'tok', time: clock, ids: seqIds('x') });
  return { clock, db, http, queue, sync };
}

describe('Lichess games sync (FR-LICH-02)', () => {
  test('requests NDJSON with the documented params and parses games, moves, %clk clocks and opening', async () => {
    const { db, http, sync, clock } = await setup();
    const t = clock.nowMs() - 86_400_000;
    http.on('https://lichess.org/api/games/user/Ahil', { status: 200, headers: {}, body: `${JSON.stringify(lichessGame('abcd1234', t))}\n\n` });
    const r = await sync.syncGames();
    expect(r.errors).toEqual([]);
    expect(r.newGameIds).toHaveLength(1);
    const req = http.calls[0]!;
    expect(req.headers!.Accept).toBe('application/x-ndjson');
    const q = new URL(req.url).searchParams;
    for (const k of ['clocks', 'opening', 'pgnInJson']) expect(q.get(k)).toBe('true');
    expect(q.get('evals')).toBeNull();
    expect(q.get('since')).toBeNull(); // first sync

    const g = await db.get<Record<string, unknown>>('SELECT * FROM games WHERE id = ?', [r.newGameIds[0]]);
    expect(g).toMatchObject({
      source: 'LICHESS_IMPORT', external_id: 'abcd1234', player_color: 'WHITE', opponent_name: 'Rival', opponent_rating: 1650,
      player_rating_at_start: 1608, time_control_initial_sec: 600, time_control_increment_sec: 5, status: 'COMPLETED', result: '1-0',
      eco_code: 'C50', opening_name: 'Italian Game', analysis_status: 'PENDING', engine_profile: 'HUMAN_OPPONENT', termination_reason: 'mate',
    });
    const moves = await db.all<{ ply: number; side: string; san: string; uci: string; clock_remaining_ms: number; time_spent_ms: number; fen_after: string }>(
      'SELECT * FROM game_moves WHERE game_id = ? ORDER BY ply', [r.newGameIds[0]]);
    expect(moves).toHaveLength(7);
    expect(moves[0]).toMatchObject({ ply: 1, side: 'WHITE', san: 'e4', uci: 'e2e4', clock_remaining_ms: 600_000, time_spent_ms: 5000 });
    expect(moves[2]).toMatchObject({ san: 'Nf3', uci: 'g1f3', clock_remaining_ms: 595_000, time_spent_ms: 10_000 });
    expect(moves[6]).toMatchObject({ san: 'O-O', uci: 'e1g1', clock_remaining_ms: 580_500 });
    expect(moves[1]!.fen_after).toBe('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2');
    const link = await db.get<{ last_game_sync_ms: number }>('SELECT last_game_sync_ms FROM lichess_link');
    expect(link!.last_game_sync_ms).toBe(t); // Inclusive boundary: do not skip games sharing its timestamp.
  });

  test('pages history in bounded ascending requests and includes timestamp ties at the boundary', async () => {
    const { db, http, sync, clock } = await setup(); const t = clock.nowMs() - 1000;
    const all = [lichessGame('page0001', t), lichessGame('page0002', t + 1), lichessGame('page0003', t + 1), lichessGame('page0004', t + 2)];
    http.on('https://lichess.org/api/games/user/', (request) => {
      const query = new URL(request.url).searchParams;
      expect(query.get('sort')).toBe('dateAsc');
      const max = Number(query.get('max')); expect(max).toBeGreaterThan(0); expect(max).toBeLessThanOrEqual(1000);
      const since = Number(query.get('since') ?? 0);
      return { status: 200, headers: {}, body: all.filter((game) => game.createdAt >= since).slice(0, max).map((game) => JSON.stringify(game)).join('\n') };
    });
    const result = await sync.syncGames({ pageSize: 2 });
    expect(result.newGameIds).toHaveLength(4);
    expect(result.errors).toEqual([]);
    expect(http.calls.length).toBeGreaterThan(1);
    expect(await db.get('SELECT COUNT(*) count FROM games')).toEqual({ count: 4 });
  });

  test('never advances the durable cursor past a failed game', async () => {
    const { db, http, sync, clock } = await setup(); const t = clock.nowMs() - 1000;
    http.on('https://lichess.org/api/games/user/', { status: 200, headers: {}, body: [lichessGame('bad00001', t, { pgn: '[Result "1-0"]\n\n1. e5 1-0' }), lichessGame('good0001', t + 1)].map((game) => JSON.stringify(game)).join('\n') });
    const result = await sync.syncGames();
    expect(result.errors).toHaveLength(1);
    expect((await db.get<{ last_game_sync_ms: number }>('SELECT last_game_sync_ms FROM lichess_link'))!.last_game_sync_ms).toBeLessThanOrEqual(t);
  });

  test('dedupes by external_id, never imports ongoing games, resumes before the ongoing one', async () => {
    const { db, http, sync, clock } = await setup();
    const t = clock.nowMs() - 10 * 86_400_000;
    const body = [
      lichessGame('done0001', t),
      lichessGame('live0001', t + 1000, { status: 'started', winner: undefined }),
      lichessGame('done0002', t + 2000, { players: { white: OPP, black: ME }, winner: 'white' }),
      lichessGame('aborted1', t + 3000, { status: 'aborted', winner: undefined, moves: '', pgn: undefined }),
    ].map((g) => JSON.stringify(g)).join('\n');
    http.on('https://lichess.org/api/games/user/', { status: 200, headers: {}, body });
    const r1 = await sync.syncGames();
    expect(r1.newGameIds).toHaveLength(2);
    expect(r1.skipped).toBe(2);
    expect(await db.get("SELECT 1 FROM games WHERE external_id = 'live0001'")).toBeUndefined();
    const black = await db.get<{ player_color: string; result: string }>("SELECT player_color, result FROM games WHERE external_id = 'done0002'");
    expect(black).toEqual({ player_color: 'BLACK', result: '1-0' });
    expect((await db.get<{ last_game_sync_ms: number }>('SELECT last_game_sync_ms FROM lichess_link'))!.last_game_sync_ms).toBe(t + 1000);

    const r2 = await sync.syncGames();
    expect(r2.newGameIds).toHaveLength(0);
    expect(new URL(http.calls[1]!.url).searchParams.get('since')).toBe(String(t + 1000));
    expect((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM games'))!.n).toBe(2);
  });

  test('falls back to the clocks array (centiseconds) when the PGN has no %clk', async () => {
    const { db, http, sync, clock } = await setup();
    const g = lichessGame('noclk001', clock.nowMs() - 1000, { pgn: undefined });
    http.on('https://lichess.org/api/games/user/', { status: 200, headers: {}, body: JSON.stringify(g) });
    const r = await sync.syncGames();
    const m = await db.all<{ clock_remaining_ms: number }>('SELECT clock_remaining_ms FROM game_moves WHERE game_id = ? ORDER BY ply', [r.newGameIds[0]]);
    expect(m.map((x) => x.clock_remaining_ms)).toEqual([600_000, 600_000, 590_000, 588_000, 580_000, 570_000, 560_000]);
  });

  test('ratings: /api/user → rating_history, only changed values recorded', async () => {
    const { db, http, sync } = await setup();
    http.on('https://lichess.org/api/user/Ahil', json(200, {
      id: 'ahil', perfs: { rapid: { rating: 1608, games: 120 }, classical: { rating: 1700, games: 4 }, blitz: { rating: 1500, games: 30 }, puzzle: { rating: 1900, games: 500 }, bullet: { rating: 1400, games: 3 } },
    }));
    expect(await sync.syncRatings()).toBe(4);
    expect(await sync.syncRatings()).toBe(0);
    const rows = await db.all<{ source: string; rating: number }>('SELECT source, rating FROM rating_history ORDER BY source');
    expect(rows).toEqual([
      { source: 'LICHESS_BLITZ', rating: 1500 }, { source: 'LICHESS_CLASSICAL', rating: 1700 },
      { source: 'LICHESS_PUZZLE', rating: 1900 }, { source: 'LICHESS_RAPID', rating: 1608 },
    ]);
  });

  test('requires a linked account', async () => {
    const { sync } = await setup(false);
    await expect(sync.syncGames()).rejects.toBeInstanceOf(NotSignedInError);
  });
});

describe('OTB PGN import (FR-LICH-05)', () => {
  const PGN = `[Event "Bangalore Open"]
[Date "2026.10.05"]
[Round "3"]
[White "Ahil"]
[Black "Kumar, R"]
[Result "0-1"]
[WhiteElo "1580"]
[BlackElo "1720"]
[TimeControl "5400+30"]

1. d4 {[%clk 1:30:20]} d5 {[%clk 1:30:25]} 2. c4 {[%clk 1:30:30]} e6 {[%clk 1:30:10]} 0-1

[Event "Club night"]
[White "Mehta"]
[Black "ahil"]
[Result "1/2-1/2"]

1. e4 c5 2. Nf3 d6 3. Bb5+ Bd7 1/2-1/2
`;

  test('imports multiple games with optional clocks and player-side detection; re-import is a no-op', async () => {
    const db = await freshDb();
    const clock = new FakeClock();
    const r = await importPgn(db, PGN, { playerName: 'Ahil' }, { ids: seqIds('o'), time: clock });
    expect(r.errors).toEqual([]);
    expect(r.gameIds).toHaveLength(2);
    const games = await db.all<Record<string, unknown>>('SELECT * FROM games ORDER BY started_at DESC');
    const first = games.find((g) => g.opponent_name === 'Kumar, R')!;
    expect(first).toMatchObject({
      source: 'OTB_PGN_UPLOAD', player_color: 'WHITE', result: '0-1', player_rating_at_start: 1580, opponent_rating: 1720,
      time_control_initial_sec: 5400, time_control_increment_sec: 30, started_at: '2026-10-05T00:00:00.000Z', status: 'COMPLETED',
    });
    expect(String(first.external_id)).toMatch(/^otb:[0-9a-f]{32}$/);
    const m1 = await db.all<{ uci: string; clock_remaining_ms: number | null; time_spent_ms: number | null }>(
      'SELECT uci, clock_remaining_ms, time_spent_ms FROM game_moves WHERE game_id = ? ORDER BY ply', [first.id]);
    expect(m1).toEqual([
      { uci: 'd2d4', clock_remaining_ms: 5_420_000, time_spent_ms: 10_000 },
      { uci: 'd7d5', clock_remaining_ms: 5_425_000, time_spent_ms: 5_000 },
      { uci: 'c2c4', clock_remaining_ms: 5_430_000, time_spent_ms: 20_000 },
      { uci: 'e7e6', clock_remaining_ms: 5_410_000, time_spent_ms: 45_000 },
    ]);
    const second = games.find((g) => g.opponent_name === 'Mehta')!;
    expect(second).toMatchObject({ player_color: 'BLACK', result: '1/2-1/2', time_control_initial_sec: 0 });
    const m2 = await db.all<{ clock_remaining_ms: number | null }>('SELECT clock_remaining_ms FROM game_moves WHERE game_id = ?', [second.id]);
    expect(m2).toHaveLength(6);
    expect(m2.every((m) => m.clock_remaining_ms === null)).toBe(true);
    expect(String(second.pgn_full)).toContain('Club night');
    expect(String(second.pgn_full)).not.toContain('Bangalore');

    const again = await importPgn(db, PGN, { playerName: 'Ahil' }, { ids: seqIds('p'), time: clock });
    expect(again).toMatchObject({ gameIds: [], duplicates: 2 });
  });

  test('reports illegal moves and unknown player side per game without aborting the batch', async () => {
    const db = await freshDb();
    const bad = `[White "A"]\n[Black "B"]\n\n1. e4 e5 2. Ke3 *\n\n[White "C"]\n[Black "D"]\n\n1. d4 *\n`;
    const r = await importPgn(db, bad, {}, { ids: seqIds('q') });
    expect(r.gameIds).toHaveLength(0);
    expect(r.errors.map((e) => e.index)).toEqual([0, 1]);
    expect(r.errors[0]!.message).toMatch(/Illegal move/);
    expect(r.errors[1]!.message).toMatch(/which side/);
    // M-2: a game without a result ("*") may still be running, so it is refused even when the side is known.
    const open = await importPgn(db, bad, { playerColor: 'BLACK' }, { ids: seqIds('r') });
    expect(open.gameIds).toHaveLength(0);
    expect(open.errors[1]!.message).toMatch(/no final result/);
    const done = await importPgn(db, bad.replace('1. d4 *', '1. d4 d5 0-1'), { playerColor: 'BLACK' }, { ids: seqIds('s') });
    expect(done.gameIds).toHaveLength(1);
  });

  test('refuses OTB / PGN imports whose Result is "*" or missing (fair play, M-2) and keeps the finished ones', async () => {
    const db = await freshDb();
    const pgn = [
      '[White "Ahil"]\n[Black "Rival"]\n[Result "*"]\n\n1. e4 e5 *',
      '[White "Ahil"]\n[Black "Rival"]\n\n1. e4 e5',
      '[White "Ahil"]\n[Black "Rival"]\n[Result "1/2-1/2"]\n\n1. d4 d5 1/2-1/2',
    ].join('\n\n');
    const r = await importPgn(db, pgn, { playerName: 'Ahil' }, { ids: seqIds('t') });
    expect(r.gameIds).toHaveLength(1);
    expect(r.errors.map((e) => e.index)).toEqual([0, 1]);
    expect(r.errors.every((e) => /no final result/.test(e.message))).toBe(true);
    expect(Number((await db.get<{ c: number }>("SELECT COUNT(*) c FROM games WHERE status = 'ACTIVE'"))!.c)).toBe(0);
  });
});
