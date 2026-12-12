import { afterEach, expect, it, vi } from 'vitest';
import { PlayerProfileRepo } from '../../src/data/repositories/playerProfileRepo';
import { StudyService, type StudyDeps } from '../../src/services/studyService';
import type { AnalysisResult } from '../../src/shared/types';
import type { Db } from '../../src/shared/platform';
import { BackupService } from '../../src/services/backup';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { freshDb } from '../shared/testDb';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const DEFAULTS = { depth: 16, movetimeMs: 2000, multiPv: 3, strengthElo: null };
const SAVED = { depth: 20, movetimeMs: 1250, multiPv: 4, strengthElo: 1600 };
const dbs: Db[] = [];

afterEach(async () => { await Promise.all(dbs.splice(0).map((db) => db.close())); });

function searchResult(fen: string): AnalysisResult {
  const [one, two] = fen.includes(' b ') ? ['e7e5', 'c7c5'] : ['e2e4', 'd2d4'];
  return { fen, depth: 14, engine: 'STOCKFISH_WASM', engineVersion: 'Stockfish 19 Lite', bestMove: two!, lines: [
    { multipv: 1, depth: 14, cp: 30, mate: null, moves: [one!] },
    { multipv: 2, depth: 14, cp: 10, mate: null, moves: [two!] },
    { multipv: 3, depth: 14, cp: 0, mate: null, moves: ['a2a8'] },
  ] };
}

async function setup(overrides: Partial<StudyDeps> = {}) {
  const db = await freshDb(); dbs.push(db);
  const time = new FakeTime(), ids = seqIds('lab'), profile = new PlayerProfileRepo(db);
  await profile.ensure('Player', null, time.nowIso());
  const analyse = vi.fn(async (fen: string) => searchResult(fen));
  const limited = vi.fn(async (fen: string) => searchResult(fen));
  const deps: StudyDeps = { db, time, ids, analysis: { analyse }, limitedAnalysis: limited,
    assertAnalysisAllowed: async () => undefined, ...overrides };
  const service = new StudyService(deps), study = await service.createStudy({ title: 'Ideas', fen: START });
  const root = (await service.tree(study.id)).nodes[0]!;
  return { db, time, ids, profile, study, root, service, analyse, limited, reboot: () => new StudyService(deps) };
}

it('keeps validated Lab preferences across service recreation without changing unrelated settings', async () => {
  const f = await setup();
  expect(await f.service.analysisSettings()).toEqual(DEFAULTS);
  await f.profile.updateSettings({ daily_minutes: 37 }, f.time.nowIso());
  await expect(f.service.saveAnalysisSettings(SAVED)).resolves.toEqual(SAVED);
  await expect(f.reboot().analysisSettings()).resolves.toEqual(SAVED);
  expect((await f.profile.get())?.settings.daily_minutes).toBe(37);
  await expect(f.service.saveAnalysisSettings({ ...SAVED, multiPv: 6 })).rejects.toThrow(/candidate lines/i);
  await expect(f.service.saveAnalysisSettings({ ...SAVED, strengthElo: 1319 })).rejects.toThrow(/strength/i);
  await expect(f.reboot().analysisSettings()).resolves.toEqual(SAVED);
});

it('saves and reloads checked White-perspective candidates and the separate limited-strength choice', async () => {
  const f = await setup();
  const node = await f.service.addMove(f.study.id, f.root.id, 'e2e4');
  const result = await f.service.evaluate(f.study.id, node.id, SAVED);
  expect(f.limited).toHaveBeenCalledExactlyOnceWith(node.fen, { depth: 20, movetimeMs: 1250, multiPv: 4 }, 1600);
  expect(f.analyse).not.toHaveBeenCalled();
  expect(result).toMatchObject({ cp: -30, pvUci: ['e7e5'], details: {
    engine: 'STOCKFISH_WASM', strengthElo: 1600, chosenUci: 'c7c5', requestedLines: 4,
    lines: [{ multipv: 1, cp: -30, pvUci: ['e7e5'] }, { multipv: 2, cp: -10, pvUci: ['c7c5'] }],
  } });
  const persisted = (await f.reboot().tree(f.study.id)).nodes.find(({ id }) => id === node.id)?.evaluations;
  expect(persisted).toEqual([result]);
  await f.service.evaluate(f.study.id, node.id);
  expect(f.analyse).toHaveBeenCalledExactlyOnceWith(node.fen, { depth: 16, movetimeMs: 2000, multiPv: 3 });
});

it('labels and persists local and shared Stockfish separately on the same node', async () => {
  const cloud = vi.fn(async (fen: string): Promise<AnalysisResult> => ({ ...searchResult(fen), engine: 'LICHESS_CLOUD' }));
  const f = await setup({ cloud: { evaluate: cloud } });
  await f.service.evaluate(f.study.id, f.root.id, { ...SAVED, source: 'LICHESS_CLOUD' });
  expect(f.limited).not.toHaveBeenCalled();
  expect(cloud).toHaveBeenCalledExactlyOnceWith(START, { multiPv: 4, interactive: true });
  await f.service.evaluate(f.study.id, f.root.id);
  const evaluations = (await f.reboot().tree(f.study.id)).nodes[0]?.evaluations;
  expect(evaluations).toMatchObject([
    { source: 'LICHESS_CLOUD', label: 'Lichess shared Stockfish', details: { engine: 'LICHESS_CLOUD', strengthElo: null, chosenUci: null } },
    { source: 'STOCKFISH', label: 'Stockfish on this device', details: { engine: 'STOCKFISH_WASM' } },
  ]);
  expect(f.service.sources().map(({ id }) => id)).toEqual(['STOCKFISH', 'LICHESS_CLOUD']);
});

it('withholds new results when a game starts during a limited-strength search', async () => {
  let locked = false;
  const f = await setup({
    assertAnalysisAllowed: async () => { if (locked) throw new Error('Finish your live game first.'); },
    limitedAnalysis: async (fen) => { locked = true; return searchResult(fen); },
  });
  await expect(f.service.evaluate(f.study.id, f.root.id, SAVED)).rejects.toThrow(/live game/i);
  expect(await f.db.get('SELECT COUNT(*) n FROM study_evaluations')).toEqual({ n: 0 });
});

it('still reads a legacy single-line evaluation after adding the optional details column', async () => {
  const f = await setup();
  await f.db.run(`INSERT INTO study_evaluations(id,node_id,source,label,cp,mate,depth,pv_uci,created_at)
    VALUES('legacy',?,'STOCKFISH','Old label',30,NULL,12,'["e2e4"]',?)`, [f.root.id, f.time.nowIso()]);
  expect((await f.reboot().tree(f.study.id)).nodes[0]?.evaluations).toMatchObject([{ cp: 30, pvUci: ['e2e4'], depth: 12 }]);
  expect(await f.db.get(`SELECT evaluation_details FROM study_evaluations WHERE id='legacy'`)).toEqual({ evaluation_details: null });
});

it('refuses to restore a secondary stored engine continuation that is illegal', async () => {
  const f = await setup(), target = await freshDb(); dbs.push(target);
  await f.service.evaluate(f.study.id, f.root.id);
  const row = await f.db.get<{ evaluation_details: string }>('SELECT evaluation_details FROM study_evaluations');
  const details = JSON.parse(row!.evaluation_details);
  details.lines[1].pvUci = ['a2a8'];
  await f.db.run('UPDATE study_evaluations SET evaluation_details=?', [JSON.stringify(details)]);
  const makeBackup = (db: Db) => new BackupService({ db, secretStore: new MemorySecretStore(), time: f.time,
    ids: f.ids, openBytes: (bytes) => openSqlJsDb(bytes) });
  const copy = await makeBackup(f.db).exportBackup();
  await expect(makeBackup(target).restoreBackup(copy.bytes)).rejects.toMatchObject({ code: 'BACKUP_INCONSISTENT' });
  expect(await target.get('SELECT COUNT(*) n FROM analysis_studies')).toEqual({ n: 0 });
});
