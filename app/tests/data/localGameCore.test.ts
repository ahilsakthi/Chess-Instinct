import { GameService } from '../../src/services/gameService';
import { LocalPlay } from '../../src/services/localPlay';
import { evaluateDrawState } from '../../src/domain/drawRules';
import { freshDb } from '../shared/testDb';
import { FakeEngine, FakeTime, seqIds } from './helpers';

it('lets two people alternate legal moves without starting an engine, preserving both clocks and idempotency', async () => {
  const db = await freshDb(), time = new FakeTime(), engine = new FakeEngine(time), ids = seqIds('local');
  let local: LocalPlay;
  const games = new GameService({ db, time, ids, engine, drawRules: evaluateDrawState,
    onGameCreated: async (id, input, tx) => { if (input.localPlayerGame) await local.setup(id, tx); },
  });
  local = new LocalPlay({ db, time, gameCore: games });
  const { game } = await games.createGame({ mode: 'COACHING', localPlayerGame: true, engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'BLACK', timeControl: { initialSec: 300, incrementSec: 2 } });
  expect(game.moves).toEqual([]);
  time.advance(3000);
  await games.commitLocalPly({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'one' });
  time.advance(4000);
  await games.commitLocalPly({ gameId: game.gameId, uci: 'e7e5', clientMoveId: 'two' });
  await games.commitLocalPly({ gameId: game.gameId, uci: 'e7e5', clientMoveId: 'two' });
  const live = await games.getActiveGame();
  expect(live?.moves.map((m) => m.san)).toEqual(['e4', 'e5']);
  expect(live?.clock).toMatchObject({ whiteMs: 299000, blackMs: 298000 });
  expect(live?.awaitingEngine).toBe(false);
  expect(engine.requests).toHaveLength(0);
  await games.finishLocalGame(game.gameId, { kind: 'RESIGN', side: 'BLACK' });
  expect(await db.get('SELECT result,termination_reason FROM games WHERE id=?', [game.gameId])).toMatchObject({ result: '1-0', termination_reason: 'RESIGNATION' });
  await db.close();
});

it('refuses the two-player endpoint for a regular computer game', async () => {
  const db = await freshDb(), time = new FakeTime();
  const games = new GameService({ db, time, ids: seqIds(), engine: new FakeEngine(time), drawRules: evaluateDrawState });
  const { game } = await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'WHITE', timeControl: { initialSec: 300, incrementSec: 0 } });
  await expect(games.commitLocalPly({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'bad' })).rejects.toThrow(/two-player/i);
  await db.close();
});
