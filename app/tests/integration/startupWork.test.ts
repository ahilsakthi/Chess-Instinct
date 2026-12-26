import { expect, it, vi } from 'vitest';
import { createRealServices } from '../../src/integration/realServices';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { MemorySecretStore } from '../data/helpers';
import { cloudFixture } from '../cloud/helpers';

it.each(['playable', 'disposed', 'signed out'])('defers optional native startup work until playable and respects the boot session (%s)', async action => {
  const { db, auth, time, connectivity } = await cloudFixture();
  const writes = vi.spyOn(db, 'run');
  const drainStagedGames = vi.fn(async () => undefined);
  const prunes = () => writes.mock.calls.filter(([sql]) => sql.includes('DELETE FROM explorer_cache WHERE cache_key IN')).length;
  const apply = vi.fn(async () => ({ permission: 'unavailable' as const, scheduled: 0 }));
  let paint!: () => void;
  const ready = new Promise<void>(resolve => { paint = resolve; });
  const handle = await createRealServices({
    db, time, connectivity, googleAuth: auth, firstPaint: () => ready, drainStagedGames, beginnerFeatures: true,
    reminders: { available: true, apply, cancelAll: async () => undefined },
    engine: new EngineBridge({ wasm: async () => { throw new Error('unexpected engine'); } }),
    secrets: new MemorySecretStore(), http: { async request() { throw new Error('unexpected HTTP'); } },
    openBytes: bytes => openSqlJsDb(bytes), createTempDb: bytes => openSqlJsDb(bytes),
    analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false, seedContent: async () => undefined,
  });
  try {
    await handle.idle();
    expect(prunes()).toBe(0);
    expect(apply).not.toHaveBeenCalled();
    expect(drainStagedGames).not.toHaveBeenCalled();
    const learning = handle.services.learning!;
    expect(learning.startupNext?.()).toEqual(await learning.next());
    if (action === 'disposed') handle.dispose();
    if (action === 'signed out') await handle.services.account!.signOut();
    if (action !== 'playable') expect(learning.startupNext?.()).toBeUndefined();
    paint();
    await ready;
    await handle.idle();
    const expected = action === 'playable' ? 1 : 0;
    expect(learning.startupNext?.()).toBeUndefined();
    expect(prunes()).toBe(expected);
    expect(apply).toHaveBeenCalledTimes(expected);
    expect(drainStagedGames).toHaveBeenCalledTimes(expected);
  } finally {
    if (action !== 'disposed') handle.dispose();
    writes.mockRestore();
    await db.close();
  }
});
