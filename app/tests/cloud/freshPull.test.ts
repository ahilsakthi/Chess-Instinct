import { vi } from 'vitest';
import { createRealServices } from '../../src/integration/realServices';
import { EngineBridge } from '../../src/engine/engineBridge';
import { GoogleCloudService } from '../../src/services/googleCloud';
import { listTables } from '../../src/services/backup';
import { expect, it } from 'vitest';
import { cloudFixture } from './helpers';
import { AccountService } from '../../src/services/accountService';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { freshDb } from '../shared/testDb';
import { MemorySecretStore } from '../data/helpers';

it.each(['empty','starter','changed','previous','settings'])('reserves initial download only for untouched phone: %s', async kind => {
  const fixture = await cloudFixture();
  const db = await freshDb();
  try {
    const accounts = new AccountService({ db, auth: fixture.auth, secrets: new MemorySecretStore(), createTempDb: bytes => openSqlJsDb(bytes) });
    if (kind !== 'empty') await db.run("INSERT INTO player_profile(id,display_name,reported_lichess_rapid) VALUES(1,'Player',1608)");
    if (kind === 'settings') await db.run("UPDATE player_profile SET settings='{}'");
    if (kind === 'previous') await db.run("INSERT INTO cloud_accounts(player_id,google_subject,name,last_seen_at) VALUES('other','other','Other','2026-01-01')");
    await accounts.signIn();
    if (kind === 'changed') await db.run("UPDATE player_profile SET calibrated_rating=1800");
    const pull = () => accounts.withAccount(async session => session.initialPull?.());
    if (kind === 'empty' || kind === 'starter') expect(await pull()).toBeTypeOf('function');
    else expect(await pull()).toBeUndefined();
    expect(await pull()).toBeUndefined();
  } finally { await db.close(); await fixture.db.close(); }
});

it('downloads directly after real signed-out boot and seeds targets only after pull', async () => {
  const source = await cloudFixture();
  const db = await freshDb();
  await source.addGame();
  await new GoogleCloudService({ ...source, buildNumber: 'v17' }).sync();
  const handle = await createRealServices({
    db, time: source.time, connectivity: source.connectivity, beginnerFeatures: true,
    googleAuth: { ...source.auth, restore: vi.fn(source.auth.restore).mockResolvedValueOnce(null) },
    engine: new EngineBridge({ wasm: async () => { throw new Error('unexpected engine'); } }),
    secrets: new MemorySecretStore(), http: { async request() { throw new Error('unexpected HTTP'); } },
    openBytes: bytes => openSqlJsDb(bytes), createTempDb: bytes => openSqlJsDb(bytes),
  });
  const original = AccountService.prototype.withAccount;
  let used = false;
  const spy = vi.spyOn(AccountService.prototype, 'withAccount').mockImplementation(function(this: AccountService, work) {
    return original.call(this, session => work({ ...session, initialPull: async () => {
      const pull = await session.initialPull?.();
      return pull && (async snapshot => { await pull(snapshot); used = true; });
    } }));
  });
  try {
    await handle.idle();
    const existing = [];
    for (const t of await listTables(db)) if (await db.get(`SELECT 1 FROM "${t}" LIMIT 1`)) existing.push(t);
    expect(existing).toEqual(['player_profile']);
    await handle.services.account!.signIn();
    await handle.idle();
    expect(used).toBe(true);
    expect(await db.all('SELECT id FROM games')).toHaveLength(1);
    expect(await db.get('SELECT 1 FROM kpi_targets LIMIT 1')).toBeTruthy();
  } finally {
    spy.mockRestore();
    handle.dispose();
    await db.close();
    await source.db.close();
  }
});
