import { expect, it } from 'vitest';
import { createRealServices } from '../../src/integration/realServices';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { MemorySecretStore } from '../data/helpers';
import { cloudFixture } from './helpers';

it.each(['paint', 'manual', 'dispose'] as const)('keeps the first backup off the render path through %s', async (action) => {
  const { db, auth, time, connectivity, server } = await cloudFixture();
  let paint!: () => void;
  const ready = new Promise<void>(resolve => { paint = resolve; });
  const handle = await createRealServices({
    db, time, connectivity, googleAuth: auth, firstPaint: () => ready,
    engine: new EngineBridge({ wasm: async () => { throw new Error('unexpected engine'); } }),
    secrets: new MemorySecretStore(), http: { async request() { throw new Error('unexpected HTTP'); } },
    openBytes: bytes => openSqlJsDb(bytes), createTempDb: bytes => openSqlJsDb(bytes),
    analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false, seedContent: async () => undefined,
  });
  try {
    // idle flushes scheduled saves, but must not force the first paint.
    await handle.idle();
    expect(server.calls).toHaveLength(0);
    if (action === 'manual') await handle.services.account!.sync();
    if (action === 'dispose') handle.dispose();
    const prior = server.calls.length;
    if (action === 'manual') expect(prior).toBeGreaterThan(0);
    paint();
    await ready;
    await handle.idle();
    if (action === 'paint') expect(server.calls.length).toBeGreaterThan(0);
    else expect(server.calls).toHaveLength(prior);
  } finally {
    if (action !== 'dispose') handle.dispose();
    await db.close();
  }
});
