import { vi } from 'vitest';
import { createRealServices } from '../../src/integration/realServices';
import { EngineBridge } from '../../src/engine/engineBridge';
import { GoogleCloudService } from '../../src/services/googleCloud';
import { listTables, sha256Hex } from '../../src/services/backup';
import { expect, it } from 'vitest';
import { cloudFixture } from './helpers';
import { AccountService, LocalProgressChangedError } from '../../src/services/accountService';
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
    const progress = vi.spyOn(accounts, 'hasProgress');
    await accounts.signIn();
    if (kind === 'empty' || kind === 'starter') expect(progress).toHaveBeenCalledTimes(1);
    if (kind === 'changed') await db.run("UPDATE player_profile SET calibrated_rating=1800");
    const pull = () => accounts.withAccount(async session => session.initialPull?.());
    if (kind === 'empty' || kind === 'starter') expect(await pull()).toBeTypeOf('function');
    else expect(await pull()).toBeUndefined();
    expect(await pull()).toBeUndefined();
  } finally { await db.close(); await fixture.db.close(); }
});

it.each(['audit', 'calibration'])('blocks initial download when %s arrives during sign-in', async kind => {
  const fixture = await cloudFixture();
  const db = await freshDb();
  try {
    const accounts = new AccountService({ db, auth: fixture.auth, secrets: new MemorySecretStore(), createTempDb: bytes => openSqlJsDb(bytes) });
    await db.run("INSERT INTO player_profile(id,display_name,reported_lichess_rapid) VALUES(1,'Player',1608)");
    const check = accounts.hasProgress.bind(accounts);
    vi.spyOn(accounts, 'hasProgress').mockImplementationOnce(async () => {
      const progress = await check();
      if (kind === 'audit') await db.run("INSERT INTO audit_log(id,event,detail,created_at) VALUES('learn','LEARNING_PROGRESS','{}',?)", [fixture.time.nowIso()]);
      else await db.run('UPDATE player_profile SET calibrated_puzzle_rating=1400');
      return progress;
    });
    await expect(accounts.signIn()).rejects.toBeInstanceOf(LocalProgressChangedError);
    expect(await db.get('SELECT 1 FROM cloud_session')).toBeFalsy();
    expect(await check()).toBe(true);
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

it.each(['valid','missing','mismatch'])('checks listed Drive checksum on fresh pull: %s', async kind => {
  const source = await cloudFixture();
  const phone = await cloudFixture(source.server);
  try {
    await source.addGame();
    await new GoogleCloudService({ ...source, buildNumber:'18' }).sync();
    const file = source.server.save()!;
    const checksum = await sha256Hex(new TextEncoder().encode(file.body));
    const { previewProperties } = await import('../../src/services/drivePreview');
    const snapshot = JSON.parse(file.body!).snapshot;
    const props = await previewProperties(snapshot.playerId, checksum, snapshot.tables.games);
    let previewBeforeDownload = false;
    let metadata = 0;
    const auth = { ...phone.auth, driveMetadataVersions:true, request: async (req: Parameters<typeof phone.auth.request>[0]) => {
      const url = new URL(req.url);
      const version = String(file.revision);
      if (url.searchParams.get('fields') === 'id,version,sha256Checksum') {
        metadata++;
        return {status:200,headers:{},body:JSON.stringify({id:file.id,version,sha256Checksum:checksum})};
      }
      if (url.searchParams.get('alt') === 'media') {
        previewBeforeDownload = service.status().preview?.games.length === 1;
        expect(await phone.db.all('SELECT id FROM games')).toHaveLength(0);
      }
      const res = await phone.auth.request(req);
      if (url.searchParams.get('fields')?.includes('sha256Checksum') && url.searchParams.has('q')) {
        const sha256Checksum = kind === 'missing' ? undefined : kind === 'valid' ? checksum : '0'.repeat(64);
        res.body = JSON.stringify({files:[{id:file.id,appProperties:{...file.appProperties,...props},version,sha256Checksum}]});
      }
      return res;
    }};
    const service = new GoogleCloudService({...phone,auth,buildNumber:'18'});
    const status = await service.sync({afterSignIn:true});
    expect(previewBeforeDownload).toBe(kind === 'valid');
    expect(status.preview).toBeUndefined();
    expect(metadata).toBe(kind === 'missing' ? 1 : 0);
    expect(status.phase === 'ERROR').toBe(kind === 'mismatch');
    expect(await phone.db.all('SELECT id FROM games')).toHaveLength(kind === 'mismatch' ? 0 : 1);
  } finally { await phone.db.close(); await source.db.close(); }
});

it('resumes a deferred catalogue before capturing progress after process death', async () => {
  const source = await cloudFixture();
  const db = await freshDb();
  const open = () => new AccountService({db, auth: source.auth, secrets: new MemorySecretStore(), createTempDb: bytes => openSqlJsDb(bytes)});
  try {
    await source.addGame();
    await source.db.run("INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes) VALUES('later','f','[]',1200,80,50,1,'[]')");
    const full = await source.accounts.capture();
    const first = open();
    await first.signIn();
    await first.withAccount(async session => {
      const apply = await session.initialPull?.(true);
      expect(apply).toBeTypeOf('function');
      await apply!(full);
    });
    expect(await db.all('SELECT id FROM games')).toHaveLength(1);
    expect(await db.all("SELECT puzzle_id FROM puzzles WHERE puzzle_id='later'")).toHaveLength(0);
    expect(await db.all("SELECT * FROM cloud_outbox WHERE operation_key='catalogue'")).toHaveLength(1);
    await db.run('UPDATE player_profile SET calibrated_rating=1720');
    await db.exec("CREATE TRIGGER no_space BEFORE INSERT ON puzzles BEGIN SELECT RAISE(ABORT,'full'); END");
    await expect(open().capture()).rejects.toThrow('Puzzle restore is pending');
    expect((await open().restore())?.playerId).toBe(full.playerId);
    await db.exec('DROP TRIGGER no_space');
    const recovered = await open().capture();
    expect(recovered.rating).toBe(1720);
    expect(recovered.tables.puzzles).toEqual(full.tables.puzzles);
    expect(await db.all("SELECT * FROM cloud_outbox WHERE operation_key='catalogue'")).toHaveLength(0);
  } finally { await db.close(); await source.db.close(); }
});
