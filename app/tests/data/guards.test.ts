// H-1: migration 002 (user_version 2) closes the remaining zero-takeback gaps at the storage layer.
import { dbAtVersion1, freshDb, migrationSql } from '../shared/testDb';
import { migrate, SCHEMA_VERSION } from '../../src/data/migrate';
import { GameService } from '../../src/services/gameService';
import { FakeEngine, FakeTime, fakeDrawRules, seqIds } from './helpers';
import type { Db } from '../../src/shared/platform';

async function setup() {
  const db = await freshDb();
  const time = new FakeTime();
  const svc = new GameService({ db, time, ids: seqIds(), drawRules: fakeDrawRules(), engine: new FakeEngine(time) });
  const { game } = await svc.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 5 } });
  await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'c1' });
  return { db, svc, time, gameId: game.gameId };
}
const game = async (db: Db, id: string) => (await db.get<Record<string, unknown>>('SELECT * FROM games WHERE id = ?', [id]))!;

describe('migration 002', () => {
  it('upgrades a version-1 database in place, keeps its rows, and is now at the current user_version', async () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
    const db = await dbAtVersion1();
    await db.run("INSERT INTO player_profile (id, display_name) VALUES (1, 'Ahil')");
    expect(await db.get('PRAGMA user_version')).toEqual({ user_version: 1 });
    expect(await migrate(db)).toBe(SCHEMA_VERSION);
    expect(await db.get('PRAGMA user_version')).toEqual({ user_version: SCHEMA_VERSION });
    expect(await db.get('SELECT display_name FROM player_profile')).toEqual({ display_name: 'Ahil' });
    expect(await migrate(db)).toBe(SCHEMA_VERSION); // idempotent
  });

  it('a failing step rolls back: user_version and schema stay at 1', async () => {
    const db = await dbAtVersion1();
    await expect(migrate(db, { 2: `${migrationSql.v2}\nSELECT * FROM no_such_table;` })).rejects.toThrow();
    expect(await db.get('PRAGMA user_version')).toEqual({ user_version: 1 });
    expect(await db.get("SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'trg_game_status_transition'")).toEqual({ c: 0 });
  });

  it('the version-1 schema really had the holes (so these tests prove the fix)', async () => {
    const db = await dbAtVersion1();
    await db.run(`INSERT INTO games (id, source, player_color, opponent_name, time_control_initial_sec, time_control_increment_sec,
      starting_fen, current_fen, white_clock_ms, black_clock_ms, status) VALUES ('a','IN_APP_SPARRING','WHITE','x',60,0,'f','f',1,1,'ACTIVE')`);
    await db.run("UPDATE games SET status = 'ABORTED_SYSTEM' WHERE id = 'a'");
    await db.run("DELETE FROM games WHERE id = 'a'"); // abort-then-delete worked before 002
  });
});

describe('game_moves guards', () => {
  it('cannot move a move to another game or change side, clocks, client id or created_at', async () => {
    const { db, gameId } = await setup();
    await db.run(`INSERT INTO games (id, source, player_color, opponent_name, time_control_initial_sec, time_control_increment_sec,
      starting_fen, current_fen, white_clock_ms, black_clock_ms, status, result) VALUES ('other','IN_APP_SPARRING','WHITE','x',60,0,'f','f',1,1,'COMPLETED','1-0')`);
    const sets = ["game_id = 'other'", "side = 'BLACK'", 'clock_remaining_ms = 999999', 'time_spent_ms = 12345', "client_move_id = 'zz'", "created_at = '2000-01-01'", "id = 'new-id'", "engine_name = 'x'"];
    for (const set of sets) await expect(db.run(`UPDATE game_moves SET ${set} WHERE game_id = ? AND ply = 1`, [gameId])).rejects.toThrow(/immutable/);
    expect(await db.get('SELECT COUNT(*) AS c FROM game_moves WHERE game_id = ?', [gameId])).toEqual({ c: 2 });
  });

  it('analysis / feedback columns stay writable, and a no-op write to a guarded column is fine', async () => {
    const { db, gameId } = await setup();
    await db.run("UPDATE game_moves SET eval_before_cp = 20, mistake_tier = 'GOOD', win_prob_drop = 1.5, phase = 'OPENING' WHERE game_id = ?", [gameId]);
    await db.run('UPDATE game_moves SET uci = uci WHERE game_id = ?', [gameId]);
  });

  it('a move can only be appended from the current position, as the next ply, by the side to move', async () => {
    const { db, gameId } = await setup();
    const g = await game(db, gameId);
    const fen = String(g.current_fen);
    const ins = (id: string, ply: number, side: string, before: string) => db.run(
      "INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san) VALUES (?, ?, ?, ?, ?, ?, 'a2a3', 'a3')", [id, gameId, ply, side, before, before]);
    await expect(ins('m9', 9, 'WHITE', fen)).rejects.toThrow(/extend the active game/); // ply gap
    await expect(ins('m3', 3, 'WHITE', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1')).rejects.toThrow(/extend the active game/); // old position
    await expect(ins('m3', 3, 'BLACK', fen)).rejects.toThrow(/extend the active game/); // wrong side
    await ins('m3', 3, 'WHITE', fen); // a well-formed append is accepted at SQL level (legality is the service's job)
  });
});

describe('games guards', () => {
  it('current_fen can only change to the last committed move, never be edited directly', async () => {
    const { db, gameId } = await setup();
    const g = await game(db, gameId);
    await expect(db.run("UPDATE games SET current_fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1' WHERE id = ?", [gameId])).rejects.toThrow(/current_fen must equal the last committed move/);
    await expect(db.run("UPDATE games SET current_fen = '8/8/8/8/8/8/8/K6k w - - 0 1' WHERE id = ?", [gameId])).rejects.toThrow(/current_fen/);
    expect((await game(db, gameId)).current_fen).toBe(g.current_fen);
    await db.run('UPDATE games SET current_fen = current_fen WHERE id = ?', [gameId]);
  });

  it('a new ACTIVE game must start at its starting position', async () => {
    const db = await freshDb();
    await expect(db.run(`INSERT INTO games (id, source, player_color, opponent_name, time_control_initial_sec, time_control_increment_sec,
      starting_fen, current_fen, white_clock_ms, black_clock_ms) VALUES ('x','IN_APP_SPARRING','WHITE','x',60,0,'a','b',1,1)`)).rejects.toThrow(/starting position/);
  });

  it('the identity of an active game is fixed (starting fen, colour, time control)', async () => {
    const { db, gameId } = await setup();
    for (const set of ["starting_fen = 'x'", "player_color = 'BLACK'", 'time_control_initial_sec = 99999', 'time_control_increment_sec = 99']) {
      await expect(db.run(`UPDATE games SET ${set} WHERE id = ?`, [gameId])).rejects.toThrow(/identity/);
    }
  });

  it('only ACTIVE -> COMPLETED is a legal status change (no reopen, no abort-then-delete)', async () => {
    const { db, svc, gameId } = await setup();
    await expect(db.run("UPDATE games SET status = 'ABORTED_SYSTEM' WHERE id = ?", [gameId])).rejects.toThrow(/ACTIVE to COMPLETED/);
    await expect(db.run("UPDATE games SET status = 'COMPLETED' WHERE id = ?", [gameId])).rejects.toThrow(/ACTIVE to COMPLETED/); // result still '*'
    await expect(db.run('DELETE FROM games WHERE id = ?', [gameId])).rejects.toThrow(/active game cannot be deleted/);
    await svc.resign(gameId);
    expect((await game(db, gameId)).status).toBe('COMPLETED');
    await expect(db.run("UPDATE games SET status = 'ACTIVE' WHERE id = ?", [gameId])).rejects.toThrow(/ACTIVE to COMPLETED/);
    await expect(db.run("UPDATE games SET status = 'ABORTED_SYSTEM' WHERE id = ?", [gameId])).rejects.toThrow(/ACTIVE to COMPLETED/);
    // A normal new game can still be started afterwards (the partial unique index is not in the way).
    await expect(svc.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'WHITE', timeControl: { initialSec: 60, incrementSec: 0 } })).resolves.toBeTruthy();
  });

  it('clocks cannot be raised, the opponent clock cannot be touched, and a checkpoint cannot refund time', async () => {
    const { db, svc, time, gameId } = await setup();
    const g = await game(db, gameId); // white to move, clock running
    const w = Number(g.white_clock_ms), b = Number(g.black_clock_ms), rs = String(g.clock_running_since);
    await expect(db.run('UPDATE games SET white_clock_ms = ? WHERE id = ?', [w + 1, gameId])).rejects.toThrow(/clocks change only/);
    await expect(db.run('UPDATE games SET black_clock_ms = ? WHERE id = ?', [b - 1, gameId])).rejects.toThrow(/clocks change only/);
    await expect(db.run('UPDATE games SET black_clock_ms = ? WHERE id = ?', [b + 1, gameId])).rejects.toThrow(/clocks change only/);
    // Push the running-since stamp forward without charging the mover: a refund.
    const later = new Date(Date.parse(rs) + 60_000).toISOString();
    await expect(db.run('UPDATE games SET clock_running_since = ? WHERE id = ?', [later, gameId])).rejects.toThrow(/clocks change only/);
    // Charging exactly the elapsed time is what heartbeat does, and is allowed.
    time.advance(7000);
    await svc.heartbeat();
    const g2 = await game(db, gameId);
    expect(Number(g2.white_clock_ms)).toBe(w - 7000);
    // Freezing the clock (pause) and then resuming without changes is allowed; the stored value cannot grow.
    await svc.onAppPause();
    await expect(db.run('UPDATE games SET white_clock_ms = white_clock_ms + 5 WHERE id = ?', [gameId])).rejects.toThrow(/clocks change only/);
    await svc.onAppResume();
    expect(Number((await game(db, gameId)).white_clock_ms)).toBe(w - 7000);
  });

  it('a whole game played through the service (moves, pauses, heartbeats, kill, resign) satisfies every guard', async () => {
    const { db, svc, time, gameId } = await setup();
    for (const [i, uci] of ['g1f3', 'f1c4', 'e1g1'].entries()) {
      time.advance(1500);
      await svc.heartbeat();
      await svc.commitMove({ gameId, uci, clientMoveId: `p${i}` });
      await svc.onAppPause();
      await svc.onAppResume();
    }
    const svc2 = new GameService({ db, time, ids: seqIds('k'), drawRules: fakeDrawRules(), engine: new FakeEngine(time) });
    await svc2.getActiveGame(); // recovery after a "kill"
    await svc2.onAppResume();
    await svc2.resign(gameId);
    expect((await game(db, gameId)).status).toBe('COMPLETED');
  });
});
