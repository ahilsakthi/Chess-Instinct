import { expect, it, vi } from 'vitest';
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { seedContent } from '../../src/data/seedContent';
import { createRealServices } from '../../src/integration/realServices';
import { createRealTraining } from '../../src/integration/realTraining';
import { importPgn } from '../../src/lichess/gamesSync';
import { AnalysisPipeline } from '../../src/services/analysisPipeline';
import { CoachService } from '../../src/services/coachService';
import { TrainingServices } from '../../src/services/trainingServices';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import { deferred } from '../lichess/helpers';
import { freshDb } from '../shared/testDb';

const game = `[White "Opponent"]
[Black "Player"]
[Result "1-0"]
[TimeControl "900+10"]

1. e4 e5 { [%clk 0:14:55] } 2. Qh5 Nc6 { [%clk 0:14:40] } 3. Bc4 Nf6 { [%clk 0:00:24] } 4. Qxf7# 1-0`;

it('serves a real reviewed clock mistake and checks it without recording another training result', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('pressure');
  const engine = await createNodeEngine();
  try {
    const training = new TrainingServices({ db, time, ids });
    const coach = new CoachService({ db, ids, depth: 8, analysis: engine });
    const pipeline = new AnalysisPipeline({ db, time, ids, analysis: engine, coach, journal: training.journal, budget: () => ({ depth: 9 }) });
    const gameId = (await importPgn(db, game, { playerName: 'Player' })).gameIds[0]!;
    const other = (await importPgn(db, '[White "Player"]\n[Black "Other opponent"]\n[Result "1-0"]\n\n1. e4 1-0', { playerName: 'Player' })).gameIds[0]!;
    expect(await pipeline.onGameCompleted(gameId)).toMatchObject({ outcome: 'DONE' });
    const move = (await db.get<{ id: string; fen_before: string; best_move_uci: string; best_move_san: string }>(
      "SELECT id,fen_before,best_move_uci,best_move_san FROM game_moves WHERE game_id=? AND uci='g8f6'", [gameId]))!;
    let countdown = Infinity;
    const boot = () => createRealTraining({ db, time, ids, training, tablebase: { probe: async () => null }, isOnline: async () => false,
      assertAnalysisAllowed: async () => { if (--countdown <= 0) throw new Error('Locked for fair play'); },
      runBenchmark: async () => { throw new Error('not needed'); }, budgets: () => undefined, onCalibrationChanged: async () => {},
      notImplemented: (name) => new Error(name) });
    const sprint = boot().middlegame.clockPressure!;
    expect(await sprint.positions(gameId)).toEqual([{ id: move.id, playerColor: 'BLACK', fen: move.fen_before, clockRemainingMs: 24_000 }]);
    expect(await sprint.positions(other)).toEqual([]);
    expect(await sprint.check(gameId, move.id, 'g8f6')).toMatchObject({ correct: false, expectedSan: move.best_move_san });
    expect(await sprint.check(gameId, move.id, move.best_move_uci)).toMatchObject({ correct: true, expectedSan: move.best_move_san });
    await expect(sprint.check(other, move.id, move.best_move_uci)).rejects.toThrow(/verified clock position/i);
    await expect(sprint.check(gameId, move.id, 'a1a8')).rejects.toThrow(/illegal/i);
    countdown = 2;
    await expect(boot().middlegame.clockPressure!.positions(gameId)).rejects.toThrow(/fair play/i);
    countdown = 2;
    await expect(sprint.check(gameId, move.id, move.best_move_uci)).rejects.toThrow(/fair play/i);
    countdown = Infinity;
    await seedContent(db, { time });
    const published = await sprint.published();
    expect(published.length).toBeGreaterThan(0);
    const example = published[0]!;
    const saved = (await db.get<{ solution_tree: string }>('SELECT solution_tree FROM middlegame_exercises WHERE id=?', [example.id]))!;
    const answer = JSON.parse(saved.solution_tree) as { best_move_uci: string; best_move_san: string };
    expect(await sprint.checkPublished(example.id, answer.best_move_uci)).toMatchObject({ correct: true, expectedSan: answer.best_move_san });
    await expect(sprint.checkPublished('not-published', answer.best_move_uci)).rejects.toThrow(/published clock/i);
    expect(await db.get('SELECT 1 FROM journal_attempts')).toBeUndefined();
    expect(await db.get('SELECT 1 FROM middlegame_attempts')).toBeUndefined();
    await db.run("UPDATE game_moves SET best_move_uci='a1a8' WHERE id=?", [move.id]);
    expect(await sprint.positions(gameId)).toEqual([]);
    const atLimit = (await importPgn(db, game.replace('Opponent', 'Clock edge').replace('0:00:24', '0:01:00'), { playerName: 'Player' })).gameIds[0]!;
    expect(await pipeline.onGameCompleted(atLimit)).toMatchObject({ outcome: 'DONE' });
    expect(await sprint.positions(atLimit)).toEqual([]);
  } finally { await engine.quit(); await db.close(); }
}, 60_000);

it('withholds real clock practice results after sign-out, an account switch, or the start of a live game', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('pressure-owner');
  const engine = await createNodeEngine();
  const now = time.nowIso();
  await db.run("INSERT INTO cloud_accounts(player_id,google_subject,name,last_seen_at) VALUES ('a','first-owner','First',?),('b','second-owner','Second',?)", [now, now]);
  await db.run("INSERT INTO cloud_session(id,player_id,signed_in) VALUES (1,'a',1)");
  const selected = (await importPgn(db, game, { playerName: 'Player' })).gameIds[0]!;
  await db.run("UPDATE games SET analysis_status='DONE' WHERE id=?", [selected]);
  await db.run("UPDATE game_moves SET analysis_depth=9,mistake_tier='BLUNDER',best_move_uci='g7g6' WHERE game_id=? AND uci='g8f6'", [selected]);
  let checksUntilSwitch: number | null = null;
  let online = false;
  const handle = await createRealServices({ db, time, ids, engine: new EngineBridge({ wasm: async () => engine }), secrets: new MemorySecretStore(),
    openBytes: (bytes) => openSqlJsDb(bytes), createTempDb: (bytes) => openSqlJsDb(bytes),
    googleAuth: { async signIn() { return { subject: 'first-owner', name: 'First' }; }, async restore() { return { subject: 'first-owner', name: 'First' }; },
      async signOut() {}, async request() { throw new Error('No external request'); } },
    http: { async request() { throw new Error('No external request'); } },
    connectivity: { async isOnline() {
      if (checksUntilSwitch !== null && --checksUntilSwitch === 0) await db.run("UPDATE cloud_session SET player_id='b' WHERE id=1");
      return online;
    } },
    analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false, seedContent: async () => undefined,
    timers: { setInterval: () => 0, clearInterval: () => undefined } });
  try {
    const sprint = handle.services.training.middlegame.clockPressure!;
    const [source] = await sprint.positions(selected);
    expect(source).toBeDefined();
    await db.run('UPDATE cloud_session SET signed_in=0 WHERE id=1');
    await expect(sprint.positions(selected)).rejects.toThrow(/sign in/i);
    await expect(sprint.check(selected, source!.id, 'g7g6')).rejects.toThrow(/sign in/i);
    await db.run('UPDATE cloud_session SET signed_in=1 WHERE id=1');
    checksUntilSwitch = 2;
    await expect(sprint.positions(selected)).rejects.toThrow(/account changed/i);
    expect(checksUntilSwitch).toBe(0);
    await db.run("UPDATE cloud_session SET player_id='a' WHERE id=1");
    checksUntilSwitch = 2;
    await expect(sprint.check(selected, source!.id, 'g7g6')).rejects.toThrow(/account changed/i);
    expect(checksUntilSwitch).toBe(0);

    await db.run("UPDATE cloud_session SET player_id='a' WHERE id=1");
    checksUntilSwitch = null;
    const get = db.get.bind(db);
    const interruptFinalOwnerRead = async (interrupt: () => Promise<void>, message: RegExp) => {
      const capturedFinalOwner = deferred<void>(), returnFinalOwner = deferred<void>();
      let ownerReads = 0;
      const pauseOwnerRead = vi.spyOn(db, 'get').mockImplementation(async <T>(sql: string, params?: unknown[]) => {
        const row = await get<T>(sql, params);
        if (sql.startsWith('SELECT a.*, s.signed_in FROM cloud_session') && ++ownerReads === 2) {
          capturedFinalOwner.resolve();
          await returnFinalOwner.promise;
        }
        return row;
      });
      try {
        const answer = sprint.check(selected, source!.id, 'g7g6');
        await Promise.race([capturedFinalOwner.promise, answer.then(() => { throw new Error('The final account read did not run.'); })]);
        await interrupt();
        returnFinalOwner.resolve();
        await expect(answer).rejects.toThrow(message);
      } finally {
        returnFinalOwner.resolve();
        pauseOwnerRead.mockRestore();
      }
    };
    await interruptFinalOwnerRead(async () => { await db.run('UPDATE cloud_session SET signed_in=0 WHERE id=1'); }, /account changed/i);
    await db.run('UPDATE cloud_session SET signed_in=1 WHERE id=1');
    await interruptFinalOwnerRead(async () => {
      online = true;
      const active = await handle.services.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS',
        playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
      expect(active.status).toBe('ACTIVE');
    }, /locked while a game is in progress/i);
  } finally { handle.dispose(); await engine.quit(); await db.close(); }
}, 60_000);
