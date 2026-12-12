import { expect, it } from 'vitest';
import { createRealTraining } from '../../src/integration/realTraining';
import { TrainingServices } from '../../src/services/trainingServices';
import { getRepertoireNodes, updateBriefing } from '../../src/domain/srsScheduler';
import { listTrapAlerts } from '../../src/domain/trapAlerts';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';

async function setup() {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('traps');
  const training = new TrainingServices({ db, time, ids });
  const repertoireId = await training.repertoire.create({ name: 'White', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
  await training.repertoire.importPgn(repertoireId, '1. e4 e5 2. Nf3 *');
  const nodes = await getRepertoireNodes(db, repertoireId);
  const api = createRealTraining({ db, time, ids, training, tablebase: { probe: async () => null },
    isOnline: async () => true, runBenchmark: async () => { throw new Error('Benchmark is outside this test'); },
    budgets: () => undefined, onCalibrationChanged: async () => {}, notImplemented: (method) => new Error(method) }).repertoire;
  return { db, training, api, repertoireId, own: nodes[2]!, reply: nodes[1]! };
}

it('edits personal traps, preserves older saved entries and restores the briefing when cleared', async () => {
  const { db, api, repertoireId, own } = await setup();
  await updateBriefing(db, own.id, { opponent_threats: ['Watch the centre.'] });
  await db.run('UPDATE repertoire_nodes SET trap_alerts = ? WHERE id = ?', [JSON.stringify([{ text: 'Previous alert.' }]), own.id]);
  expect((await api.tree!(repertoireId)).find((node) => node.id === own.id)).toMatchObject({ traps: ['Previous alert.'] });

  await api.saveTrap!(repertoireId, own.id, ['  Remember the open file. ', '', 'Remember the open file.']);
  expect(await listTrapAlerts(db, repertoireId, [own.id])).toMatchObject([{ alerts: ['Remember the open file.'], source: 'REPERTOIRE_NOTE' }]);
  await api.saveTrap!(repertoireId, own.id, ['Remember the open file.']);
  expect(await db.get('SELECT version FROM repertoires WHERE id = ?', [repertoireId])).toEqual({ version: 3 });

  await api.saveTrap!(repertoireId, own.id, []);
  expect((await api.tree!(repertoireId)).find((node) => node.id === own.id)).toMatchObject({ traps: [] });
  expect(await listTrapAlerts(db, repertoireId, [own.id])).toMatchObject([{ alerts: ['Watch the centre.'], source: 'BRIEFING' }]);
  expect(await db.get('SELECT version FROM repertoires WHERE id = ?', [repertoireId])).toEqual({ version: 4 });
});

it('refuses edits to an opposing or another opening set’s move', async () => {
  const { api, training, repertoireId, own, reply } = await setup();
  const another = await training.repertoire.create({ name: 'Solid', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'BULLETPROOF_SOLID' });
  await expect(api.saveTrap!(repertoireId, reply.id, ['irrelevant'])).rejects.toThrow(/your moves|your side/i);
  await expect(api.saveTrap!(another, own.id, ['foreign'])).rejects.toThrow(/opening set/i);
});
