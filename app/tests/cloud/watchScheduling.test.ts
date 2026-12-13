import { expect, it, vi } from 'vitest';
import { createRealServices } from '../../src/integration/realServices';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { GoogleCloudService } from '../../src/services/googleCloud';
import { firstLegal, MemorySecretStore } from '../data/helpers';
import { cloudFixture } from './helpers';

async function setup() {
  const { db, auth, time, connectivity, server } = await cloudFixture();
  const engine = new EngineBridge({ wasm: async () => { throw new Error('unexpected engine'); } });
  vi.spyOn(engine, 'analyseWith').mockImplementation(async fen => ({
    fen, depth: 1, engine: 'STOCKFISH_WASM', engineVersion: 'test', bestMove: firstLegal(fen), lines: [],
  }));
  const handle = await createRealServices({
    db, time, connectivity, googleAuth: auth, engine, beginnerFeatures: true,
    secrets: new MemorySecretStore(), http: { async request() { throw new Error('unexpected HTTP'); } },
    openBytes: bytes => openSqlJsDb(bytes), createTempDb: bytes => openSqlJsDb(bytes),
    analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false, seedContent: async () => undefined,
  });
  await handle.idle();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sync = vi.spyOn(GoogleCloudService.prototype, 'sync').mockResolvedValue({
    phase: 'IDLE', pending: 0, savedAt: null, sheetUrl: null,
  });
  const watch = handle.services.watch!;
  const { id } = await watch.start({ whiteBotId: 'elo3190', blackBotId: 'max' });
  await watch.resume(id);
  return { db, handle, watch, sync, id, auth, server };
}

it('keeps running Watch moves durable without a snapshot per move, then saves at checkpoint, pause and stop', async () => {
  const { db, handle, watch, sync, id } = await setup();
  try {
    await watch.step(id);
    await vi.advanceTimersByTimeAsync(30000);
    await watch.step(id);
    expect(await db.get('SELECT plies FROM watch_sessions WHERE id=?',[id])).toEqual({ plies: 2 });
    expect(await db.get('SELECT operation_key FROM cloud_outbox WHERE operation_key=?',['save'])).toEqual({ operation_key: 'save' });
    await vi.advanceTimersByTimeAsync(29999);
    expect(sync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(1);
    await watch.step(id);
    await watch.pause(id);
    await vi.advanceTimersByTimeAsync(1500);
    expect(sync).toHaveBeenCalledTimes(2);
    await watch.resume(id);
    await watch.stop(id);
    await vi.advanceTimersByTimeAsync(60001);
    expect(sync).toHaveBeenCalledTimes(3);
    const another = await watch.start({ whiteBotId: 'max', blackBotId: 'max' });
    await watch.resume(another.id);
    handle.dispose();
    await vi.advanceTimersByTimeAsync(60001);
    expect(sync).toHaveBeenCalledTimes(3);
  } finally { handle.dispose(); vi.useRealTimers(); vi.restoreAllMocks(); await db.close(); }
});

it('drains a terminal Watch revision once if it joined a second in-flight pass, without an endless retry', async () => {
  const { db, handle, sync, watch, id } = await setup();
  try {
    sync.mockResolvedValue({ phase: 'PENDING', pending: 1, savedAt: null, sheetUrl: null });
    await watch.stop(id);
    await vi.advanceTimersByTimeAsync(120000);
    expect(sync).toHaveBeenCalledTimes(2);
  } finally { handle.dispose(); vi.useRealTimers(); vi.restoreAllMocks(); await db.close(); }
});

it('keeps normal edits prompt and persists Stop during the second snapshot to the real outbox', async () => {
  const { db, handle, watch, sync, id, auth, server } = await setup();
  sync.mockRestore();
  const request = auth.request;
  let passes = 0;
  auth.request = async req => {
    if (decodeURIComponent(req.url).includes("key='playerId'")) {
      passes++;
      // Each list request happens after its local snapshot. Force both
      // revisions into the same in-flight sync, including the terminal one.
      if (passes === 1) await watch.step(id);
      if (passes === 2) {
        await watch.stop(id);
        vi.advanceTimersByTime(1500);
      }
    }
    return request(req);
  };
  try {
    await handle.services.study!.createCollection('Local edit');
    vi.advanceTimersByTime(1500);
    expect(vi.getTimerCount()).toBe(0);
    await handle.idle();
    expect(passes).toBe(3);
    expect(await db.all('SELECT operation_key FROM cloud_outbox')).toEqual([]);
    expect(JSON.parse(server.save()!.body!).snapshot.tables.watch_sessions[0]).toMatchObject({ id, status: 'COMPLETED', plies: 1 });
  } finally { handle.dispose(); vi.useRealTimers(); vi.restoreAllMocks(); await db.close(); }
});
