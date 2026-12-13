import { expect, it, vi } from 'vitest';
import { seedContent } from '../../src/data/seedContent';
import { KPI_IDS, seedSpecDefaults } from '../../src/domain/readinessEngine';
import type { Db } from '../../src/shared/platform';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';

it('batches verified content and checks an unchanged installation in one database round trip', async () => {
  const db = await freshDb();
  const time = new FakeTime();
  const writes: number[] = [];
  const instrumented: Db = {
    ...db,
    transaction: (fn) => db.transaction((tx) => fn({
      ...tx,
      run: (sql, params) => {
        writes.push(params?.length ?? 0);
        return tx.run(sql, params);
      },
    })),
  };
  const initial = await seedContent(instrumented, { time });
  const query = vi.spyOn(db, 'get');
  const again = await seedContent(db, { time });
  expect(again).toEqual({ ...initial, skippedUnchanged: true });
  expect.soft(query).toHaveBeenCalledTimes(1);
  expect.soft(writes.length).toBeLessThan(30);
  expect(Math.max(...writes)).toBeLessThanOrEqual(999);
  await db.close();
});

it('checks all readiness targets together, filling only missing defaults', async () => {
  const db = await freshDb();
  const ids = seqIds(), time = new FakeTime();
  expect(await seedSpecDefaults(db, ids, time)).toBe(KPI_IDS.length);
  const get = vi.spyOn(db, 'get'), all = vi.spyOn(db, 'all'), run = vi.spyOn(db, 'run');
  expect(await seedSpecDefaults(db, ids, time)).toBe(0);
  expect.soft(get.mock.calls.length + all.mock.calls.length).toBe(1);
  expect(run).not.toHaveBeenCalled();
  await db.run('DELETE FROM kpi_targets WHERE kpi_id=?', [KPI_IDS[0]]);
  expect(await seedSpecDefaults(db, ids, time)).toBe(1);
  expect(await seedSpecDefaults(db, ids, time)).toBe(0);
  await db.close();
});
