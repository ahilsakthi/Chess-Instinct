import { fireEvent, screen } from '@testing-library/react';
import { readFileSync, readdirSync } from 'node:fs';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { FakeTime, insertPuzzle, seqIds } from '../training/helpers';
import { ensureProfile } from '../../src/domain/calibration';
import { TrainingServices } from '../../src/services/trainingServices';
import { createRealTraining } from '../../src/integration/realTraining';
import { TacticsScreen } from '../../src/screens/Tactics/TacticsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { renderUi } from './helpers';

async function start() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Warm-up' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Start warm-up' }));
}

test('explicit start renews an expired warm-up on the same day without reopening old answers', async () => {
  const db = await openSqlJsDb(), time = new FakeTime(), ids = seqIds('warm');
  const dir = 'app/src/data/migrations';
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await db.exec(readFileSync(dir + '/' + f, 'utf8'));
  await ensureProfile(db, time);
  await insertPuzzle(db, { id: 'a', rating: 1600 });
  const tactics = createRealTraining({ db, time, ids, training: new TrainingServices({ db, time, ids }),
    tablebase: { probe: async () => null }, isOnline: async () => false,
    runBenchmark: async () => { throw new Error('Unexpected benchmark'); }, budgets: () => undefined,
    onCalibrationChanged: async () => {}, notImplemented: (name) => new Error(name) }).tactics;
  const original = (await tactics.nextPuzzle('WARMUP'))!;
  time.advanceHours(0.8);
  expect(await tactics.nextPuzzle('WARMUP')).toBeNull();
  const services = createDemoServices();
  services.training.tactics = tactics;
  const view = renderUi(<TacticsScreen />, { services });
  await start();
  expect(await screen.findByText(/Puzzle 1600/)).toBeTruthy();
  expect(screen.getByRole('timer')).toBeTruthy();
  view.unmount();
  await expect(tactics.submit(original.id, ['h5f7'], 10, { attemptId: original.attemptId!, mode: 'WARMUP' })).rejects.toThrow(/warm-up has ended/i);
  time.advanceHours(0.1);
  const resumed = (await tactics.nextPuzzle('WARMUP', { startWarmup: true }))!;
  expect(resumed.warmupElapsedMs).toBe(360000);
  await tactics.submit(resumed.id, ['h5f7'], 10, { attemptId: resumed.attemptId!, mode: 'WARMUP' });
  expect(await tactics.nextPuzzle('WARMUP')).toBeNull();
  time.ms += 1000; // The next Start tap occurs after the prior puzzle's recorded answer.
  expect((await tactics.nextPuzzle('WARMUP', { startWarmup: true }))?.warmupElapsedMs).toBe(0);
});

test('no countdown or fake completion when the puzzle bank is empty', async () => {
  const services = createDemoServices();
  services.training.tactics.nextPuzzle = async () => null;
  renderUi(<TacticsScreen />, { services });
  await start();
  expect(await screen.findByRole('button', { name: 'Retry warm-up' })).toBeTruthy();
  expect(screen.queryByRole('timer')).toBeNull();
});
