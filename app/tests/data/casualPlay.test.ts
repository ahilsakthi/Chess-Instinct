import { CasualPlay } from '../../src/services/casualPlay';
import { GameService } from '../../src/services/gameService';
import { freshDb } from '../shared/testDb';
import { FakeEngine, FakeTime, fakeDrawRules, seqIds } from './helpers';
import migration from '../../src/data/migrations/008_casual_play.sql?raw';
import type { AnalysisProvider } from '../../src/shared/ports';

async function fixture(casual = true) {
  const db = await freshDb();
  const version = await db.get<{ user_version: number }>('PRAGMA user_version');
  if ((version?.user_version ?? 0) < 8) await db.exec(migration);
  const time = new FakeTime(), engine = new FakeEngine(time), ids = seqIds('casual');
  const core = new GameService({ db, time, engine, ids, drawRules: fakeDrawRules() });
  const created = await core.createGame({ mode: casual ? 'COACHING' : 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', engineStrengthCap: 400, opponentName: 'Pip', timeControl: { initialSec: 60, incrementSec: 2 } });
  const analysis: AnalysisProvider = { analyse: async (fen) => ({ fen, engine: 'STOCKFISH_WASM', engineVersion: 'test', depth: 12, lines: [{ multipv: 1, moves: ['e2e4'], cp: 0, mate: null, depth: 12 }] }) };
  const gameCore = core;
  const make = () => new CasualPlay({ db, time, ids, engine: analysis, gameCore, assertFairPlay: async () => undefined });
  const service = make(), gameId = created.game.gameId;
  if (casual) await service.setup(gameId, 'pip');
  return { db, time, engine, core, service, gameId, make };
}

test('three casual branches preserve audit and never refund thinking time or removed increments', async () => {
  const f = await fixture();
  for (let i = 0; i < 3; i++) {
    if (i) await f.core.onAppResume();
    f.time.advance(1000); f.engine.script = ['e7e5'];
    await f.core.commitMove({ gameId: f.gameId, uci: 'e2e4', clientMoveId: `player-${i}` });
    const before = (await f.core.getActiveGame())!;
    await f.service.takeBack(f.gameId);
    const after = (await f.core.getActiveGame())!;
    expect(after.moves).toHaveLength(0);
    expect(after.fen).toBe(after.startingFen);
    expect(after.clock.whiteMs).toBeLessThanOrEqual(before.clock.whiteMs - 2000);
    expect(after.clock.blackMs).toBeLessThanOrEqual(before.clock.blackMs - 2000);
    expect(after.clock.runningSince).toBeNull();
    expect((await f.make().state(f.gameId))?.takeBacksRemaining).toBe(2 - i);
  }
  await expect(f.service.takeBack(f.gameId)).rejects.toThrow(/three|3/i);
  const branches = await f.db.all<{ branch_json: string }>('SELECT branch_json FROM casual_branches WHERE game_id = ?', [f.gameId]);
  expect(branches).toHaveLength(3);
  expect(branches.every((b) => JSON.parse(b.branch_json).moves.length === 2)).toBe(true);
});

test('a failed branch update rolls back deleted moves and does not consume an allowance', async () => {
  const f = await fixture(); f.engine.script = ['e7e5'];
  await f.core.commitMove({ gameId: f.gameId, uci: 'e2e4', clientMoveId: 'first' });
  await f.db.exec("CREATE TRIGGER fail_branch BEFORE UPDATE OF current_fen ON games BEGIN SELECT RAISE(ABORT, 'disk write failed'); END");
  await expect(f.service.takeBack(f.gameId)).rejects.toThrow('disk write failed');
  expect((await f.core.getActiveGame())!.moves).toHaveLength(2);
  expect((await f.service.state(f.gameId))?.takeBacksRemaining).toBe(3);
  expect(await f.db.all('SELECT * FROM casual_branches')).toHaveLength(0);
});

test('a flagged casual game ends before any branch is removed', async () => {
  const f = await fixture(); f.engine.script = ['e7e5'];
  await f.core.commitMove({ gameId: f.gameId, uci: 'e2e4', clientMoveId: 'flag' });
  f.time.advance(70000);
  expect(await f.service.takeBack(f.gameId)).toEqual({ ended: true });
  const game = await f.db.get<{ status: string; result: string }>('SELECT status,result FROM games WHERE id = ?', [f.gameId]);
  expect(game).toEqual({ status: 'COMPLETED', result: '0-1' });
  expect(await f.db.all('SELECT * FROM game_moves WHERE game_id = ?', [f.gameId])).toHaveLength(2);
  expect((await f.service.state(f.gameId))?.takeBacksRemaining).toBe(3);
});

test('a casual marker alone never permits direct move deletion without an archived plan', async () => {
  const f = await fixture(); f.engine.script = ['e7e5'];
  await f.core.commitMove({ gameId: f.gameId, uci: 'e2e4', clientMoveId: 'guarded' });
  await expect(f.db.run('DELETE FROM game_moves WHERE game_id = ?', [f.gameId])).rejects.toThrow(/Zero-takeback/);
  expect((await f.service.state(f.gameId))?.takeBacksRemaining).toBe(3);
});

test('unflagged games retain active move deletion guards and cannot request casual help', async () => {
  const f = await fixture(false); f.engine.script = ['e7e5'];
  await f.core.commitMove({ gameId: f.gameId, uci: 'e2e4', clientMoveId: 'standard' });
  await expect(f.service.setup(f.gameId, 'pip')).rejects.toThrow(/casual|coaching/i);
  await expect(f.service.takeBack(f.gameId)).rejects.toThrow(/casual/i);
  await expect(f.db.run('DELETE FROM game_moves WHERE game_id = ?', [f.gameId])).rejects.toThrow(/Zero-takeback/);
});

test('the first hint alone is free, persists across restarts, and obeys the human fair-play lock', async () => {
  const f = await fixture();
  expect(await f.service.hint(f.gameId)).toMatchObject({ san: 'e4', from: 'e2', to: 'e4', free: true });
  expect(await f.make().hint(f.gameId)).toMatchObject({ free: false });
  expect((await f.make().state(f.gameId))?.freeHintAvailable).toBe(false);
  const locked = new CasualPlay({ db: f.db, time: f.time, ids: seqIds('locked'), engine: { analyse: async () => { throw new Error('Must never search'); } },
    gameCore: { withCasualGameLock: async <T>(_id: string, fn: () => Promise<T>) => fn() }, assertFairPlay: async () => { throw new Error('Live human game'); } });
  await expect(locked.hint(f.gameId)).rejects.toThrow('Live human game');
});
