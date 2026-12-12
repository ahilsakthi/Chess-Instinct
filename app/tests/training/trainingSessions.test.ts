import { expect, it } from 'vitest';
import { createRealTraining } from '../../src/integration/realTraining';
import { TrainingServices } from '../../src/services/trainingServices';
import { buildSessionItems, getRepertoireNodes, reviewNode, START_FEN } from '../../src/domain/srsScheduler';
import * as openings from '../../src/domain/openingsLab';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';

async function setup() {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('sessions');
  const training = new TrainingServices({ db, time, ids });
  const boot = () => createRealTraining({ db, time, ids, training, tablebase: { probe: async () => null },
    isOnline: async () => true, runBenchmark: async () => { throw new Error('Benchmark is outside this test'); },
    budgets: () => undefined, onCalibrationChanged: async () => {}, notImplemented: (method) => new Error(method) });
  return { db, time, ids, training, boot };
}

it('practises one chosen line in move order even when its learned cards are not due', async () => {
  const { db, time, ids, training } = await setup();
  const repertoireId = await training.repertoire.create({ name: 'White', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
  await training.repertoire.importPgn(repertoireId, '1. e4 e5 (1... c5 2. Nc3) 2. Nf3 *');
  const nodes = await getRepertoireNodes(db, repertoireId);
  const root = nodes.find((node) => node.san === 'e4')!;
  await reviewNode(db, ids, time, root.id, root.uci);
  const chosen = nodes.find((node) => node.san === 'Nf3')!;

  const options = { repertoireId, lineIds: [chosen.id] };
  const cards = await buildSessionItems(db, time, options);
  expect(cards).toMatchObject([{ nodeId: root.id, isNew: false }, { nodeId: chosen.id, isNew: true }]);
});

it('orders line retention by first-try recall and sends selected paths through the facade', async () => {
  const { db, time, ids, training, boot } = await setup();
  const repertoireId = await training.repertoire.create({ name: 'White', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
  await training.repertoire.importPgn(repertoireId, '1. e4 e5 (1... c5 2. Nc3) 2. Nf3 *');
  const nodes = await getRepertoireNodes(db, repertoireId);
  const strong = nodes.find((node) => node.san === 'Nf3')!;
  const weak = nodes.find((node) => node.san === 'Nc3')!;
  for (const card of [strong, weak]) await reviewNode(db, ids, time, card.id, card.uci);
  time.advanceDays(1);
  await reviewNode(db, ids, time, strong.id, strong.uci);
  await reviewNode(db, ids, time, weak.id, 'g1f3');
  const services = boot();

  expect(await services.repertoire.lines!(repertoireId)).toMatchObject([
    { lineId: weak.id, sanLine: ['e4', 'c5', 'Nc3'], retentionPct: 0, reviews: 1 },
    { lineId: strong.id, sanLine: ['e4', 'e5', 'Nf3'], retentionPct: 100, reviews: 1 },
  ]);
  const options = { repertoireId, lineIds: [weak.id] };
  const session = await services.srs.buildSession(options);
  expect(session.cards.map((card) => card.nodeId)).toEqual([nodes[0]!.id, weak.id]);
  const first = session.cards[0]!;
  expect(first).toMatchObject({ firstTime: true, expectedUci: 'e2e4', expectedSan: 'e4' });
  await services.srs.review(first.nodeId, first.expectedUci!);
  expect(await db.get('SELECT COUNT(*) AS n FROM srs_review_log WHERE repertoire_node_id = ?', [first.nodeId])).toEqual({ n: 0 });
});

it('starts the stored dossier drills after service restart', async () => {
  const { boot } = await setup();
  const pgnText = '[White "Rival"]\n[Black "Other"]\n[Result "0-1"]\n\n1. e4 e5 2. Nf3 Nc6 0-1';
  const dossier = await boot().scouting.buildDossier({ opponentName: 'Rival', pgnText });
  const drills = await boot().scouting.startDrills!(dossier.id);
  expect(drills).toHaveLength(dossier.drillCount);
  expect(drills.map((drill) => drill.minutes).reduce((sum, minutes) => sum + minutes, 0)).toBe(dossier.minutes);
  expect(drills[0]).toMatchObject({ kind: 'EXPECTED_LINE', playerColor: 'BLACK', fen: START_FEN,
    sanLine: ['e4', 'e5', 'Nf3', 'Nc6'], uciLine: ['e2e4', 'e7e5', 'g1f3', 'b8c6'] });
  await expect(boot().scouting.startDrills!('missing')).rejects.toThrow(/dossier/i);
});

it('replays a setup game from its uploaded PGN position', async () => {
  const { boot } = await setup();
  const fen = '7k/8/8/8/8/8/8/KR6 w - - 0 1';
  const pgnText = `[White "Rival"]\n[Black "Other"]\n[SetUp "1"]\n[FEN "${fen}"]\n\n1. Rb7 Kg8 *`;
  const dossier = await boot().scouting.buildDossier({ opponentName: 'Rival', pgnText });
  expect(await boot().scouting.startDrills!(dossier.id)).toMatchObject([{ fen, uciLine: ['b1b7', 'h8g8'] }]);
});

it('rebuilds legacy dossiers whose starting position cannot be verified', async () => {
  const { db, boot } = await setup();
  const fen = '7k/8/8/8/8/8/8/KR6 w - - 0 1';
  const pgnText = `[White "Rival"]\n[Black "Other"]\n[SetUp "1"]\n[FEN "${fen}"]\n\n1. Rb7 Kg8 *`;
  const dossier = await boot().scouting.buildDossier({ opponentName: 'Rival', pgnText });
  await db.run("UPDATE opponent_dossiers SET recommended_kill_prep = json_remove(recommended_kill_prep, '$[0].startFen') WHERE id = ?", [dossier.id]);

  await expect(boot().scouting.startDrills!(dossier.id)).rejects.toThrow(/build it again/i);
});

it('adds a legal branch and persists edits without replacing the original moves', async () => {
  const { db, time, ids, training, boot } = await setup();
  const repertoireId = await training.repertoire.create({ name: 'White', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
  await training.repertoire.importPgn(repertoireId, '1. e4 e5 *');
  const [root, original] = await getRepertoireNodes(db, repertoireId);

  const branch = await openings.addTreeMove(db, ids, time, repertoireId, { parentId: root!.id, uci: 'c7c5' });
  await openings.saveTreeNote(db, time, repertoireId, branch.id, '  Check the d4 break.  ');
  const duplicate = await openings.addTreeMove(db, ids, time, repertoireId, { parentId: root!.id, uci: 'c7c5' });
  expect(duplicate.id).toBe(branch.id);
  expect(await boot().repertoire.tree!(repertoireId)).toMatchObject([
    { id: root!.id, parentId: null, fenBefore: START_FEN, playerMove: true },
    { id: original!.id, parentId: root!.id, san: 'e5' },
    { id: branch.id, parentId: root!.id, san: 'c5', playerMove: false, note: 'Check the d4 break.' },
  ]);
  expect(await db.get('SELECT version FROM repertoires WHERE id = ?', [repertoireId])).toEqual({ version: 4 });
});

it('rejects an illegal move and an edit targeting another arsenal', async () => {
  const { db, time, ids, training, boot } = await setup();
  const first = await training.repertoire.create({ name: 'Primary', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
  const second = await training.repertoire.create({ name: 'Solid', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'BULLETPROOF_SOLID' });
  const root = await openings.addTreeMove(db, ids, time, first, { parentId: null, uci: 'e2e4' });
  await expect(openings.addTreeMove(db, ids, time, first, { parentId: root.id, uci: 'c7c4' })).rejects.toThrow(/legal/i);
  await expect(openings.addTreeMove(db, ids, time, second, { parentId: root.id, uci: 'c7c5' })).rejects.toThrow(/opening set/i);
  await expect(openings.saveTreeNote(db, time, second, root.id, 'Foreign')).rejects.toThrow(/opening set/i);
  expect(await boot().repertoire.tree!(second)).toEqual([]);
});
