import { vi } from 'vitest';
import { LocalPlay } from '../../src/services/localPlay';
import { WatchPlay } from '../../src/services/watchPlay';
import { StudyService } from '../../src/services/studyService';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';
import migration from '../../src/data/migrations/011_local_play.sql?raw';
import type { EngineMoveProvider } from '../../src/shared/ports';

async function fixture() {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('local');
  if ((await db.get<{ user_version: number }>('PRAGMA user_version'))!.user_version < 11) await db.exec(migration);
  const guard = vi.fn(async () => undefined);
  const study = new StudyService({ db, time, ids, assertAnalysisAllowed: guard, analysis: { analyse: async () => { throw new Error('Unused'); } } });
  const engine: EngineMoveProvider = { chooseMove: vi.fn(async () => ({ uci: 'e2e4', impl: 'STOCKFISH_LIMITED' as const })) };
  return { db, time, ids, study, engine, guard, watch: new WatchPlay({ db, time, ids, study, engine, assertAnalysisAllowed: guard }) };
}

test('computer watch persists only a study branch, uses the selected policy, and pauses across restart', async () => {
  const f = await fixture();
  const run = await f.watch.start({ whiteBotId: 'pip', blackBotId: 'milo' });
  expect(run.status).toBe('PAUSED');
  await f.watch.resume(run.id);
  const played = await f.watch.step(run.id);
  expect(played.plies).toBe(1);
  expect(played.fen.split(' ')[1]).toBe('b');
  expect(f.engine.chooseMove).toHaveBeenCalledWith(expect.objectContaining({ casualBotId: 'pip', mode: 'COACHING' }));
  expect(await f.db.all('SELECT id FROM games')).toHaveLength(0);
  expect((await f.study.tree(run.studyId)).nodes).toHaveLength(2);
  const restart = new WatchPlay({ ...f, assertAnalysisAllowed: f.guard });
  expect((await restart.current(run.id)).status).toBe('PAUSED');
  const stopped = await restart.stop(run.id);
  expect(stopped.reason).toMatch(/Stopped/);
  expect(stopped.result).toBe('*');
});

test('watch refuses engine help under the global live-game lock and retains the prior board', async () => {
  const f = await fixture(), run = await f.watch.start({ whiteBotId: 'pip', blackBotId: 'pip' });
  await f.watch.resume(run.id);
  f.guard.mockRejectedValue(new Error('Finish the live game first.'));
  await expect(f.watch.step(run.id)).rejects.toThrow(/live game/);
  expect(f.engine.chooseMove).not.toHaveBeenCalled();
  f.guard.mockResolvedValue(undefined);
  expect((await f.watch.current(run.id)).plies).toBe(0);
});

test('pausing during an engine search discards the stale result', async () => {
  const f = await fixture(), run = await f.watch.start({ whiteBotId: 'pip', blackBotId: 'pip' });
  let release!: (value: { uci: string; impl: 'STOCKFISH_LIMITED' }) => void;
  f.engine.chooseMove = vi.fn(() => new Promise<{ uci: string; impl: 'STOCKFISH_LIMITED' }>((r) => { release = r; }));
  await f.watch.resume(run.id);
  const pending = f.watch.step(run.id);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await f.watch.pause(run.id);
  release({ uci: 'e2e4', impl: 'STOCKFISH_LIMITED' });
  expect((await pending).plies).toBe(0);
  expect((await f.study.tree(run.studyId)).nodes).toHaveLength(1);
});

test('two-player commands require an explicit marker and never call the engine', async () => {
  const f = await fixture(), commit = vi.fn(), finish = vi.fn();
  const local = new LocalPlay({ db: f.db, time: f.time, gameCore: { commitLocalPly: commit, finishLocalGame: finish } });
  await expect(local.commit({ gameId: 'absent', uci: 'e2e4', clientMoveId: 'a' })).rejects.toThrow(/two-player/);
  expect(commit).not.toHaveBeenCalled();
  await expect(local.setup('absent')).rejects.toThrow(/active/);
});

test('watch rejects invalid setup and recognises a finished board without calling the engine', async () => {
  const f = await fixture();
  await expect(f.watch.start({ whiteBotId: 'unknown',blackBotId: 'pip' })).rejects.toThrow(/Choose/);
  await expect(f.watch.start({ whiteBotId: 'pip',blackBotId: 'pip',fen: 'broken' })).rejects.toThrow();
  expect(await f.db.all('SELECT id FROM analysis_studies')).toHaveLength(0);
  const done = await f.watch.start({ whiteBotId: 'pip',blackBotId: 'pip',fen: '7k/6Q1/5K2/8/8/8/8/8 b - - 0 1' });
  expect(done.status).toBe('COMPLETED'); expect(done.result).toBe('1-0');
  expect((await f.watch.resume(done.id)).status).toBe('COMPLETED');
  expect(f.engine.chooseMove).not.toHaveBeenCalled();
});

test('a human live lock appearing during search prevents a watch move from being saved or exposed', async () => {
  const f = await fixture(), run = await f.watch.start({ whiteBotId: 'pip',blackBotId: 'pip' });
  await f.watch.resume(run.id);
  f.engine.chooseMove = vi.fn(async () => { f.guard.mockRejectedValue(new Error('Live game in progress.')); return { uci: 'e2e4',impl: 'STOCKFISH_LIMITED' as const }; });
  await expect(f.watch.step(run.id)).rejects.toThrow(/Live game/);
  f.guard.mockResolvedValue(undefined);
  expect((await f.watch.current(run.id)).status).toBe('PAUSED');
  expect((await f.study.tree(run.studyId)).nodes).toHaveLength(1);
});
