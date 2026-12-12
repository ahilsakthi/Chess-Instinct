// GameService behaviour: §5.1, FR-RULE-03/04/05, D-17, NFR-INTEGRITY, NFR-VALID.
import { freshDb } from '../shared/testDb';
import { GameService, HEARTBEAT_INTERVAL_MS, type CommitMoveResult, type CreateGameInput } from '../../src/services/gameService';
import { FakeCoach, FakeEngine, FakeTime, deepKeys, fakeDrawRules, seqIds } from './helpers';
import type { Db } from '../../src/shared/platform';
import type { CoachPort } from '../../src/shared/ports';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

async function make(opts: { coach?: CoachPort; claimable?: Array<'FIFTY_MOVE' | 'THREEFOLD'> } = {}) {
  const db = await freshDb();
  const time = new FakeTime();
  const engine = new FakeEngine(time);
  const completed: string[] = [];
  const drawRules = fakeDrawRules(opts.claimable ? { claimable: opts.claimable } : undefined);
  const deps = {
    db, time, ids: seqIds(), drawRules, engine, ...(opts.coach ? { coach: opts.coach } : {}),
    onGameCompleted: async (id: string) => { completed.push(id); },
  };
  const svc = new GameService(deps);
  /** Simulates a process kill + relaunch: a brand-new service over the same database. */
  const relaunch = () => new GameService({ ...deps, ids: seqIds('r') });
  return { db, time, engine, svc, completed, drawRules, relaunch };
}

const base = (o: Partial<CreateGameInput> = {}): CreateGameInput => ({
  mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'WHITE', timeControl: { initialSec: 60, incrementSec: 2 }, ...o,
});
const n = async (db: Db, sql: string, p: unknown[] = []) => Number((await db.get<{ c: number }>(sql, p))!.c);

describe('approved abort before the first player move', () => {
  it.each(['WHITE', 'BLACK'] as const)('ends an accidental %s start without a rated result and preserves all recorded moves', async (playerColor) => {
    const { svc, db, completed } = await make();
    const { game } = await svc.createGame(base({ playerColor }));
    const before = await db.all('SELECT * FROM game_moves WHERE game_id=? ORDER BY ply', [game.gameId]);
    const ended = await svc.abortBeforeFirstMove(game.gameId);
    expect(ended).toMatchObject({ status: 'COMPLETED', result: '*', terminationReason: 'ABORT_BEFORE_FIRST_MOVE', clock: { runningSince: null } });
    expect(await db.all('SELECT * FROM game_moves WHERE game_id=? ORDER BY ply', [game.gameId])).toEqual(before);
    expect(completed).toEqual([]);
    expect(await svc.getActiveGame()).toBeNull();
  });
  it('refuses after the player has made a move', async () => {
    const { svc } = await make();
    const { game } = await svc.createGame(base());
    await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'first' });
    await expect(svc.abortBeforeFirstMove(game.gameId)).rejects.toMatchObject({ code: 'ABORT_NOT_ALLOWED' });
    expect((await svc.getActiveGame())?.gameId).toBe(game.gameId);
  });
});

describe('GameService: creation and restore', () => {
  it('createGame writes an ACTIVE game with running clocks; engine moves first when player is Black', async () => {
    const { svc, engine } = await make();
    engine.script = ['e2e4'];
    const r = await svc.createGame(base({ playerColor: 'BLACK' }));
    expect(r.engineReply?.san).toBe('e4');
    expect(r.game.fen).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
    expect(r.game.sideToMove).toBe('BLACK');
    expect(r.game.paused).toBe(false);
    expect(r.game.clock.whiteMs).toBe(62000); // 60 s + 2 s increment, engine used 0 ms
  });

  it('rejects an invalid starting FEN and a zero clock', async () => {
    const { svc } = await make();
    await expect(svc.createGame(base({ startingFen: 'not a fen' }))).rejects.toMatchObject({ code: 'INVALID_FEN' });
    await expect(svc.createGame(base({ timeControl: { initialSec: 0, incrementSec: 0 } }))).rejects.toMatchObject({ code: 'INVALID_TIME_CONTROL' });
  });

  it('force-kill simulation: a new GameService on the same DB restores exact FEN and clocks, frozen, with APP_KILLED logged', async () => {
    const { svc, time, db, relaunch } = await make();
    const { game } = await svc.createGame(base());
    for (const [i, uci] of ['e2e4', 'g1f3', 'f1c4'].entries()) {
      time.advance(1000);
      await svc.commitMove({ gameId: game.gameId, uci, clientMoveId: `k${i}` });
    }
    time.advance(4000);
    await svc.heartbeat(); // checkpoint
    const before = (await svc.getActiveGame())!;
    time.advance(30_000); // process killed here, nothing else runs

    const svc2 = relaunch();
    const after = (await svc2.getActiveGame())!;
    expect(after.fen).toBe(before.fen);
    expect(after.moves.map((m) => m.uci)).toEqual(before.moves.map((m) => m.uci));
    // L-1: the unpersisted tail of the last checkpoint interval is charged to the side to move (no refund on kill);
    // the opponent's clock is exact.
    expect(after.clock.whiteMs).toBe(before.clock.whiteMs - HEARTBEAT_INTERVAL_MS);
    expect(after.clock.blackMs).toBe(before.clock.blackMs);
    expect(after.paused).toBe(true);
    const rows = await db.all<{ reason: string; paused_at: string; resumed_at: string | null }>('SELECT * FROM game_interruptions');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: 'APP_KILLED', paused_at: before.clock.runningSince, resumed_at: null });
    expect(await n(db, 'SELECT COUNT(*) c FROM game_moves')).toBe(6); // no lost/duplicated moves

    // Moving while paused is rejected; after resume only post-resume time is charged.
    await expect(svc2.commitMove({ gameId: game.gameId, uci: 'd2d3', clientMoveId: 'k9' })).rejects.toMatchObject({ code: 'GAME_PAUSED' });
    await svc2.onAppResume();
    time.advance(1500);
    const r = await svc2.commitMove({ gameId: game.gameId, uci: 'd2d3', clientMoveId: 'k9' });
    expect(r.move?.timeSpentMs).toBe(1500);
    expect(r.move?.clockRemainingMs).toBe(after.clock.whiteMs - 1500 + 2000);
  });
});

describe('GameService: L-1 kill refund', () => {
  it('recovery charges at most one heartbeat interval, never more than the time that really passed', async () => {
    const { svc, time, relaunch } = await make();
    await svc.createGame(base());
    time.advance(2000);
    await svc.heartbeat();
    const before = (await svc.getActiveGame())!;
    time.advance(1200); // killed 1.2 s after the checkpoint (relaunch happens instantly)
    const after = (await relaunch().getActiveGame())!;
    expect(after.clock.whiteMs).toBe(before.clock.whiteMs - 1200);
    expect(after.clock.blackMs).toBe(before.clock.blackMs);
    time.advance(HEARTBEAT_INTERVAL_MS * 10);
    const after2 = (await relaunch().getActiveGame())!; // a second kill while paused charges nothing more
    expect(after2.clock.whiteMs).toBe(after.clock.whiteMs);
  });

  it('a clock that is already paused is not charged on recovery, and the charge never goes below zero', async () => {
    const { svc, time, db, relaunch } = await make();
    await svc.createGame(base());
    await svc.onAppPause('BACKGROUNDED');
    const paused = (await svc.getActiveGame())!;
    time.advance(60_000);
    expect((await relaunch().getActiveGame())!.clock.whiteMs).toBe(paused.clock.whiteMs);

    await svc.onAppResume();
    await db.run('UPDATE games SET white_clock_ms = 1000 WHERE white_clock_ms > 1000'); // decreasing a clock is allowed
    time.advance(HEARTBEAT_INTERVAL_MS);
    expect((await relaunch().getActiveGame())!.clock.whiteMs).toBe(0);
  });
});

describe('GameService: commitMove', () => {
  it('deducts the mover clock from runningSince (not client time) and adds the increment', async () => {
    const { svc, time, engine } = await make();
    const { game } = await svc.createGame(base());
    engine.thinkMs = 3000;
    time.advance(5000);
    const r = await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'a', clientTimeSpentMs: 1 });
    expect(r.move).toMatchObject({ san: 'e4', timeSpentMs: 5000, clockRemainingMs: 57000 });
    expect(r.engineReply).toMatchObject({ side: 'BLACK', timeSpentMs: 3000, clockRemainingMs: 59000 });
    expect(r.clock).toMatchObject({ whiteMs: 57000, blackMs: 59000, incrementMs: 2000, runningSince: time.nowIso() });
  });

  it('writes the player move before the engine is asked (engine sees it in history)', async () => {
    const { svc, engine, db } = await make();
    const { game } = await svc.createGame(base());
    let movesAtRequest = -1;
    const orig = engine.chooseMove.bind(engine);
    engine.chooseMove = async (req) => { movesAtRequest = await n(db, 'SELECT COUNT(*) c FROM game_moves'); return orig(req); };
    await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'a' });
    expect(movesAtRequest).toBe(1);
    expect(engine.requests[0]!.history).toEqual([START, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1']);
  });

  it('is idempotent on clientMoveId: returns the stored result, no extra move, no second engine call', async () => {
    const { svc, engine, db } = await make();
    const { game } = await svc.createGame(base());
    const r1 = await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'dup' });
    const r2 = await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'dup' });
    expect(r2.duplicate).toBe(true);
    expect(r2.move).toEqual(r1.move);
    expect(r2.engineReply).toEqual(r1.engineReply);
    expect(engine.requests).toHaveLength(1);
    expect(await n(db, 'SELECT COUNT(*) c FROM game_moves')).toBe(2);
    // Same id for a different game is a conflict, not a silent success.
    await svc.resign(game.gameId);
    const { game: g2 } = await svc.createGame(base());
    await expect(svc.commitMove({ gameId: g2.gameId, uci: 'e2e4', clientMoveId: 'dup' })).rejects.toMatchObject({ code: 'CLIENT_MOVE_ID_CONFLICT' });
  });

  it('kill between player commit and engine reply: retrying the clientMoveId after relaunch produces the reply exactly once', async () => {
    const { svc, engine, db, relaunch } = await make();
    const { game } = await svc.createGame(base());
    engine.failNext = 1;
    const r1 = await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'x' });
    expect(r1.engineReplyPending).toBe(true);
    expect(r1.engineReply).toBeNull();
    const svc2 = relaunch();
    expect((await svc2.getActiveGame())!.awaitingEngine).toBe(true);
    const r2 = await svc2.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'x' });
    expect(r2.duplicate).toBe(true);
    expect(r2.engineReply).not.toBeNull();
    expect(await n(db, 'SELECT COUNT(*) c FROM game_moves')).toBe(2);
    expect(await n(db, "SELECT COUNT(*) c FROM audit_log WHERE event = 'ENGINE_REPLY_FAILED'")).toBe(1);
  });

  it('continueEngineTurn commits an owed reply after an engine failure', async () => {
    const { svc, engine } = await make();
    const { game } = await svc.createGame(base());
    engine.failNext = 1;
    await svc.commitMove({ gameId: game.gameId, uci: 'd2d4', clientMoveId: 'y' });
    const r = await svc.continueEngineTurn(game.gameId);
    expect(r.engineReply?.side).toBe('BLACK');
    expect(r.engineReplyPending).toBe(false);
  });

  it('rejects illegal / malformed / out-of-turn moves without changing state', async () => {
    const { svc, db } = await make();
    const { game } = await svc.createGame(base());
    const snapshot = async () => JSON.stringify(await db.all('SELECT * FROM games')) + (await n(db, 'SELECT COUNT(*) c FROM game_moves'));
    const s0 = await snapshot();
    for (const uci of ['e2e5', 'e7e5', 'zz', '', 'P@e4', 'e1g1']) {
      await expect(svc.commitMove({ gameId: game.gameId, uci, clientMoveId: `bad-${uci}` })).rejects.toMatchObject({ code: 'ILLEGAL_MOVE' });
    }
    expect(await snapshot()).toBe(s0);
    await expect(svc.commitMove({ gameId: 'nope', uci: 'e2e4', clientMoveId: 'q' })).rejects.toMatchObject({ code: 'GAME_NOT_FOUND' });
  });

  it('accepts castling as e1g1 or e1h1 and stores canonical UCI', async () => {
    const { svc } = await make();
    const fen = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1';
    const { game } = await svc.createGame(base({ startingFen: fen }));
    const r = await svc.commitMove({ gameId: game.gameId, uci: 'e1h1', clientMoveId: 'c' });
    expect(r.move).toMatchObject({ uci: 'e1g1', san: 'O-O' });
  });

  it('checkmate ends the game automatically and fires onGameCompleted with a PGN stored', async () => {
    const { svc, engine, completed, db } = await make();
    engine.script = ['f2f3', 'g2g4'];
    const { game } = await svc.createGame(base({ playerColor: 'BLACK' }));
    await svc.commitMove({ gameId: game.gameId, uci: 'e7e5', clientMoveId: 'm1' });
    const r = await svc.commitMove({ gameId: game.gameId, uci: 'd8h4', clientMoveId: 'm2' });
    expect(r).toMatchObject({ status: 'COMPLETED', result: '0-1', terminationReason: 'CHECKMATE', engineReplyPending: false, engineReply: null });
    expect(completed).toEqual([game.gameId]);
    const pgn = (await db.get<{ pgn_full: string }>('SELECT pgn_full FROM games'))!.pgn_full;
    expect(pgn).toContain('1. f3 e5 2. g4 Qh4# 0-1');
    await expect(svc.commitMove({ gameId: game.gameId, uci: 'a2a3', clientMoveId: 'm3' })).rejects.toMatchObject({ code: 'GAME_NOT_ACTIVE' });
  });
});

describe('GameService: clocks, pause and flag fall (D-17, FR-RULE-03)', () => {
  it('pause freezes the clock and logs an interruption; resume restarts it and closes the row', async () => {
    const { svc, time, db } = await make();
    const { game } = await svc.createGame(base());
    time.advance(2000);
    const paused = (await svc.onAppPause('BACKGROUNDED'))!;
    expect(paused.paused).toBe(true);
    expect(paused.clock.whiteMs).toBe(58000);
    time.advance(600_000); // phone call — clock must not run
    await expect(svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'p' })).rejects.toMatchObject({ code: 'GAME_PAUSED' });
    await svc.onAppPause('SCREEN_OFF'); // second pause while paused: no extra row
    const resumed = (await svc.onAppResume())!;
    expect(resumed.clock.whiteMs).toBe(58000);
    expect(resumed.paused).toBe(false);
    expect(resumed.interruptionCount).toBe(1);
    time.advance(1000);
    const r = await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'p' });
    expect(r.move?.clockRemainingMs).toBe(58000 - 1000 + 2000);
    const rows = await db.all<{ reason: string; resumed_at: string | null }>('SELECT reason, resumed_at FROM game_interruptions');
    expect(rows).toEqual([{ reason: 'BACKGROUNDED', resumed_at: expect.any(String) }]);
  });

  it('engine thinking time is not charged while the app is paused', async () => {
    const { svc, time, engine } = await make();
    const { game } = await svc.createGame(base());
    const orig = engine.chooseMove.bind(engine);
    engine.chooseMove = async (req) => {
      time.advance(1000);
      await svc.onAppPause('BACKGROUNDED');
      time.advance(50_000);
      return orig(req);
    };
    const r = await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'e' });
    expect(r.engineReply?.clockRemainingMs).toBe(60000 - 1000 + 2000);
    expect(r.clock.runningSince).toBeNull(); // still paused; player's clock starts on resume
  });

  it('flag fall on commit: loss on time, move not recorded, hook fired', async () => {
    const { svc, time, completed, db } = await make();
    const { game } = await svc.createGame(base({ timeControl: { initialSec: 10, incrementSec: 0 } }));
    time.advance(10_001);
    const r = await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'f' });
    expect(r).toMatchObject({ move: null, status: 'COMPLETED', result: '0-1', terminationReason: 'TIME_FORFEIT' });
    expect(r.clock.whiteMs).toBe(0);
    expect(completed).toEqual([game.gameId]);
    expect(await n(db, 'SELECT COUNT(*) c FROM game_moves')).toBe(0);
  });

  it('flag fall against a lone king is a draw; heartbeat detects it without a move', async () => {
    const { svc, time } = await make();
    const { game } = await svc.createGame(base({ startingFen: '4k3/8/8/8/8/8/8/3QK3 w - - 0 1', timeControl: { initialSec: 5, incrementSec: 0 } }));
    time.advance(2000);
    expect(await svc.heartbeat()).toMatchObject({ gameId: game.gameId, paused: false });
    time.advance(3000);
    // White flags; Black (lone king) cannot mate → draw.
    const end = await svc.heartbeat();
    expect(end).toMatchObject({ status: 'COMPLETED', result: '1/2-1/2', terminationReason: 'TIMEOUT_VS_INSUFFICIENT_MATERIAL' });
  });
});

describe('GameService: feedback contexts (FR-RULE-04)', () => {
  const EVAL_KEY = /eval|analysis|autopsy|feedback|winProb|cp$|best|pv|lines|tier|factSheet|rendered/i;

  it('tournament modes return reply + clocks only, never eval keys, and never call the coach', async () => {
    const coach = new FakeCoach(40, 'BLUNDER');
    const { svc, engine } = await make({ coach });
    engine.withAnalysis = true;
    for (const mode of ['SPARRING', 'TORTURE', 'CALIBRATION'] as const) {
      const { game } = await svc.createGame(base({ mode }));
      const r: CommitMoveResult = await svc.commitMove({ gameId: game.gameId, uci: 'f2f3', clientMoveId: `t-${mode}` });
      expect(r.engineReply).not.toBeNull();
      expect(deepKeys(r).filter((k) => EVAL_KEY.test(k))).toEqual([]);
      const dup = await svc.commitMove({ gameId: game.gameId, uci: 'f2f3', clientMoveId: `t-${mode}` });
      expect(deepKeys(dup).filter((k) => EVAL_KEY.test(k))).toEqual([]);
      await svc.resign(game.gameId);
    }
    expect(coach.inputs).toHaveLength(0);
  });

  it('COACHING: ΔW ≥ 7 returns the autopsy, stores it, and holds the clock until resumeAfterCoaching', async () => {
    const coach = new FakeCoach(15, 'MISTAKE');
    const { svc, engine, db, time } = await make({ coach });
    engine.withAnalysis = true;
    const { game } = await svc.createGame(base({ mode: 'COACHING' }));
    const r = await svc.commitMove({ gameId: game.gameId, uci: 'f2f3', clientMoveId: 'c1' });
    if (r.mode !== 'COACHING') throw new Error('expected coaching result');
    expect(r.autopsy?.rendered.layer1_tactical_refutation).toBe('L1');
    expect(r.engineReply).not.toBeNull();
    expect(r.coachingHold).toBe(true);
    expect(r.clock.runningSince).toBeNull();
    expect(coach.inputs[0]).toMatchObject({ playedUci: 'f2f3', moverColor: 'WHITE', fenBefore: START });
    // Coaching must run its own full-strength analysis, rather than reuse the deliberately weakened opponent search.
    expect(coach.inputs[0]!.analysisAfter).toBeUndefined();
    expect(await n(db, 'SELECT COUNT(*) c FROM coaching_autopsies')).toBe(1);
    expect(await db.get('SELECT mistake_tier, win_prob_drop FROM game_moves WHERE ply = 1')).toEqual({ mistake_tier: 'MISTAKE', win_prob_drop: 15 });
    // The overlay never rolls anything back: play continues from the committed FEN.
    time.advance(20_000);
    await expect(svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'c2' })).rejects.toMatchObject({ code: 'GAME_PAUSED' });
    await svc.resumeAfterCoaching(game.gameId);
    time.advance(1000);
    coach.winProbDrop = 2; coach.tier = 'BEST';
    const r2 = await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'c2' });
    if (r2.mode !== 'COACHING') throw new Error('expected coaching result');
    expect(r2.autopsy).toBeNull();
    expect(r2.coachingHold).toBe(false);
    expect(r2.move?.timeSpentMs).toBe(1000); // overlay time not charged
    // Duplicate retry returns the stored autopsy.
    const again = await svc.commitMove({ gameId: game.gameId, uci: 'f2f3', clientMoveId: 'c1' });
    if (again.mode !== 'COACHING') throw new Error('expected coaching result');
    expect(again.autopsy?.factSheet.win_prob_drop).toBe(15);
  });

  it('COACHING: near-equal judgment calls are never flagged', async () => {
    const coach = new FakeCoach(9, 'INACCURACY', true);
    const { svc } = await make({ coach });
    const { game } = await svc.createGame(base({ mode: 'COACHING' }));
    const r = await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'n' });
    if (r.mode !== 'COACHING') throw new Error('expected coaching result');
    expect(r.autopsy).toBeNull();
    expect(r.coachingHold).toBe(false);
  });

  it('ENDGAME: immediate per-move feedback', async () => {
    const coach = new FakeCoach(4, 'GOOD');
    const { svc } = await make({ coach });
    const { game } = await svc.createGame(base({ mode: 'ENDGAME', startingFen: '4k3/8/4K3/4P3/8/8/8/8 w - - 0 1' }));
    const r = await svc.commitMove({ gameId: game.gameId, uci: 'e6d6', clientMoveId: 'eg' });
    if (r.mode !== 'ENDGAME') throw new Error('expected endgame result');
    expect(r.feedback).toMatchObject({ tier: 'GOOD', winProbDrop: 4, autopsy: null });
  });
});

describe('GameService: draws, resignation, review', () => {
  it('claimDraw only succeeds when the rule is claimable (threefold by repetition)', async () => {
    const { svc, engine, completed } = await make();
    engine.script = ['g8f6', 'f6g8', 'g8f6', 'f6g8'];
    const { game } = await svc.createGame(base());
    await expect(svc.claimDraw({ gameId: game.gameId, rule: 'THREEFOLD' })).rejects.toMatchObject({ code: 'DRAW_NOT_CLAIMABLE' });
    expect((await svc.getActiveGame())!.claimableDraws).toEqual([]);
    let last: CommitMoveResult | undefined;
    for (const [i, uci] of ['g1f3', 'f3g1', 'g1f3', 'f3g1'].entries()) last = await svc.commitMove({ gameId: game.gameId, uci, clientMoveId: `r${i}` });
    expect(last!.claimableDraws).toEqual(['THREEFOLD']);
    await expect(svc.claimDraw({ gameId: game.gameId, rule: 'FIFTY_MOVE' })).rejects.toMatchObject({ code: 'DRAW_NOT_CLAIMABLE' });
    const end = await svc.claimDraw({ gameId: game.gameId, rule: 'THREEFOLD' });
    expect(end).toMatchObject({ status: 'COMPLETED', result: '1/2-1/2', terminationReason: 'THREEFOLD_CLAIM' });
    expect(completed).toEqual([game.gameId]);
  });

  it('getReview is unavailable while ACTIVE and complete after resignation', async () => {
    const { svc, completed } = await make();
    const { game } = await svc.createGame(base({ playerColor: 'WHITE' }));
    await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 'v' });
    await expect(svc.getReview(game.gameId)).rejects.toMatchObject({ code: 'REVIEW_UNAVAILABLE' });
    const end = await svc.resign(game.gameId);
    expect(end).toMatchObject({ result: '0-1', terminationReason: 'RESIGNATION' });
    const review = await svc.getReview(game.gameId);
    expect(review.moves).toHaveLength(2);
    expect(review.game.pgnFull).toContain('[Result "0-1"]');
    expect(review.mode).toBe('SPARRING');
    expect(completed).toEqual([game.gameId]);
    expect(await svc.getActiveGame()).toBeNull();
    await expect(svc.resign(game.gameId)).rejects.toMatchObject({ code: 'GAME_NOT_ACTIVE' });
  });

  it('a failing onGameCompleted hook never breaks the game result', async () => {
    const db = await freshDb();
    const svc = new GameService({
      db, time: new FakeTime(), ids: seqIds(), drawRules: fakeDrawRules(), engine: new FakeEngine(),
      onGameCompleted: async () => { throw new Error('boom'); },
    });
    const { game } = await svc.createGame(base());
    await expect(svc.resign(game.gameId)).resolves.toMatchObject({ status: 'COMPLETED' });
    expect(await n(db, "SELECT COUNT(*) c FROM audit_log WHERE event = 'GAME_COMPLETED_HOOK_FAILED'")).toBe(1);
  });
});

describe('GameService: multi-period time controls (FR-RULE-03 90/40+30+30)', () => {
  it('adds the stage time to each side after ITS N-th move; increment applies from move 1; stages survive the DB', async () => {
    const { svc, relaunch } = await make();
    const { game } = await svc.createGame(base({ timeControl: { initialSec: 60, incrementSec: 2, stages: [{ afterMove: 2, addSec: 100 }] } }));
    const r1 = await svc.commitMove({ gameId: game.gameId, uci: 'e2e4', clientMoveId: 't1' });
    expect(r1.move!.clockRemainingMs).toBe(62_000);
    expect(r1.engineReply!.clockRemainingMs).toBe(62_000);
    const r2 = await svc.commitMove({ gameId: game.gameId, uci: 'd2d4', clientMoveId: 't2' });
    expect(r2.move!.clockRemainingMs).toBe(164_000);           // 62 s + 2 s + 100 s stage
    expect(r2.engineReply!.clockRemainingMs).toBe(164_000);    // Black's 2nd move gets it too
    const r3 = await svc.commitMove({ gameId: game.gameId, uci: 'g1f3', clientMoveId: 't3' });
    expect(r3.move!.clockRemainingMs).toBe(166_000);           // only once
    const view = await relaunch().getActiveGame();
    expect(view!.timeControl.stages).toEqual([{ afterMove: 2, addSec: 100 }]);
  });

  it('the 90/40+30+30 preset resolves to +30 min after move 40 with +30 s increment', async () => {
    const { svc } = await make();
    const { game } = await svc.createGame(base({ timeControl: { initialSec: 5400, incrementSec: 30, preset: '90/40+30+30' } }));
    expect(game.timeControl).toMatchObject({ preset: '90/40+30+30', stages: [{ afterMove: 40, addSec: 1800 }] });
  });

  it('rejects malformed stages', async () => {
    const { svc } = await make();
    await expect(svc.createGame(base({ timeControl: { initialSec: 60, incrementSec: 0, stages: [{ afterMove: 0, addSec: 10 }] } })))
      .rejects.toMatchObject({ code: 'INVALID_TIME_CONTROL' });
  });
});
