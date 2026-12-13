import { freshDb } from '../shared/testDb';
import { AccountService, LegacyAccountChoiceError, stablePlayerId } from '../../src/services/accountService';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import type { GoogleAccount, GoogleAuth } from '../../src/shared/types';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import { GameService } from '../../src/services/gameService';
import { FakeEngine, fakeDrawRules } from '../data/helpers';
import { BackupService } from '../../src/services/backup';

export class FakeGoogleAuth implements GoogleAuth {
  identity: GoogleAccount | null = { subject: 'subject-A', name: 'Player A', email: 'old@example.test' };
  async signIn(): Promise<GoogleAccount> { if (!this.identity) throw new Error('cancelled'); return this.identity; }
  async restore(): Promise<GoogleAccount | null> { return this.identity; }
  async signOut(): Promise<void> { this.identity = null; }
  async request(): Promise<never> { throw new Error('offline'); }
}
export async function accountFixture(idPrefix = 'account') {
  const db = await freshDb();
  const auth = new FakeGoogleAuth();
  const service = new AccountService({ db, auth, secrets: new MemorySecretStore(), createTempDb: (bytes) => openSqlJsDb(bytes), time: new FakeTime(), ids: seqIds(idPrefix) });
  return { db, auth, service };
}

it('creates durable account/outbox tables without editing old migrations', async () => {
  const db = await freshDb();
  try {
    const names = (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")).map((x) => x.name);
    expect(names).toContain('cloud_accounts');
    expect(names).toContain('cloud_outbox');
  } finally { await db.close(); }
});

it('uses Google subject for identity and preserves a profile across email changes/restart', async () => {
  const { db, auth, service } = await accountFixture();
  try {
    const first = await service.signIn();
    await db.run('UPDATE player_profile SET calibrated_rating = 1740 WHERE id = 1');
    await service.signOut();
    auth.identity = { subject: 'subject-A', name: 'Player A', email: 'new@example.test' };
    const next = await service.signIn();
    expect(next.playerId).toBe(first.playerId);
    expect(next.playerId).toBe(await stablePlayerId('subject-A'));
    expect(await db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1740 });
    expect((await service.restore())?.email).toBe('new@example.test');
  } finally { await db.close(); }
});

it('never exposes another account profile and restores each account when switching back', async () => {
  const { db, auth, service } = await accountFixture();
  try {
    const a = await service.signIn();
    await db.run('UPDATE player_profile SET calibrated_rating = 1725 WHERE id = 1');
    auth.identity = { subject: 'subject-B', name: 'Player B' };
    const b = await service.signIn();
    expect(b.playerId).not.toBe(a.playerId);
    expect(await db.get('SELECT display_name, calibrated_rating FROM player_profile')).toEqual({ display_name: 'Player B', calibrated_rating: null });
    await db.run('UPDATE player_profile SET calibrated_rating = 1300 WHERE id = 1');
    auth.identity = { subject: 'subject-A', name: 'Player A' };
    await service.signIn();
    expect(await db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1725 });
    expect((await service.current())?.playerId).toBe(a.playerId);
  } finally { await db.close(); }
});


it.each([true, false])('requires fresh consent when the second picker changes subject (keep=%s)', async (adoptLocalData) => {
  const { db, auth, service } = await accountFixture();
  try {
    await db.run("INSERT INTO player_profile(id,display_name,calibrated_rating) VALUES(1,'Existing player',1800)");
    const expectedPlayerId = await stablePlayerId('subject-A');
    await expect(service.signIn()).rejects.toBeInstanceOf(LegacyAccountChoiceError);
    await expect(service.signIn({ adoptLocalData, expectedPlayerId })).rejects.toThrow('cancelled');
    auth.identity = {subject:'subject-B', name:'Player B'};
    await expect(service.signIn({ adoptLocalData, expectedPlayerId })).rejects.toBeInstanceOf(LegacyAccountChoiceError);
    expect(auth.identity).toBeNull();
    expect(await service.current()).toBeNull();
    expect(await db.all('SELECT player_id FROM cloud_accounts')).toEqual([]);
    expect(await db.all('SELECT player_id FROM cloud_snapshots')).toEqual([]);
    expect(await db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1800 });
  } finally { await db.close(); }
});

it('returns to the picker when a cached sign-in interrupted legacy consent during startup', async () => {
  const { db, auth, service } = await accountFixture();
  try {
    const games = new GameService({ db, time: new FakeTime(), ids: seqIds('interrupted'), engine: new FakeEngine(), drawRules: fakeDrawRules() });
    await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
    const before = await db.all("SELECT * FROM games WHERE status='ACTIVE'");
    expect(before).toHaveLength(1);
    await expect(service.restore()).resolves.toBeNull();
    expect(auth.identity).toBeNull();
    await expect(service.restore()).resolves.toBeNull();
    expect(await service.current()).toBeNull();
    expect(await db.all('SELECT player_id FROM cloud_accounts')).toEqual([]);
    expect(await db.all('SELECT player_id FROM cloud_outbox')).toEqual([]);
    expect(await db.all('SELECT * FROM games')).toEqual(before);
    auth.identity = { subject: 'subject-B', name: 'Player B' };
    await expect(service.signIn()).rejects.toMatchObject({ playerId: await stablePlayerId('subject-B') });
  } finally { await db.close(); }
});

it.each([0, 1])('recovers a cached switch interrupted while the owner has a game (signed in=%i)', async (signedIn) => {
  const { db, auth, service } = await accountFixture();
  try {
    const owner = await service.signIn();
    const games = new GameService({ db, time: new FakeTime(), ids: seqIds('switch'), engine: new FakeEngine(), drawRules: fakeDrawRules() });
    await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
    const before = await db.all('SELECT * FROM games');
    await db.run('UPDATE cloud_session SET signed_in = ? WHERE id = 1', [signedIn]);
    auth.identity = { subject: 'subject-B', name: 'Player B' };
    await expect(service.restore()).resolves.toBeNull();
    expect(auth.identity).toBeNull();
    expect(await service.current()).toBeNull();
    expect(await db.get('SELECT player_id, signed_in FROM cloud_session WHERE id = 1')).toEqual({ player_id: owner.playerId, signed_in: 0 });
    expect(await db.all('SELECT player_id FROM cloud_accounts')).toEqual([{ player_id: owner.playerId }]);
    await expect(service.restore()).resolves.toBeNull();
    auth.identity = { subject: 'subject-A', name: 'Player A' };
    await expect(service.signIn()).resolves.toMatchObject({ playerId: owner.playerId });
    expect(await db.all('SELECT * FROM games')).toEqual(before);
  } finally { await db.close(); }
});

it('preserves a live legacy game and only lets its confirmed account resume', async () => {
  const { db, auth, service } = await accountFixture();
  try {
    const games = new GameService({ db, time: new FakeTime(), ids: seqIds('legacy'), engine: new FakeEngine(), drawRules: fakeDrawRules() });
    await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
    const expectedPlayerId = await stablePlayerId('subject-A');
    await expect(service.signIn({ adoptLocalData: true })).rejects.toMatchObject({ playerId: expectedPlayerId, activeGame: true });
    auth.identity = { subject: 'subject-A', name: 'Player A' };
    await expect(service.signIn({ adoptLocalData: false, expectedPlayerId })).rejects.toThrow(/finish your game/i);
    auth.identity = { subject: 'subject-A', name: 'Player A' };
    await expect(service.signIn({ adoptLocalData: true, expectedPlayerId })).resolves.toMatchObject({ playerId: expectedPlayerId });
    expect(await db.get("SELECT COUNT(*) count FROM games WHERE status='ACTIVE'")).toEqual({ count: 1 });
  } finally { await db.close(); }
});

it('asks before binding pre-account progress and leaves it intact when declined', async () => {
  const { db, auth, service } = await accountFixture();
  try {
    await db.run("INSERT INTO player_profile(id,display_name,calibrated_rating) VALUES(1,'Existing player',1800)");
    await db.run("INSERT INTO rating_history(id,source,rating) VALUES('r','APP_CALIBRATED',1800)");
    await expect(service.signIn()).rejects.toBeInstanceOf(LegacyAccountChoiceError);
    expect(await service.current()).toBeNull();
    auth.identity = { subject: 'subject-A', name: 'Player A' };
    await service.signIn({ adoptLocalData: true, expectedPlayerId: await stablePlayerId('subject-A') });
    expect(await db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1800 });
  } finally { await db.close(); }
});

it('keeps declined legacy progress in a separate local snapshot and starts the selected account cleanly', async () => {
  const { db, service } = await accountFixture();
  try {
    await db.run("INSERT INTO player_profile(id,display_name,calibrated_rating) VALUES(1,'Existing player',1800)");
    await db.run("INSERT INTO rating_history(id,source,rating) VALUES('r','APP_CALIBRATED',1800)");
    await service.signIn({ adoptLocalData: false, expectedPlayerId: await stablePlayerId('subject-A') });
    expect(await db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: null });
    const kept = await db.get<{ payload: string }>("SELECT payload FROM cloud_snapshots WHERE player_id LIKE 'legacy-%'");
    expect(JSON.parse(kept!.payload).tables.rating_history[0].rating).toBe(1800);
    expect((await service.current())?.subject).toBe('subject-A');
  } finally { await db.close(); }
});

it('rejects a foreign or corrupted cloud snapshot without replacing local progress', async () => {
  const { db, service } = await accountFixture();
  try {
    const player = await service.signIn();
    const state = await service.capture();
    await expect(service.apply({ ...state, playerId: 'somebody-else' })).rejects.toThrow(/account/i);
    const corrupt = structuredClone(state);
    corrupt.tables.player_profile![0]!.id = 2;
    await expect(service.apply(corrupt)).rejects.toThrow();
    expect((await service.current())?.playerId).toBe(player.playerId);
    expect(await db.get('SELECT display_name FROM player_profile')).toEqual({ display_name: 'Player A' });
  } finally { await db.close(); }
});

it('rejects illegal study branches and exercise answers in otherwise valid cloud data', async () => {
  const { db, service } = await accountFixture();
  const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  try {
    await service.signIn(); const state = await service.capture(); const stamp = '2026-12-10T00:00:00Z';
    state.tables.analysis_studies!.push({ id: 's', title: 'Study', root_fen: fen, source_game_id: null, created_at: stamp, updated_at: stamp });
    state.tables.analysis_nodes!.push({ id: 'root', study_id: 's', parent_id: null, uci: null, san: null, fen, comment: '', created_at: stamp });
    state.tables.analysis_nodes!.push({ id: 'bad', study_id: 's', parent_id: 'root', uci: 'e2e5', san: 'e5', fen, comment: '', created_at: stamp });
    await expect(service.apply(state)).rejects.toThrow(/study|analysis|illegal/i);
    expect(await db.get('SELECT COUNT(*) c FROM analysis_studies')).toEqual({ c: 0 });
    const exercise = await service.capture();
    exercise.tables.custom_exercises!.push({ id: 'exercise', title: 'Exercise', fen, solution_uci: '["e2e5"]', rating: 1200, source_study_id: null, source_node_id: null, engine_source: 'stockfish', analysis_depth: 10, created_at: stamp });
    await expect(service.apply(exercise)).rejects.toThrow(/exercise|illegal/i);
  } finally { await db.close(); }
});

it('preserves a foreground result written while another account snapshot is being validated', async () => {
  const { db,auth,service } = await accountFixture();
  try {
    const first = await service.signIn();
    auth.identity = { subject: 'subject-B',name: 'Player B' };
    const restore = BackupService.prototype.restoreBackup;let changed=false;
    vi.spyOn(BackupService.prototype,'restoreBackup').mockImplementation(async function(this: BackupService,bytes,manifest,options) {
      if (options?.preserveCloudTables && !changed) { changed=true;await db.run('UPDATE player_profile SET calibrated_rating=1900 WHERE id=1'); }
      return restore.call(this,bytes,manifest,options);
    });
    await expect(service.signIn()).rejects.toThrow(/new result|progress changed/i);
    expect(await db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1900 });
    expect(await db.get('SELECT player_id FROM cloud_session')).toEqual({ player_id: first.playerId });
  } finally { vi.restoreAllMocks();await db.close(); }
});

it('captures progress after intentional linked-account cleanup before fencing a switch', async () => {
  const { db,auth,service } = await accountFixture();
  try {
    await service.signIn();
    await db.run("INSERT INTO lichess_link(id,lichess_username,scopes) VALUES(1,'Player','[]')");
    const switching = new AccountService({ db,auth,secrets: new MemorySecretStore(),createTempDb: (bytes) => openSqlJsDb(bytes),time: new FakeTime(),ids: seqIds('switch-cleanup'),beforeAccountChange: async () => {
      await db.run('DELETE FROM lichess_link');
      await db.run('UPDATE player_profile SET calibrated_rating=1900 WHERE id=1');
    } });
    auth.identity={ subject: 'subject-B',name: 'B' };
    await expect(switching.signIn()).resolves.toMatchObject({ subject: 'subject-B' });
    const saved=await db.get<{ payload: string }>("SELECT payload FROM cloud_snapshots WHERE player_id=(SELECT player_id FROM cloud_accounts WHERE google_subject='subject-A')");
    expect(JSON.parse(saved!.payload).tables.player_profile[0].calibrated_rating).toBe(1900);
  } finally { await db.close(); }
});

it('keeps a live game intact and refuses sign-out, switching and cloud capture', async () => {
  const { db, auth, service } = await accountFixture();
  try {
    const first = await service.signIn();
    const games = new GameService({ db, time: new FakeTime(), ids: seqIds('live'), engine: new FakeEngine(), drawRules: fakeDrawRules() });
    await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
    await expect(service.signOut()).rejects.toThrow(/finish your game/i);
    auth.identity = { subject: 'subject-B', name: 'Other player' };
    await expect(service.signIn()).rejects.toThrow(/finish your game/i);
    await expect(service.capture()).rejects.toThrow(/finish your game/i);
    expect((await service.current())?.playerId).toBe(first.playerId);
    expect(await db.get("SELECT COUNT(*) count FROM games WHERE status='ACTIVE'")).toEqual({ count: 1 });
  } finally { await db.close(); }
});

it('lets the same account recover its live game after a lost native sign-in session', async () => {
  const { db, auth, service } = await accountFixture();
  try {
    const first = await service.signIn();
    const games = new GameService({ db, time: new FakeTime(), ids: seqIds('resume'), engine: new FakeEngine(), drawRules: fakeDrawRules() });
    await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
    auth.identity = null; await service.restore();
    auth.identity = { subject: 'subject-A', name: 'Player A' };
    expect((await service.signIn()).playerId).toBe(first.playerId);
    expect(await db.get("SELECT COUNT(*) count FROM games WHERE status='ACTIVE'")).toEqual({ count: 1 });
  } finally { await db.close(); }
});

it('isolates all exported pages, keeps a deferred archive with its owner and recovers it on a fresh phone', async () => {
  const { db, auth, service } = await accountFixture();
  const other = await accountFixture('fresh-phone');
  const backup = new BackupService({db,secretStore:new MemorySecretStore(),openBytes:openSqlJsDb,time:new FakeTime(),ids:seqIds('files')});
  try {
    await db.run("INSERT INTO player_profile(id,display_name,calibrated_rating) VALUES(1,'Private legacy name',1800)");
    await db.run("INSERT INTO rating_history(id,source,rating) VALUES('r','APP_CALIBRATED',1800)");
    const a = await service.signIn({adoptLocalData:false, expectedPlayerId: await stablePlayerId('subject-A')});
    await db.run('UPDATE player_profile SET calibrated_rating=1725');
    await db.run("INSERT INTO cloud_outbox(player_id,operation_key,created_at) VALUES(?,'private-work','2026-12-12')",[a.playerId]);
    const aFile = await backup.exportBackup();
    await service.signOut();
    await expect(backup.exportBackup()).rejects.toMatchObject({ code:'NATIVE_ACCOUNT_MISMATCH' });
    auth.identity = {subject:'subject-B',name:'Player B'};
    const b = await service.signIn();
    await expect(service.hasLegacyGames()).resolves.toBe(false);
    await expect(service.legacyBackup()).rejects.toThrow(/no older games/i);
    const bFile = await backup.exportBackup();
    const raw = new TextDecoder().decode(bFile.bytes);
    for (const marker of [a.playerId,'subject-A','old@example.test','Private legacy name','private-work','"calibrated_rating":1725']) expect(raw).not.toContain(marker);
    const copy = await openSqlJsDb(bFile.dbBytes);
    try {
      expect(await copy.all('SELECT player_id FROM cloud_accounts')).toEqual([{player_id:b.playerId}]);
      expect(await copy.all('SELECT player_id FROM cloud_snapshots')).toEqual([{player_id:b.playerId}]);
      expect(await copy.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally { await copy.close(); }
    expect(await db.get('SELECT operation_key FROM cloud_outbox WHERE player_id=?',[a.playerId])).toEqual({operation_key:'private-work'});
    await other.service.signIn();
    await other.service.restoreManualBackup(aFile.bytes);
    expect(await other.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({calibrated_rating:1725});
    await expect(other.service.hasLegacyGames()).resolves.toBe(true);
    const legacy = await other.service.legacyBackup();
    await expect(service.restoreManualBackup(legacy,{adoptLegacyData:true})).rejects.toMatchObject({code:'BACKUP_ACCOUNT_MISMATCH'});
    await other.service.restoreManualBackup(legacy);
    expect(await other.db.get('SELECT rating FROM rating_history')).toEqual({rating:1800});
    expect((await other.service.current())?.playerId).toBe(a.playerId);
  } finally { await db.close(); await other.db.close(); }
});

it('rolls back a cloud replacement when writing the matching snapshot fails', async () => {
  const {db,service} = await accountFixture();
  try {
    await service.signIn();
    const initial = await service.capture();
    await db.run('UPDATE player_profile SET calibrated_rating=1950');
    await db.exec("CREATE TRIGGER refuse_stash BEFORE INSERT ON cloud_snapshots BEGIN SELECT RAISE(ABORT,'stash failure'); END;");
    await expect(service.apply(initial)).rejects.toThrow('stash failure');
    expect(await db.get('SELECT calibrated_rating FROM player_profile')).toEqual({calibrated_rating:1950});
    expect((await service.current())?.subject).toBe('subject-A');
  } finally { await db.close(); }
});

it('closes the staging database before committing a cloud restore', async () => {
  const {db,auth,service} = await accountFixture();
  try {
    await service.signIn();
    const initial = await service.capture();
    await db.run('UPDATE player_profile SET calibrated_rating=1980');
    const faulty = new AccountService({db,auth,secrets:new MemorySecretStore(),time:new FakeTime(),ids:seqIds('fault'),
      createTempDb:async bytes => {
        const temp = await openSqlJsDb(bytes);
        if (bytes) return temp;
        return {...temp,close:async () => { await temp.close(); throw new Error('staging close failed'); }};
      }});
    await expect(faulty.apply(initial)).rejects.toThrow('staging close failed');
    expect(await db.get('SELECT calibrated_rating FROM player_profile')).toEqual({calibrated_rating:1980});
    expect((await faulty.current())?.subject).toBe('subject-A');
  } finally { await db.close(); }
});

it('does not reread the account after a committed switch or cloud replacement', async () => {
  const {db,auth,service} = await accountFixture();
  try {
    await service.signIn();
    auth.identity = {subject:'subject-B',name:'Player B'};
    const notified: Array<string | null> = [];
    service.subscribe(player => notified.push(player?.subject ?? null));
    const current = service.current.bind(service);
    service.current = async () => { throw new Error('Account view read failed after commit'); };
    await expect(service.signIn()).resolves.toMatchObject({subject:'subject-B'});
    expect(auth.identity?.subject).toBe('subject-B');
    expect(await current()).toMatchObject({subject:'subject-B'});
    service.current = current;
    const state = await service.capture();
    await db.run('UPDATE player_profile SET calibrated_rating=1701');
    let reads = 0;
    service.current = async () => {
      if (++reads > 1) throw new Error('Account view read failed after commit');
      return current();
    };
    await expect(service.apply(state)).resolves.toBeUndefined();
    expect(await db.get('SELECT calibrated_rating FROM player_profile')).toEqual({calibrated_rating:null});
    expect(notified).toEqual(['subject-B','subject-B']);
    expect(reads).toBe(1);
  } finally { await db.close(); }
});
