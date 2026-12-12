import { GameService } from '../../src/services/gameService';
import { freshDb } from '../shared/testDb';
import { FakeEngine, FakeTime, fakeDrawRules, seqIds } from './helpers';

it('refuses the casual mutation lock for a tournament game', async () => {
  const db = await freshDb(), time = new FakeTime();
  const core = new GameService({ db, time, ids: seqIds(), drawRules: fakeDrawRules(), engine: new FakeEngine(time) });
  const { game } = await core.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
  let ran = false;
  await expect(core.withCasualGameLock(game.gameId, async () => { ran = true; })).rejects.toThrow(/casual/i);
  expect(ran).toBe(false);
  await db.close();
});

it('invalidates an in-flight engine decision at a casual branch boundary', async () => {
  const db = await freshDb(), time = new FakeTime(), engine = new FakeEngine(time);
  let signal!: () => void, release!: () => void;
  const started = new Promise<void>((r) => { signal = r; });
  const held = new Promise<void>((r) => { release = r; });
  const choose = engine.chooseMove.bind(engine);
  engine.chooseMove = async (r) => { signal(); await held; return choose(r); };
  const core = new GameService({ db, time, ids: seqIds(), drawRules: fakeDrawRules(), engine });
  const { game } = await core.createGame({ mode: 'COACHING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
  await db.exec('CREATE TABLE IF NOT EXISTS casual_play (game_id TEXT PRIMARY KEY, bot_id TEXT, takebacks_used INTEGER DEFAULT 0, free_hint_used INTEGER DEFAULT 0)');
  await db.run('INSERT INTO casual_play (game_id,bot_id) VALUES (?,?)', [game.gameId, 'pip']);
  const move = core.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'one' });
  await started;
  await core.withCasualGameLock(game.gameId, async () => undefined);
  release(); await move;
  expect((await core.getActiveGame())?.moves.map((m) => m.uci)).toEqual(['e2e4']);
  await db.close();
});
