import { GameService } from '../../src/services/gameService';
import { freshDb } from '../shared/testDb';
import { FakeCoach, FakeEngine, FakeTime, fakeDrawRules, seqIds } from './helpers';

it('freezes the engine clock at its decision while the teacher analyses', async () => {
  const db = await freshDb(), time = new FakeTime(), engine = new FakeEngine(time), coach = new FakeCoach();
  let game!: GameService;
  const autopsy = coach.autopsy.bind(coach);
  coach.autopsy = async (input) => {
    time.advance(5000); await game.heartbeat();
    time.advance(5000); await game.heartbeat();
    return autopsy(input);
  };
  engine.thinkMs = 1000;
  game = new GameService({ db, time, ids: seqIds(), engine, coach, drawRules: fakeDrawRules() });
  const created = await game.createGame({ mode: 'COACHING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 60, incrementSec: 0 } });
  await game.commitMove({ gameId: created.game.gameId, uci: 'e2e4', clientMoveId: 'one' });
  expect((await game.getActiveGame())?.clock.blackMs).toBe(59000);
  await db.close();
});

it('does not judge a teaching move using the opponent strength-limited search', async () => {
  const db = await freshDb(), time = new FakeTime(), engine = new FakeEngine(time), coach = new FakeCoach();
  engine.withAnalysis = true;
  const game = new GameService({ db, time, ids: seqIds(), engine, coach, drawRules: fakeDrawRules() });
  const created = await game.createGame({ mode: 'COACHING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 60, incrementSec: 0 } });
  await game.commitMove({ gameId: created.game.gameId, uci: 'e2e4', clientMoveId: 'one' });
  expect(coach.inputs[0]?.analysisAfter).toBeUndefined();
  await db.close();
});
