import { expect, it, vi } from 'vitest';
import { createRealServices } from '../../src/integration/realServices';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { MemorySecretStore } from '../data/helpers';
import { cloudFixture } from '../cloud/helpers';

it('reads the returning player profile once during initial startup', async () => {
  const { db, auth, time, connectivity } = await cloudFixture();
  await db.run("INSERT OR IGNORE INTO player_profile(id,display_name,reported_lichess_rapid) VALUES(1,'Player',1608)");
  const reads = vi.spyOn(db, 'get');
  const apply = vi.fn(async () => ({ permission: 'unavailable' as const, scheduled: 0 }));
  let paint!: () => void;
  const ready = new Promise<void>(resolve => { paint = resolve; });
  const handle = await createRealServices({
    db, time, connectivity, googleAuth: auth, firstPaint: () => ready,
    reminders: { available: true, apply, cancelAll: async () => undefined },
    engine: new EngineBridge({ wasm: async () => { throw new Error('unexpected engine'); } }),
    secrets: new MemorySecretStore(), http: { async request() { throw new Error('unexpected HTTP'); } },
    openBytes: bytes => openSqlJsDb(bytes), createTempDb: bytes => openSqlJsDb(bytes),
    analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false, seedContent: async () => undefined,
  });
  try {
    const profiles = reads.mock.calls.filter(([sql]) => /SELECT \* FROM player_profile/i.test(sql));
    expect(profiles).toHaveLength(1);
  } finally {
    handle.dispose();
    paint();
    await handle.idle();
    await db.close();
  }
});
