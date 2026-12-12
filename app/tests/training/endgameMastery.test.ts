import { expect, it } from 'vitest';
import * as endgames from '../../src/domain/endgames';
import { evaluateDrawState, playUci } from '../../src/domain/drawRules';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { createRealServices } from '../../src/integration/realServices';
import { createRealTraining } from '../../src/integration/realTraining';
import type { Db } from '../../src/shared/platform';
import type { Color, UciEngine } from '../../src/shared/types';
import { TrainingServices } from '../../src/services/trainingServices';
import { freshDb } from '../shared/testDb';
import { MemorySecretStore, firstLegal } from '../data/helpers';
import { FakeTime, seqIds } from './helpers';
import { seedContent } from '../../src/data/seedContent';

const WIN_FEN = '7k/5Q2/6K1/8/8/8/8/8 w - - 0 1';
const DRAW_FEN = 'k7/2Q5/1K6/8/8/8/8/8 w - - 0 1';

async function addLesson(db: Db, id: string, fen: string, goal: endgames.EndgameGoal) {
  await db.run(`INSERT INTO content_items (id, content_type, title, body, source, license, rights_reviewed, quality_signed_off_by, published)
    VALUES (?, 'ENDGAME_LESSON', ?, ?, 'Test position', 'OWN-WORK', 1, 'TEST', 1)`,
  [id, id, JSON.stringify({ kind: 'ENDGAME_LESSON', goal, positions: [{ id: 'main', fen, side_to_move: 'WHITE' }] })]);
}

async function startGame(db: Db, id: string, input: { fen?: string; source?: string; color?: Color } = {}) {
  const fen = input.fen ?? WIN_FEN;
  await db.run(`INSERT INTO games (id, source, player_color, opponent_name, time_control_initial_sec, time_control_increment_sec,
    starting_fen, current_fen, white_clock_ms, black_clock_ms, started_at)
    VALUES (?, ?, ?, 'Test engine', 600, 0, ?, ?, 600000, 600000, '2026-12-01T08:00:00.000Z')`,
  [id, input.source ?? 'IN_APP_ENDGAME', input.color ?? 'WHITE', fen, fen]);
}

async function finishGame(db: Db, id: string, input: { fen?: string; move?: string | null; result?: string; reason?: string } = {}) {
  const fen = input.fen ?? WIN_FEN, move = input.move === undefined ? 'f7f8' : input.move;
  if (move) {
    const after = playUci(fen, move);
    await db.run("INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san) VALUES (?, ?, 1, 'WHITE', ?, ?, ?, ?)",
      [`${id}-move`, id, fen, after, move, move]);
    await db.run('UPDATE games SET current_fen = ? WHERE id = ?', [after, id]);
  }
  await db.run("UPDATE games SET status='COMPLETED', result=?, termination_reason=?, completed_at='2026-12-01T08:05:00.000Z' WHERE id=?",
    [input.result ?? '1-0', input.reason ?? 'CHECKMATE', id]);
}

it('exposes mastery once three distinct matching clean wins are recorded', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('endgames');
  await addLesson(db, 'queen', WIN_FEN, 'WIN');
  const facade = createRealTraining({ db, time, ids, training: new TrainingServices({ db, time, ids }), tablebase: { probe: async () => null },
    isOnline: async () => true, runBenchmark: async () => { throw new Error('Benchmark is outside this test'); },
    budgets: () => undefined, onCalibrationChanged: async () => {}, notImplemented: (method) => new Error(method) });
  for (const id of ['one', 'two']) {
    await startGame(db, id);
    await finishGame(db, id);
  }
  expect((await facade.endgames.curriculum())[0]).toMatchObject({ id: 'queen:main', mastery: { cleanCompletions: 2, required: 3, mastered: false } });

  await startGame(db, 'three');
  await endgames.recordCurriculumStart(db, ids, time, 'three', 'queen:main');
  await finishGame(db, 'three');
  expect((await facade.endgames.curriculum())[0]).toMatchObject({ id: 'queen:main', mastery: { cleanCompletions: 3, required: 3, mastered: true } });
  expect((await facade.endgames.torture()).positions[0]).toMatchObject({ mastery: { cleanCompletions: 3, mastered: true } });
});

it('uses the exact starting clock and only accepts the completed, clean goal', async () => {
  const db = await freshDb();
  await addLesson(db, 'winner', WIN_FEN, 'WIN');
  await addLesson(db, 'holder', DRAW_FEN, 'DRAW');
  const otherClock = WIN_FEN.replace('0 1', '4 1');
  await startGame(db, 'other-clock', { fen: otherClock });
  await finishGame(db, 'other-clock', { fen: otherClock });
  await startGame(db, 'other-mode', { source: 'IN_APP_SPARRING' });
  await finishGame(db, 'other-mode');
  await startGame(db, 'other-side', { color: 'BLACK' });
  await finishGame(db, 'other-side');
  await startGame(db, 'no-move');
  await finishGame(db, 'no-move', { move: null });
  await startGame(db, 'phone-clock');
  await finishGame(db, 'phone-clock', { reason: 'TIME_FORFEIT' });
  await startGame(db, 'invalid-mate');
  await finishGame(db, 'invalid-mate', { move: 'f7f6' });
  await startGame(db, 'hold', { fen: DRAW_FEN });
  await finishGame(db, 'hold', { fen: DRAW_FEN, move: 'c7d6', result: '1/2-1/2', reason: 'STALEMATE' });
  await startGame(db, 'unplayed-finish', { fen: DRAW_FEN });
  await finishGame(db, 'unplayed-finish', { fen: DRAW_FEN, move: 'c7d6', result: '1/2-1/2', reason: 'DRAW_AGREEMENT' });
  await startGame(db, 'active');

  const progress = await endgames.curriculumMastery(db);
  expect(progress.get('winner:main')).toMatchObject({ cleanCompletions: 0 });
  expect(progress.get('holder:main')).toMatchObject({ cleanCompletions: 1 });
});

it('skips ambiguous history and lets a confirmed launch credit only its selected lesson', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('markers');
  await addLesson(db, 'one', WIN_FEN, 'WIN');
  await addLesson(db, 'two', WIN_FEN, 'WIN');
  await addLesson(db, 'three', DRAW_FEN, 'DRAW');
  await startGame(db, 'legacy');
  await finishGame(db, 'legacy');
  await startGame(db, 'tagged');
  await expect(endgames.recordCurriculumStart(db, ids, time, 'tagged', 'three:main')).rejects.toThrow(/starting position/i);
  await endgames.recordCurriculumStart(db, ids, time, 'tagged', 'two:main');
  await endgames.recordCurriculumStart(db, ids, time, 'tagged', 'two:main');
  await expect(endgames.recordCurriculumStart(db, ids, time, 'tagged', 'one:main')).rejects.toThrow(/already belongs/i);
  await finishGame(db, 'tagged');
  const progress = await endgames.curriculumMastery(db);
  expect(progress.get('one:main')).toMatchObject({ cleanCompletions: 0 });
  expect(progress.get('two:main')).toMatchObject({ cleanCompletions: 1 });
  expect(progress.get('three:main')).toMatchObject({ cleanCompletions: 0 });
});

it('rolls back a mismatched launch and counts a real game against only the chosen lesson', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('launch');
  await addLesson(db, 'first', WIN_FEN, 'WIN');
  await addLesson(db, 'selected', WIN_FEN, 'WIN');
  const engine: UciEngine = { impl: 'STOCKFISH_WASM', async init() {}, async setOption() {}, async newGame() {}, async stop() {}, async quit() {},
    async analyse(fen, limits) { return { fen, depth: limits.depth ?? 4, engine: 'STOCKFISH_WASM', engineVersion: 'mastery-test',
      lines: [{ cp: 0, mate: null, depth: limits.depth ?? 4, multipv: 1, moves: [firstLegal(fen)] }] }; } };
  const handle = await createRealServices({ db, time, ids, engine: new EngineBridge({ wasm: async () => engine }), secrets: new MemorySecretStore(),
    http: { async request() { return { status: 503, headers: {}, body: '' }; } }, connectivity: { async isOnline() { return true; } },
    openBytes: (bytes) => openSqlJsDb(bytes), analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false,
    timers: { setInterval: () => 0, clearInterval: () => undefined } });
  try {
    const { gameService, training } = handle.services;
    const launch = { mode: 'ENDGAME', engineProfile: 'LADDER_HARD_APEX', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 5 }, endgameLessonId: 'selected:main' } as const;
    await expect(gameService.createGame({ ...launch, startingFen: DRAW_FEN })).rejects.toThrow(/starting position/i);
    expect(await gameService.getActiveGame()).toBeNull();

    const game = await gameService.createGame({ ...launch, startingFen: WIN_FEN });
    const finished = await gameService.commitMove({ gameId: game.id, uci: 'f7f8', clientMoveId: 'mate', clientTimeSpentMs: 10 });
    expect(finished.game).toMatchObject({ status: 'COMPLETED', result: '1-0' });
    const positions = await training.endgames.curriculum();
    expect(positions.find((p) => p.id === 'first:main')?.mastery?.cleanCompletions).toBe(0);
    expect(positions.find((p) => p.id === 'selected:main')?.mastery?.cleanCompletions).toBe(1);
  } finally {
    await handle.idle();
    handle.dispose();
    await db.close();
  }
});

it('masters the shipped Vančura exercise with three actual repetition draws', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('vancura');
  await seedContent(db, { time });
  const lesson = (await endgames.curriculum(db)).find((p) => p.id === 'eg-vancura-lateral-checks:p1');
  expect(lesson).toMatchObject({ playerColor: 'BLACK', goal: 'DRAW', verification: 'TABLEBASE', bestSan: 'Rf5+' });
  const vancura = lesson!;
  const cycle = [['f6f5', 'Rf5+'], ['b5b6', 'Kb6'], ['f5f6', 'Rf6+'], ['b6b5', 'Kb5']];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const gameId = `vancura-game-${attempt}`;
    await startGame(db, gameId, { fen: vancura.fen, color: vancura.playerColor });
    await endgames.recordCurriculumStart(db, ids, time, gameId, vancura.id);
    const history = [vancura.fen];
    for (const [index, [uci, san]] of [...cycle, ...cycle].entries()) {
      const before = history.at(-1)!, after = playUci(before, uci!);
      await db.run('INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [`${gameId}-${index}`, gameId, index + 1, index % 2 ? 'WHITE' : 'BLACK', before, after, uci, san]);
      await db.run('UPDATE games SET current_fen = ? WHERE id = ?', [after, gameId]);
      history.push(after);
    }
    expect(evaluateDrawState(history).claimable).toContain('THREEFOLD');
    await db.run("UPDATE games SET status = 'COMPLETED', completed_at = ?, result = '1/2-1/2', termination_reason = 'THREEFOLD_CLAIM' WHERE id = ?", [time.nowIso(), gameId]);
  }
  expect((await endgames.curriculumMastery(db)).get(vancura.id)).toEqual({ cleanCompletions: 3, required: 3, mastered: true });
});
