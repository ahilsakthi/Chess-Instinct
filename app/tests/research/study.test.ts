import { beforeEach, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertGame, insertSparringGame, seqIds } from '../training/helpers';
import { StudyService } from '../../src/services/studyService';
import { parsePgn } from 'chessops/pgn';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
async function setup() {
  const db = await freshDb();
  await db.exec(readFileSync(new URL('../../src/data/migrations/009_analysis_research.sql', import.meta.url), 'utf8'));
  let locked = false;
  const deps = { db, time: new FakeTime(), ids: seqIds('study'), assertAnalysisAllowed: async () => { if (locked) throw new Error('Finish the live game first.'); },
    analysis: { analyse: async (fen: string) => ({ fen, depth: 16, engine: 'STOCKFISH_WASM' as const, lines: [{ moves: fen.split(' ')[1] === 'b' ? ['e7e5'] : ['e2e4'], cp: 30, mate: null, depth: 16, multipv: 1 }] }) } };
  return { db, s: new StudyService(deps), boot: () => new StudyService(deps), lock: () => { locked = true; } };
}

it('persists real branching analysis, comments, legal moves and correctly signed evaluations', async () => {
  const { s, boot } = await setup(), study = await s.createStudy({ title: 'My ideas', fen: START });
  const root = (await s.tree(study.id)).nodes.find((n) => n.parentId === null)!;
  const e4 = await s.addMove(study.id, root.id, 'e2e4');
  await s.addMove(study.id, root.id, 'd2d4');
  await s.comment(study.id, e4.id, 'I want space in the middle.');
  expect(await s.evaluate(study.id, e4.id, {})).toMatchObject({ cp: -30, source: 'STOCKFISH', depth: 16 });
  const tree = await boot().tree(study.id);
  expect(tree.nodes).toHaveLength(3);
  expect(tree.nodes.find((n) => n.id === e4.id)!.comment).toContain('space');
  expect(parsePgn(await s.exportPgn(study.id))[0]!.moves.children.map((n) => n.data.san)).toEqual(['e4','d4']);
  expect(await s.exportFen(study.id, e4.id)).toContain(' b ');
  await expect(s.addMove(study.id, e4.id, 'd2d4')).rejects.toThrow(/legal/i);
});

it('merges collection membership without deleting source collections or duplicating games', async () => {
  const { db, s } = await setup();
  await insertGame(db, { id: 'g', completedAt: '2026-12-10T00:00:00Z' });
  const a = await s.createCollection('Club games'), b = await s.createCollection('My favourites');
  await s.addGames(a.id, ['g']); await s.addGames(b.id, ['g']);
  expect(await s.mergeCollections(a.id, [b.id])).toMatchObject({ added: 0 });
  expect(await s.collections()).toHaveLength(2);
  expect(await s.games({ collectionId: a.id })).toHaveLength(1);
});

it('refuses free-FEN engine access and cached tree output while a human or bot live lock is active', async () => {
  const { s, lock } = await setup(), study = await s.createStudy({ title: 'Ideas', fen: START });
  lock();
  await expect(s.createStudy({ title: 'Unsafe', fen: START })).rejects.toThrow(/live/);
  await expect(s.tree(study.id)).rejects.toThrow(/live/);
});

it('checks the live lock again after asynchronous database reads before exposing saved engine output', async () => {
  const { s, lock } = await setup(), study = await s.createStudy({ title: 'Ideas', fen: START });
  const reading = s.tree(study.id);
  queueMicrotask(lock);
  await expect(reading).rejects.toThrow(/live/);
});

it('keeps opening popularity denominators across the collection when filtering to one opening', async () => {
  const { db, s } = await setup();
  for (const [id, eco] of [['a','C50'],['b','D00']]) {
    await insertGame(db, { id: id!, completedAt: '2026-12-10T00:00:00Z' });
    await db.run('UPDATE games SET eco_code=? WHERE id=?', [eco,id]);
  }
  expect(await s.openingTrends({ eco: 'C50' })).toMatchObject([{ eco:'C50',games:1,sharePct:50 }]);
});
it('rejects impossible calendar dates instead of silently filtering everything away', async () => {
  const { s } = await setup();
  await expect(s.games({ fromDate:'2026-02-31' })).rejects.toThrow(/date/i);
});

it('saves legal analysis branches atomically and preserves shared prefixes, mainline order and original moves', async () => {
  const { db, s, boot } = await setup();
  await insertSparringGame(db, { id:'branch', at:'2026-12-12T00:00:00Z', result:'1-0', playerMoves:2 });
  const source = { title:'Review', gameId:'branch' };
  const branches = [
    { fromPly:0, moves:['b1a3','e7e5'] }, { fromPly:1, moves:['e7e5','e2e4'] },
    { fromPly:0, moves:['d2d4'] }, { fromPly:0, moves:['d2d4'] },
  ];
  const saved = await s.createStudy({ ...source, branches });
  const tree = await boot().tree(saved.id);
  expect(tree.nodes).toHaveLength(7);
  const pgn = parsePgn(await s.exportPgn(saved.id))[0]!.moves;
  expect(pgn.children.map(n => n.data.san)).toEqual(['Na3','d4']);
  expect(pgn.children[0]!.children.map(n => n.data.san)).toEqual(['Na6','e5']);
  expect((await db.all('SELECT * FROM game_moves WHERE game_id=?',['branch']))).toHaveLength(3);
  for (const bad of [{fromPly:4,moves:['d2d4']},{fromPly:1,moves:['e2e4']}]) {
    await expect(s.createStudy({ ...source, branches:[...branches,bad] })).rejects.toThrow();
  }
  expect(await s.studies()).toHaveLength(1);
});

it('returns a successful save receipt even if a live game starts immediately after commit', async () => {
  const {db} = await setup();
  let locked = false;
  const service = new StudyService({
    db, time:new FakeTime(), ids:seqIds('receipt'),
    assertAnalysisAllowed: async () => { if (locked) throw new Error('Live game'); },
    analysis: { analyse:async () => { throw new Error('No engine expected'); } },
    mutation:async (edit,prepare) => { await prepare?.(); const result = await db.transaction(edit); locked=true; return result; },
  });
  const saved = await service.createStudy({title:'My game'});
  expect(await service.studies()).toEqual([saved]);
  await expect(service.tree(saved.id)).rejects.toThrow('Live game');
});
