import { expect,it,vi } from 'vitest';
import { BackupService } from '../../src/services/backup';
import { GoogleCloudService } from '../../src/services/googleCloud';
import { freshDb } from '../shared/testDb';
import { FakeTime,MemorySecretStore,seqIds } from '../data/helpers';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { cloudFixture } from './helpers';
import { AccountService } from '../../src/services/accountService';

const backup = (db: Awaited<ReturnType<typeof freshDb>>,prefix='manual') => new BackupService({ db,secretStore:new MemorySecretStore(),time:new FakeTime(),ids:seqIds(prefix),openBytes:(bytes) => openSqlJsDb(bytes) });

it('core restore rejects cross-account backup contents before any target user row is replaced',async () => {
  const a=await cloudFixture(),b=await cloudFixture();
  try {
    await a.addGame();const file=await backup(a.db,'source-core').exportBackup();
    b.setIdentity({ subject:'other-google-player',name:'Other' });await b.accounts.signIn();
    const current=(await b.accounts.current())!.playerId;
    await expect(backup(b.db,'target-core').restoreBackup(file.bytes)).rejects.toMatchObject({ code:'BACKUP_ACCOUNT_MISMATCH' });
    expect((await b.accounts.current())?.playerId).toBe(current);
    expect(await b.db.get('SELECT COUNT(*) c FROM games')).toEqual({ c:0 });
  } finally { await a.db.close();await b.db.close(); }
});

it('rejects a different source owner before replacing data or either account control state',async () => {
  const a=await cloudFixture(),b=await cloudFixture();
  try {
    await a.addGame();const file=await backup(a.db).exportBackup();
    b.setIdentity({ subject:'other-google-player',name:'Other' });const owner=await b.accounts.signIn();
    await b.db.run('UPDATE player_profile SET calibrated_rating=1950 WHERE id=1');
    await expect(b.accounts.restoreManualBackup(file.bytes)).rejects.toMatchObject({ code:'BACKUP_ACCOUNT_MISMATCH' });
    expect((await b.accounts.current())?.playerId).toBe(owner.playerId);
    expect(await b.db.get('SELECT COUNT(*) c FROM games')).toEqual({ c:0 });
    expect(await b.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating:1950 });
    await expect(backup(b.db,'raw').restoreBackup(file.bytes)).rejects.toMatchObject({ code:'BACKUP_ACCOUNT_MISMATCH' });
  } finally { await a.db.close();await b.db.close(); }
});

it('refuses to use a database identity with a different native cached Google credential',async () => {
  const f=await cloudFixture();
  try {
    const file=await backup(f.db).exportBackup();f.setIdentity({ subject:'unexpected-native-account',name:'Other' });
    await expect(f.accounts.restoreManualBackup(file.bytes)).rejects.toMatchObject({ code:'NATIVE_ACCOUNT_MISMATCH' });
    expect(await f.db.get('SELECT display_name FROM player_profile')).toEqual({ display_name:'Player' });
  } finally { await f.db.close(); }
});

it('keeps current controls and asks before replacing newer cloud history with an intentional older restore',async () => {
  const f=await cloudFixture();
  try {
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' });await f.addGame();
    const file=await backup(f.db).exportBackup();await cloud.sync();
    await f.addGame();await f.db.run('UPDATE player_profile SET calibrated_rating=1750 WHERE id=1');await cloud.enqueueSave('RESULT');await cloud.sync();
    const before=await f.db.get<{ file_id:string;sheet_id:string }>('SELECT file_id,sheet_id FROM cloud_sync_state');
    const owner=(await f.accounts.current())!.playerId;
    await f.accounts.restoreManualBackup(file.bytes);
    expect((await f.accounts.current())?.playerId).toBe(owner);
    expect(await f.db.get('SELECT file_id,sheet_id FROM cloud_sync_state')).toEqual(before);
    expect(await f.db.get('SELECT COUNT(*) c FROM games')).toEqual({ c:1 });
    expect(await f.db.get('SELECT restore_pending FROM cloud_sync_state')).toEqual({ restore_pending:1 });
    await cloud.sync({ trigger:'AUTO' });expect(cloud.status().phase).toBe('CONFLICT');
    expect(JSON.parse(f.server.save()!.body!).snapshot.games).toHaveLength(2);
    await cloud.resolveConflict('PHONE');expect(cloud.status().phase).toBe('IDLE');
    expect(JSON.parse(f.server.save()!.body!).snapshot.games).toHaveLength(1);
    expect(await f.db.get('SELECT restore_pending FROM cloud_sync_state')).toEqual({ restore_pending:0 });
  } finally { await f.db.close(); }
});

it('requires explicit adoption for an unassigned legacy backup and binds only its user data to the current account',async () => {
  const legacy=await freshDb(),f=await cloudFixture();
  try {
    await legacy.run("INSERT INTO player_profile(id,display_name,calibrated_rating) VALUES(1,'Legacy',1900)");
    const file=await backup(legacy,'legacy').exportBackup();const owner=(await f.accounts.current())!.playerId;
    await expect(f.accounts.restoreManualBackup(file.bytes)).rejects.toMatchObject({ code:'LEGACY_BACKUP_CHOICE' });
    expect(await f.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating:null });
    await f.accounts.restoreManualBackup(file.bytes,{ adoptLegacyData:true });
    expect((await f.accounts.current())?.playerId).toBe(owner);
    expect(await f.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating:1900 });
    expect(await f.db.get("SELECT revision FROM cloud_outbox WHERE operation_key='save'")).toBeTruthy();
  } finally { await legacy.close();await f.db.close(); }
});

it('fences a native identity change during asynchronous pre-restore cleanup',async () => {
  const f=await cloudFixture();
  try {
    const file=await backup(f.db,'native-race').exportBackup();await f.db.run('UPDATE player_profile SET calibrated_rating=1800 WHERE id=1');
    const accounts=new AccountService({ db:f.db,auth:f.auth,secrets:new MemorySecretStore(),time:f.time,ids:seqIds('restore-race'),createTempDb:(bytes) => openSqlJsDb(bytes),beforeAccountChange:async () => { f.setIdentity({ subject:'other-native',name:'Other' }); } });
    await expect(accounts.restoreManualBackup(file.bytes)).rejects.toMatchObject({ code:'NATIVE_ACCOUNT_MISMATCH' });
    expect(await f.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating:1800 });
  } finally { await f.db.close(); }
});

it.each(['account metadata', 'account view'] as const)('returns the committed restore when refreshing %s fails', async (failure) => {
  const f = await cloudFixture();
  try {
    await f.addGame();
    const file = await backup(f.db, 'refresh-source').exportBackup();
    await f.addGame();
    const owner = (await f.accounts.current())!.playerId;
    let refreshFailed = false;
    const db = {
      ...f.db,
      async run(sql: string, params?: unknown[]) {
        if (failure === 'account metadata' && sql.startsWith('INSERT INTO cloud_accounts')) {
          refreshFailed = true;
          throw new Error('Account metadata write failed');
        }
        return f.db.run(sql, params);
      },
    };
    const accounts = new AccountService({ db, auth: f.auth, secrets: new MemorySecretStore(), time: f.time,
      ids: seqIds('restore-refresh'), createTempDb: (bytes) => openSqlJsDb(bytes) });
    if (failure === 'account view') {
      vi.spyOn(accounts, 'current').mockImplementationOnce(() => f.accounts.current()).mockImplementationOnce(async () => {
        refreshFailed = true;
        throw new Error('Account view read failed');
      });
    }
    const response = await accounts.restoreManualBackup(file.bytes).catch((error: unknown) => error);
    expect(refreshFailed).toBe(true);
    expect((await f.accounts.current())?.playerId).toBe(owner);
    expect(await f.db.get('SELECT COUNT(*) c FROM games')).toEqual({ c: 1 });
    expect(await f.db.get('SELECT restore_pending FROM cloud_sync_state')).toEqual({ restore_pending: 1 });
    expect(response).toMatchObject({ tableCounts: { games: 1 }, restoredActiveGameId: null });
  } finally { await f.db.close(); }
});

it('does not overwrite newer Drive games automatically after an explicitly restored empty history',async () => {
  const f=await cloudFixture();
  try {
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' }),file=await backup(f.db,'empty').exportBackup();
    await f.addGame();await cloud.sync();await f.accounts.restoreManualBackup(file.bytes);await cloud.sync({ trigger:'AUTO' });
    expect(cloud.status().phase).toBe('CONFLICT');expect(await f.db.get('SELECT COUNT(*) c FROM games')).toEqual({ c:0 });
    expect(JSON.parse(f.server.save()!.body!).snapshot.games).toHaveLength(1);
    await expect(backup(f.db,'raw-empty').restoreBackup(file.bytes)).rejects.toMatchObject({ code:'ACCOUNT_RESTORE_REQUIRED' });
  } finally { await f.db.close(); }
});
