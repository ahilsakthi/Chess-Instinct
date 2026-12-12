import { afterEach, expect, it, vi } from 'vitest';
import { evaluateDrawState } from '../../src/domain/drawRules';
import { GameService, type CreateGameInput } from '../../src/services/gameService';
import { LocalPlay } from '../../src/services/localPlay';
import type { Db } from '../../src/shared/platform';
import type { AnalysisProvider } from '../../src/shared/ports';
import { freshDb } from '../shared/testDb';
import { FakeEngine, FakeTime, firstLegal, seqIds } from './helpers';

// The four locked pawn pairs permit both kings to take a quiet route without repeating a position.
const LOCKED_PAWNS = '6k1/8/p1p1p1p1/P1P1P1P1/8/8/8/6K1 w - - 0 1';
const WHITE_TOUR = ['g1f1', 'f1e1', 'e1d1', 'd1c1', 'c1b1', 'b1a1', 'a1a2', 'a2b2', 'b2c2', 'c2d2'];
const BLACK_TOUR = ['g8f8', 'f8e8', 'e8d8', 'd8c8', 'c8b8', 'b8a8', 'a8a7', 'a7b7', 'b7c7', 'c7d7'];
const dbs: Db[] = [];

afterEach(async () => { await Promise.all(dbs.splice(0).map((db) => db.close())); });

function scored(cp: number, mate: number | null = null): AnalysisProvider['analyse'] {
  return async (fen) => ({ fen, engine: 'STOCKFISH_WASM', depth: 12, lines: [
    { cp, mate, depth: 12, multipv: 1, moves: [firstLegal(fen)] },
  ] });
}

function delayedAnalysis() {
  let started!: () => void;
  let finish!: () => void;
  const requested = new Promise<void>((resolve) => { started = resolve; });
  const wait = new Promise<void>((resolve) => { finish = resolve; });
  const analyse: AnalysisProvider['analyse'] = async (fen, limits) => {
    started();
    await wait;
    return scored(0)(fen, limits);
  };
  return { analyse, requested, finish };
}

async function setup(analyse: AnalysisProvider['analyse'] = scored(0), gameOptions: Partial<CreateGameInput> = {}) {
  const db = await freshDb(); dbs.push(db);
  const time = new FakeTime(), engine = new FakeEngine(time);
  const completed = vi.fn(async (_gameId: string) => undefined);
  const search = vi.fn(analyse);
  let local: LocalPlay;
  const games = new GameService({ db, time, ids: seqIds(), engine, drawRules: evaluateDrawState,
    drawOfferAnalysis: { analyse: search }, onGameCompleted: completed,
    async onGameCreated(gameId, input, tx) {
      if (input.casualBotId) await tx.run('INSERT INTO casual_play (game_id, bot_id) VALUES (?, ?)', [gameId, input.casualBotId]);
      if (input.localPlayerGame) await local.setup(gameId, tx);
    },
  });
  local = new LocalPlay({ db, time, gameCore: games });
  const { game } = await games.createGame({ mode: 'COACHING', casualBotId: 'pip', engineProfile: 'LADDER_CLUB_PLUS',
    playerColor: 'WHITE', startingFen: LOCKED_PAWNS, timeControl: { initialSec: 120, incrementSec: 0 }, ...gameOptions });
  const gameId = game.gameId;
  async function reachVerifiedPosition() {
    engine.script.push(...BLACK_TOUR);
    for (const [i, uci] of WHITE_TOUR.entries()) await games.commitMove({ gameId, uci, clientMoveId: `move-${i}` });
    expect((await games.getActiveGame())?.moves).toHaveLength(20);
  }
  return { games, gameId, time, engine, completed, search, reachVerifiedPosition };
}

it('accepts a mature quiet offer evaluated within 30 cp and completes exactly once', async () => {
  const f = await setup(scored(30));
  await f.reachVerifiedPosition();
  f.time.advance(1250);
  const a = f.games.offerDraw(f.gameId), b = f.games.offerDraw(f.gameId);
  await expect(Promise.all([a, b])).resolves.toEqual([{ accepted: true }, { accepted: true }]);
  expect(f.search).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
    depth: 12, movetimeMs: 500, multiPv: 1, history: { startingFen: LOCKED_PAWNS, moves: WHITE_TOUR.flatMap((uci, i) => [uci, BLACK_TOUR[i]]) },
  });
  const review = await f.games.getReview(f.gameId);
  expect(review.game).toMatchObject({ result: '1/2-1/2', terminationReason: 'AGREED_DRAW', clock: { whiteMs: 118750, runningSince: null } });
  expect(review.moves).toHaveLength(20);
  expect(f.completed).toHaveBeenCalledExactlyOnceWith(f.gameId);
});

it('declines an early offer without querying the engine', async () => {
  const f = await setup();
  await expect(f.games.offerDraw(f.gameId)).resolves.toEqual({ accepted: false });
  expect(f.search).not.toHaveBeenCalled();
  expect(f.completed).not.toHaveBeenCalled();
});

it('keeps a lawful fifty-move claim on the claims path without searching', async () => {
  const f = await setup(scored(0), { startingFen: LOCKED_PAWNS.replace(' 0 1', ' 80 1') });
  await f.reachVerifiedPosition();
  await expect(f.games.offerDraw(f.gameId)).resolves.toEqual({ accepted: false });
  expect(f.search).not.toHaveBeenCalled();
  await expect(f.games.claimDraw({ gameId: f.gameId, rule: 'FIFTY_MOVE' })).resolves.toMatchObject({ terminationReason: 'FIFTY_MOVE_CLAIM' });
});

it.each([{ cp: -31, mate: null }, { cp: 31, mate: null }, { cp: 0, mate: 3 }])('declines a non-drawn engine score ($cp, $mate)', async ({ cp, mate }) => {
  const f = await setup(scored(cp, mate));
  await f.reachVerifiedPosition();
  await expect(f.games.offerDraw(f.gameId)).resolves.toEqual({ accepted: false });
  expect((await f.games.getActiveGame())?.gameId).toBe(f.gameId);
  expect(f.completed).not.toHaveBeenCalled();
});

it.each<Partial<CreateGameInput>>([
  { mode: 'SPARRING', casualBotId: undefined },
  { mode: 'COACHING', casualBotId: undefined },
  { mode: 'COACHING', casualBotId: undefined, localPlayerGame: true },
])('rejects offers outside a registered casual computer game (%j)', async (options) => {
  const f = await setup(scored(0), options);
  await expect(f.games.offerDraw(f.gameId)).rejects.toMatchObject({ code: 'DRAW_OFFER_NOT_ALLOWED' });
  expect(f.search).not.toHaveBeenCalled();
});

it('refuses an offer on the computer’s turn', async () => {
  const f = await setup();
  f.engine.failNext = 1;
  await f.games.commitMove({ gameId: f.gameId, uci: WHITE_TOUR[0]!, clientMoveId: 'first' });
  await expect(f.games.offerDraw(f.gameId)).rejects.toMatchObject({ code: 'NOT_YOUR_TURN' });
  expect(f.search).not.toHaveBeenCalled();
});

it('discards an offer when the current position changes while the engine is thinking', async () => {
  const pending = delayedAnalysis();
  const f = await setup(pending.analyse);
  await f.reachVerifiedPosition();
  const offer = f.games.offerDraw(f.gameId);
  await pending.requested;
  f.engine.script.push('d7e7');
  await f.games.commitMove({ gameId: f.gameId, uci: 'd2e2', clientMoveId: 'next' });
  pending.finish();
  await expect(offer).resolves.toEqual({ accepted: false });
  expect((await f.games.getActiveGame())?.moves).toHaveLength(22);
  expect(f.completed).not.toHaveBeenCalled();
});

it('discards an offer when a casual action invalidates the decision generation', async () => {
  const pending = delayedAnalysis();
  const f = await setup(pending.analyse);
  await f.reachVerifiedPosition();
  const offer = f.games.offerDraw(f.gameId);
  await pending.requested;
  await f.games.withCasualGameLock(f.gameId, async () => undefined);
  pending.finish();
  await expect(offer).resolves.toEqual({ accepted: false });
  expect((await f.games.getActiveGame())?.gameId).toBe(f.gameId);
});

it('keeps a resignation that completed while an offer was pending', async () => {
  const pending = delayedAnalysis();
  const f = await setup(pending.analyse);
  await f.reachVerifiedPosition();
  const offer = f.games.offerDraw(f.gameId);
  await pending.requested;
  await f.games.resign(f.gameId);
  pending.finish();
  await expect(offer).resolves.toEqual({ accepted: false });
  expect((await f.games.getReview(f.gameId)).game.terminationReason).toBe('RESIGNATION');
  expect(f.completed).toHaveBeenCalledExactlyOnceWith(f.gameId);
});

it('records a clock loss if the player flags while the engine considers an offer', async () => {
  const pending = delayedAnalysis();
  const f = await setup(pending.analyse);
  await f.reachVerifiedPosition();
  const offer = f.games.offerDraw(f.gameId);
  await pending.requested;
  f.time.advance(120000);
  pending.finish();
  await expect(offer).resolves.toEqual({ accepted: false });
  expect((await f.games.getReview(f.gameId)).game).toMatchObject({ result: '0-1', terminationReason: 'TIME_FORFEIT' });
  expect(f.completed).toHaveBeenCalledExactlyOnceWith(f.gameId);
});
