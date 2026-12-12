import { afterEach, beforeAll, afterAll, expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import { createRepertoire, importRepertoirePgn, getRepertoireNodes, updateBriefing, debriefGame } from '../../src/domain/srsScheduler';
import { importPgn } from '../../src/lichess/gamesSync';
import { readStoredOpeningDebrief, readStoredOpeningDebriefs } from '../../src/integration/openingDebrief';
import { createRealServices } from '../../src/integration/realServices';
import { createRealTraining } from '../../src/integration/realTraining';
import { TrainingServices } from '../../src/services/trainingServices';
import { EngineBridge } from '../../src/engine/engineBridge';
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { recordLineTest } from '../../src/domain/openingsLab';
import type { Db } from '../../src/shared/platform';
import type { UciEngine } from '../../src/shared/types';

const dbs: Db[] = [], disposers: (() => void)[] = [];
let engine: UciEngine;
beforeAll(async () => { engine = await createNodeEngine(); }, 60000);
afterAll(async () => { await engine.quit(); });
afterEach(async () => { disposers.splice(0).forEach((dispose) => dispose()); await Promise.all(dbs.splice(0).map((db) => db.close())); });

async function fixture() {
  const db = await freshDb(); dbs.push(db); const time = new FakeTime(), ids = seqIds('ordinary');
  let round = 0;
  const repertoire = async (name = 'Italian', pgn = '1. e4 e5 2. Nf3 Nc6 *') => {
    const id = await createRepertoire(db, ids, time, { name, color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
    await importRepertoirePgn(db, ids, time, id, pgn);
    for (const node of await getRepertoireNodes(db, id)) await updateBriefing(db, node.id, { summary: `Prepared idea for ${node.san}.` });
    return id;
  };
  const game = async (moves: string, playerColor: 'WHITE' | 'BLACK' = 'WHITE', extra = '') => {
    const imported = await importPgn(db, `[Event "Local ordinary"]\n[Round "${++round}"]\n[White "Alice"]\n[Black "Bob"]\n[Result "1-0"]\n${extra}\n${moves} 1-0`, { playerColor }, { ids, time });
    if (imported.errors.length || !imported.gameIds[0]) throw new Error(JSON.stringify(imported));
    const id = imported.gameIds[0];
    if (!extra) await debriefGame(db, id);
    else await db.run("UPDATE games SET repertoire_exit_ply=1,repertoire_exit_by='OPPONENT' WHERE id=?", [id]);
    return id;
  };
  return { db, time, ids, repertoire, game };
}

it('exposes ordinary imported player and opponent deviations with the exact prepared move and authored idea', async () => {
  const f = await fixture(); await f.repertoire();
  const player = await f.game('1. e4 e5 2. Nc3 Nc6');
  expect(await readStoredOpeningDebrief(f.db, player)).toMatchObject({ gameId: player, exitPly: 3, deviatedBy: 'PLAYER', playedSan: 'Nc3', bookSan: 'Nf3', idea: 'Prepared idea for Nf3.' });
  const opponent = await f.game('1. e4 c5 2. Nf3 Nc6');
  expect(await readStoredOpeningDebrief(f.db, opponent)).toMatchObject({ gameId: opponent, exitPly: 2, deviatedBy: 'OPPONENT', playedSan: 'c5', bookSan: 'e5', idea: 'Prepared idea for e5.' });
});

it('does not invent one preferred move when active preparation has two alternatives', async () => {
  const f = await fixture(); await f.repertoire('Two choices', '1. e4 e5 2. Nf3 (2. Bc4) *');
  const id = await f.game('1. e4 e5 2. Nc3 Nc6');
  const report = await readStoredOpeningDebrief(f.db, id);
  expect(report).toMatchObject({ exitPly: 3, playedSan: 'Nc3', deviatedBy: 'PLAYER' });
  expect(report.bookSan).toBeUndefined(); expect(report.idea).toBeUndefined();
});

it('does not invent an idea when preparation is absent, inactive or has conflicting authored explanations', async () => {
  const f = await fixture(); const a = await f.repertoire(), id = await f.game('1. e4 e5 2. Nc3 Nc6');
  const b = await f.repertoire('Other Italian');
  const nf3 = (await getRepertoireNodes(f.db, b)).find((node) => node.san === 'Nf3')!;
  await updateBriefing(f.db, nf3.id, { summary: 'A distinct authored objective.' });
  expect(await readStoredOpeningDebrief(f.db, id)).toMatchObject({ bookSan: 'Nf3' });
  expect((await readStoredOpeningDebrief(f.db, id)).idea).toBeUndefined();
  await f.db.run('UPDATE repertoires SET is_active=0 WHERE id IN (?,?)', [a,b]);
  const missing = await readStoredOpeningDebrief(f.db, id); expect(missing.bookSan).toBeUndefined(); expect(missing.idea).toBeUndefined();
});

it('refuses unfinished games and does not attach standard-opening advice to a custom start', async () => {
  const f = await fixture(); await f.repertoire();
  await f.db.run("INSERT INTO games(id,source,player_color,opponent_name,time_control_initial_sec,time_control_increment_sec,current_fen,white_clock_ms,black_clock_ms,status,started_at) VALUES('active','IN_APP_SPARRING','WHITE','Computer',600,0,?,60000,60000,'ACTIVE',?)", ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', f.time.nowIso()]);
  await expect(readStoredOpeningDebrief(f.db, 'active')).rejects.toThrow(/finish/i);
  await f.db.run("UPDATE games SET status='COMPLETED' WHERE id='active'");
  const custom = await f.game('7... e5 8. Nf3', 'WHITE', '[SetUp "1"]\n[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 7"]');
  expect((await readStoredOpeningDebrief(f.db, custom)).bookSan).toBeUndefined();
});

it('keeps new debrief reads behind both pre-read and post-read fair-play guards', async () => {
  const f = await fixture(); await f.repertoire(); const id = await f.game('1. e4 e5 2. Nc3 Nc6');
  let calls = 0;
  const training = createRealTraining({ db: f.db, time: f.time, ids: f.ids, training: new TrainingServices({ db: f.db, time: f.time, ids: f.ids }),
    tablebase: { probe: async () => null }, isOnline: async () => false, assertAnalysisAllowed: async () => { if (++calls >= 2) throw new Error('Fair play became locked.'); },
    runBenchmark: async () => { throw new Error('unused'); }, budgets: () => undefined, onCalibrationChanged: async () => {}, notImplemented: (name) => new Error(name) });
  await expect(training.openings.debriefs()).rejects.toThrow(/Fair play/); expect(calls).toBe(2);
  expect((await f.db.get<{ n: number }>('SELECT COUNT(*) n FROM games WHERE id=?', [id]))?.n).toBe(1);
});

it('loads twenty ordinary debriefs with a constant four-query budget and one preparation scan', async () => {
  const f = await fixture(); await f.repertoire();
  for (let i = 0; i < 20; i++) await f.game('1. e4 e5 2. Nc3 Nc6');
  const queries: string[] = [];
  const counted: Db = { ...f.db, all: async <T>(sql: string, params?: unknown[]) => { queries.push(sql); return f.db.all<T>(sql, params); },
    get: async <T>(sql: string, params?: unknown[]) => { queries.push(sql); return f.db.get<T>(sql, params); } };
  const training = createRealTraining({ db: counted, time: f.time, ids: f.ids, training: new TrainingServices({ db: counted, time: f.time, ids: f.ids }),
    tablebase: { probe: async () => null }, isOnline: async () => false, assertAnalysisAllowed: async () => {},
    runBenchmark: async () => { throw new Error('unused'); }, budgets: () => undefined, onCalibrationChanged: async () => {}, notImplemented: (name) => new Error(name) });
  const reports = await training.openings.debriefs(); expect(reports).toHaveLength(20);
  expect(reports.every((report) => report.bookSan === 'Nf3')).toBe(true);
  expect(queries.filter((sql) => sql.includes('FROM repertoire_nodes'))).toHaveLength(1);
  expect(queries).toHaveLength(4);
});

it('retains neutral actors for an ended preparation prefix and for absent preparation', async () => {
  const f = await fixture(); await f.repertoire('Short line', '1. e4 e5 *');
  const ended = await f.game('1. e4 e5 2. Nf3 Nc6');
  expect(await readStoredOpeningDebrief(f.db, ended)).toMatchObject({ exitPly: 3, deviatedBy: 'NONE', playedSan: 'Nf3' });
  await f.db.run('UPDATE repertoires SET is_active=0');
  const absent = await f.game('1. d4 d5');
  expect(await readStoredOpeningDebrief(f.db, absent)).toMatchObject({ exitPly: 1, deviatedBy: 'NONE', playedSan: 'd4' });
});

it('indexes colour separately and does not enrich an old neutral exit from another game in the same batch', async () => {
  const f = await fixture(); const white = await f.repertoire('Short', '1. e4 e5 *');
  const old = await f.game('1. e4 e5 2. Nc3 Nc6');
  await importRepertoirePgn(f.db, f.ids, f.time, white, '1. e4 e5 2. Nf3 Nc6 *');
  const black = await createRepertoire(f.db, f.ids, f.time, { name: 'Black plan', color: 'BLACK', coverage: 'BLACK_VS_E4', arsenalType: 'CLASSICAL_PRIMARY' });
  await importRepertoirePgn(f.db, f.ids, f.time, black, '1. e4 e5 2. Bc4 Nc6 *');
  const current = await f.game('1. e4 e5 2. Nc3 Nc6');
  const [neutral, deviation] = await readStoredOpeningDebriefs(f.db, [old, current]);
  expect(neutral).toMatchObject({ deviatedBy: 'NONE', exitPly: 3 }); expect(neutral?.bookSan).toBeUndefined();
  expect(deviation).toMatchObject({ deviatedBy: 'PLAYER', bookSan: 'Nf3' });
});

it('shows current unique preparation without changing the stored departure actor and ply', async () => {
  const f = await fixture(); const original = await f.repertoire(); const id = await f.game('1. e4 e5 2. Nc3 Nc6');
  await f.db.run('UPDATE repertoires SET is_active=0 WHERE id=?', [original]);
  await f.repertoire('Changed preparation', '1. e4 e5 2. Bc4 Nc6 *');
  expect(await readStoredOpeningDebrief(f.db, id)).toMatchObject({ exitPly: 3, deviatedBy: 'PLAYER', playedSan: 'Nc3', bookSan: 'Bc4', idea: 'Prepared idea for Bc4.' });
});

it('uses the registered selected Line-Test path in Review even when another active repertoire matches deeper', async () => {
  const f = await fixture(); const selected = await f.repertoire('Selected path');
  await f.repertoire('Other path', '1. e4 e5 2. Bc4 Nc6 *');
  const id = await f.game('1. e4 e5 2. Bc4 Nc6');
  const nodes = await getRepertoireNodes(f.db, selected), parents = new Set(nodes.map((node) => node.parent_id));
  const leaf = nodes.find((node) => !parents.has(node.id))!;
  await recordLineTest(f.db, f.ids.newId(), id, leaf.id, f.time.nowIso());
  const handle = await createRealServices({ db: f.db, time: f.time, ids: f.ids, engine: new EngineBridge({ wasm: async () => engine }), secrets: new MemorySecretStore(),
    http: { request: async () => { throw new Error('No external HTTP allowed'); } }, connectivity: { isOnline: async () => false }, openBytes: (bytes) => openSqlJsDb(bytes),
    seedContent: async () => {}, seedDefaultSets: false, analyseOnStart: false, maintenanceOnStart: false, timers: { setInterval: () => 1, clearInterval: () => {} } });
  disposers.push(handle.dispose);
  const expected = { exitPly: 3, deviatedBy: 'PLAYER', playedSan: 'Bc4', bookSan: 'Nf3', lineTest: { lineId: leaf.id, completedLine: false } };
  expect((await handle.services.gameService.getReview(id)).openingDebrief).toMatchObject(expected);
  expect(await handle.services.training.openings.debriefs()).toContainEqual(expect.objectContaining({ gameId: id, ...expected }));
});

it('wires ordinary debrief enrichment through both real Review and Openings facades with local live-game blocking', async () => {
  const f = await fixture(); await f.repertoire(); const id = await f.game('1. e4 e5 2. Nc3 Nc6');
  const handle = await createRealServices({ db: f.db, time: f.time, ids: f.ids, engine: new EngineBridge({ wasm: async () => engine }), secrets: new MemorySecretStore(),
    http: { request: async () => { throw new Error('No external HTTP allowed'); } }, connectivity: { isOnline: async () => false }, openBytes: (bytes) => openSqlJsDb(bytes),
    seedContent: async () => {}, seedDefaultSets: false, analyseOnStart: false, maintenanceOnStart: false, timers: { setInterval: () => 1, clearInterval: () => {} } });
  disposers.push(handle.dispose);
  expect((await handle.services.gameService.getReview(id)).openingDebrief).toMatchObject({ bookSan: 'Nf3', idea: 'Prepared idea for Nf3.' });
  expect(await handle.services.training.openings.debriefs()).toContainEqual(expect.objectContaining({ gameId: id, bookSan: 'Nf3', idea: 'Prepared idea for Nf3.' }));
  await f.db.run("INSERT INTO games(id,source,player_color,opponent_name,time_control_initial_sec,time_control_increment_sec,current_fen,white_clock_ms,black_clock_ms,status,started_at) VALUES('late-active','IN_APP_SPARRING','WHITE','Computer',600,0,?,60000,60000,'ACTIVE',?)", ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', f.time.nowIso()]);
  await expect(handle.services.gameService.getReview(id)).rejects.toThrow(/locked/i);
  await expect(handle.services.training.openings.debriefs()).rejects.toThrow(/locked/i);
});
