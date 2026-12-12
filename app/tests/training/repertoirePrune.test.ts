import { expect, it } from 'vitest';
import { createRealServices } from '../../src/integration/realServices';
import { createRealTraining } from '../../src/integration/realTraining';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { EngineBridge } from '../../src/engine/engineBridge';
import { TrainingServices } from '../../src/services/trainingServices';
import * as openings from '../../src/domain/openingsLab';
import { arsenalRetention, getRepertoireNodes, reviewNode, START_FEN } from '../../src/domain/srsScheduler';
import { playUci } from '../../src/domain/drawRules';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';
import type { Db } from '../../src/shared/platform';
import type { UciEngine } from '../../src/shared/types';
import { MemorySecretStore, firstLegal } from '../data/helpers';

async function setup() {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('prune');
  const training = new TrainingServices({ db, time, ids });
  const repertoireId = await training.repertoire.create({ name: 'White', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
  await training.repertoire.importPgn(repertoireId, '1. e4 e5 (1... c5 2. Nc3) 2. Nf3 *');
  const nodes = await getRepertoireNodes(db, repertoireId);
  const boot = () => createRealTraining({ db, time, ids, training, tablebase: { probe: async () => null },
    isOnline: async () => true, runBenchmark: async () => { throw new Error('Benchmark is outside this test'); },
    budgets: () => undefined, onCalibrationChanged: async () => {}, notImplemented: (method) => new Error(method) });
  return { db, time, ids, training, boot, repertoireId, tail: nodes.find((n) => n.san === 'Nf3')!, sibling: nodes.find((n) => n.san === 'Nc3')!, root: nodes[0]! };
}

async function startLineTest(db: Db, gameId: string) {
  await db.run(`INSERT INTO games (id, source, player_color, opponent_name, time_control_initial_sec, time_control_increment_sec,
    starting_fen, current_fen, white_clock_ms, black_clock_ms)
    VALUES (?, 'IN_APP_LINE_TEST', 'WHITE', 'Test engine', 180, 0, ?, ?, 180000, 180000)`, [gameId, START_FEN, START_FEN]);
}

it('archives exactly one leaf and its recall evidence, then removes it from current opening practice', async () => {
  const { db, time, ids, boot, repertoireId, tail, sibling, root } = await setup();
  await reviewNode(db, ids, time, tail.id, tail.uci);
  time.advanceDays(1);
  await reviewNode(db, ids, time, tail.id, tail.uci);
  const services = boot();
  await services.repertoire.pruneLeaf!(repertoireId, tail.id);
  await services.repertoire.pruneLeaf!(repertoireId, tail.id);
  const current = await services.repertoire.tree!(repertoireId);
  expect(current.map((node) => node.id)).toContain(root.id);
  expect(current.map((node) => node.id)).toContain(sibling.id);
  expect(current.map((node) => node.id)).not.toContain(tail.id);
  expect((await services.repertoire.lines!(repertoireId)).map((line) => line.lineId)).not.toContain(tail.id);
  expect(await db.get('SELECT version FROM repertoires WHERE id = ?', [repertoireId])).toEqual({ version: 3 });
  expect(await db.get(`SELECT json_extract(detail, '$.node.id') AS node, json_array_length(detail, '$.reviews') AS retained
    FROM audit_log WHERE event = 'REPERTOIRE_LEAF_PRUNED'`)).toEqual({ node: tail.id, retained: 1 });
});

it('refreshes the pruned set’s stored first-try retention, including when no reviews remain', async () => {
  const { db, time, ids, training, boot, repertoireId, tail, sibling } = await setup();
  const foreign = await training.repertoire.create({ name: 'Solid', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'BULLETPROOF_SOLID' });
  for (const move of [tail, sibling]) await reviewNode(db, ids, time, move.id, move.uci);
  time.advanceDays(1);
  await reviewNode(db, ids, time, tail.id, tail.uci);
  await reviewNode(db, ids, time, sibling.id, 'g1f3');
  await arsenalRetention(db, time);
  const other = await db.get('SELECT retention_pct, updated_at FROM repertoires WHERE id = ?', [foreign]);
  const service = boot().repertoire;
  const retention = async () => (await service.list()).find((set) => set.id === repertoireId)?.retentionPct;
  expect(await retention()).toBe(50);

  time.advanceDays(1);
  await service.pruneLeaf!(repertoireId, tail.id);
  expect(await retention()).toBe(0);
  await service.pruneLeaf!(repertoireId, sibling.id);
  expect(await retention()).toBeNull();
  expect(await db.get('SELECT retention_pct, updated_at FROM repertoires WHERE id = ?', [foreign])).toEqual(other);
});

it('protects other arsenals, parents and a live line test from pruning', async () => {
  const { db, time, ids, training, repertoireId, tail, root } = await setup();
  const foreign = await training.repertoire.create({ name: 'Solid', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'BULLETPROOF_SOLID' });
  await expect(openings.pruneTreeLeaf(db, ids, time, foreign, tail.id)).rejects.toThrow(/opening set/i);
  await expect(openings.pruneTreeLeaf(db, ids, time, repertoireId, root.id)).rejects.toThrow(/last move|end of a line/i);
  await startLineTest(db, 'live');
  await openings.recordLineTest(db, 'link-live', 'live', tail.id, time.nowIso());
  await expect(openings.pruneTreeLeaf(db, ids, time, repertoireId, tail.id)).rejects.toThrow(/line test/i);
  expect(await db.get('SELECT version FROM repertoires WHERE id = ?', [repertoireId])).toEqual({ version: 2 });
});

it('accepts the native SQLite change count when removing a reviewed move', async () => {
  const { db, time, ids, repertoireId, tail } = await setup();
  await reviewNode(db, ids, time, tail.id, tail.uci);
  time.advanceDays(1);
  await reviewNode(db, ids, time, tail.id, tail.uci);
  // The Android SQLite plugin reports total_changes(), including foreign-key cascades.
  const countsCascades: Db = { ...db, transaction: (fn) => db.transaction((tx) => fn({ ...tx, async run(sql, params) {
    const before = await tx.get<{ n: number }>('SELECT total_changes() AS n');
    await tx.run(sql, params);
    const after = await tx.get<{ n: number }>('SELECT total_changes() AS n');
    return { changes: after!.n - before!.n };
  } })) };

  await expect(openings.pruneTreeLeaf(countsCascades, ids, time, repertoireId, tail.id)).resolves.toBeUndefined();
  expect(await db.get('SELECT id FROM repertoire_nodes WHERE id = ?', [tail.id])).toBeUndefined();
});

it('retains completed line-test explanations after pruning and rejects a stale new launch', async () => {
  const { db, time, ids, repertoireId, tail } = await setup();
  await startLineTest(db, 'old');
  await openings.recordLineTest(db, 'link-old', 'old', tail.id, time.nowIso());
  let fen = START_FEN;
  for (const [index, [uci, san]] of [['e2e4', 'e4'], ['e7e5', 'e5'], ['f1c4', 'Bc4']].entries()) {
    const after = playUci(fen, uci!);
    await db.run('INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [`old-move-${index}`, 'old', index + 1, index % 2 ? 'BLACK' : 'WHITE', fen, after, uci, san]);
    await db.run("UPDATE games SET current_fen = ? WHERE id = 'old'", [after]);
    fen = after;
  }
  await db.run("UPDATE games SET status = 'COMPLETED', result = '1-0' WHERE id = 'old'");
  await openings.pruneTreeLeaf(db, ids, time, repertoireId, tail.id);
  expect(await openings.lineTestReport(db, 'old', tail.id)).toMatchObject({ exitPly: 3, deviatedBy: 'PLAYER', playedSan: 'Bc4', bookSan: 'Nf3', completedLine: false });
  expect(await openings.lineTestBookMove(db, tail.id, [START_FEN], 'WHITE')).toBeNull();

  await startLineTest(db, 'stale');
  await expect(openings.recordLineTest(db, 'link-stale', 'stale', tail.id, time.nowIso())).rejects.toThrow(/no longer available/i);
});

it('rolls back a production Line-Test launch from a pruned selection', async () => {
  const { db, time, ids, repertoireId, tail, sibling } = await setup();
  const engine: UciEngine = { impl: 'STOCKFISH_WASM', async init() {}, async setOption() {}, async newGame() {}, async stop() {}, async quit() {},
    async analyse(fen, limits) { return { fen, depth: limits.depth ?? 4, engine: 'STOCKFISH_WASM', engineVersion: 'prune-test',
      lines: [{ cp: 0, mate: null, depth: limits.depth ?? 4, multipv: 1, moves: [firstLegal(fen)] }] }; } };
  const handle = await createRealServices({ db, time, ids, engine: new EngineBridge({ wasm: async () => engine }), secrets: new MemorySecretStore(),
    http: { async request() { return { status: 503, headers: {}, body: '' }; } }, connectivity: { async isOnline() { return true; } },
    openBytes: (bytes) => openSqlJsDb(bytes), analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false,
    timers: { setInterval: () => 0, clearInterval: () => undefined } });
  try {
    const { gameService, training } = handle.services;
    await training.repertoire.pruneLeaf!(repertoireId, tail.id);
    const options = { mode: 'LINE_TEST', engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'WHITE',
      timeControl: { initialSec: 180, incrementSec: 2 }, startingFen: START_FEN } as const;
    await expect(gameService.createGame({ ...options, lineTestId: tail.id })).rejects.toThrow(/no longer available/i);
    expect(await gameService.getActiveGame()).toBeNull();

    const retry = await gameService.createGame(options);
    expect(retry.status).toBe('ACTIVE');
    expect(await openings.lineTestFor(db, retry.id)).toBeNull();
    await expect(training.repertoire.pruneLeaf!(repertoireId, sibling.id)).resolves.toBeUndefined();
    expect((await gameService.getActiveGame())?.id).toBe(retry.id);
  } finally {
    await handle.idle();
    handle.dispose();
    await db.close();
  }
});
