import { expect, it, vi } from 'vitest';
import { openStartupDatabase } from '../../src/integration/nativeStartup';
import { openCapacitorDb } from '../../src/data/capacitorDb';
import { migrate } from '../../src/data/migrate';
import type { Db } from '../../src/shared/platform';

vi.mock('../../src/data/capacitorDb', () => ({ openCapacitorDb: vi.fn() }));
vi.mock('../../src/data/migrate', () => ({ migrate: vi.fn(), SCHEMA_VERSION: 17 }));

it('opens once while the app loads, retries failed migration and exposes only migrated data', async () => {
  const failed = { close: vi.fn(async () => undefined) } as unknown as Db;
  const ready = { openedVersion: 17 } as Db & { openedVersion: number };
  vi.mocked(openCapacitorDb).mockResolvedValueOnce(failed).mockResolvedValueOnce(ready);
  vi.mocked(migrate).mockRejectedValueOnce(new Error('migration failed')).mockResolvedValueOnce(17);
  expect(openCapacitorDb).not.toHaveBeenCalled();
  const first = openStartupDatabase();
  expect(openStartupDatabase()).toBe(first);
  await expect(first).rejects.toThrow('migration failed');
  expect(failed.close).toHaveBeenCalledOnce();
  await expect(openStartupDatabase()).resolves.toBe(ready);
  await expect(openStartupDatabase()).resolves.toBe(ready);
  expect(openCapacitorDb).toHaveBeenCalledTimes(2);
  expect(migrate).toHaveBeenCalledTimes(1);
});
