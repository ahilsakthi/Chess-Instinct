import { GoogleCloudService } from '../../src/services/googleCloud';
import { cloudFixture, GoogleServer } from './helpers';
import { seqIds } from '../data/helpers';
import { BackupService } from '../../src/services/backup';

it('preserves legacy log metadata without reading or writing spreadsheets', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: '20' });
    await cloud.enqueueGame(await f.addGame());
    expect(await cloud.sync()).toMatchObject({ phase:'IDLE', pending:0, sheetUrl:null });
    await f.db.run("UPDATE cloud_sync_state SET sheet_id='legacy',etag=NULL");
    await cloud.enqueueGame(await f.addGame());
    expect(await cloud.sync()).toMatchObject({ phase:'IDLE', pending:0, sheetUrl:null });
    expect(await f.db.get('SELECT sheet_id FROM cloud_sync_state')).toEqual({sheet_id:'legacy'});
    expect(JSON.parse(f.server.save()!.body!).snapshot.games).toHaveLength(2);
    expect(f.server.calls.every(call => new URL(call.url).hostname === 'www.googleapis.com')).toBe(true);
    expect([...f.server.files.values()].some(file => file.mimeType.includes('spreadsheet'))).toBe(false);
  } finally { await f.db.close(); }
});

it('keeps a deduplicated outbox offline and replays after reopening the service', async () => {
  const f = await cloudFixture();
  try {
    let cloud = new GoogleCloudService({ ...f, buildNumber: 'v17', ids: seqIds('cloud') });
    f.connectivity.online = false;
    await cloud.enqueueSave('APP_PAUSE'); await cloud.enqueueSave('APP_PAUSE');
    expect((await f.db.all('SELECT * FROM cloud_outbox')).length).toBe(1);
    await cloud.sync();
    expect(cloud.status().phase).toBe('OFFLINE');
    expect(f.server.calls).toHaveLength(0);
    f.connectivity.online = true;
    cloud = new GoogleCloudService({ ...f, buildNumber: 'v17', ids: seqIds('reopened') });
    await cloud.sync();
    expect(cloud.status().phase).toBe('IDLE');
    expect(await f.db.all('SELECT * FROM cloud_outbox')).toHaveLength(0);
    expect(JSON.parse(f.server.save()!.body!).snapshot.rating).toBe(1608);
  } finally { await f.db.close(); }
});

it('keeps a failed restore visible across account-ready and automatic cooldown until retry', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' });
    f.server.loseWriteResponseOnce = true;
    const failed = await cloud.sync();
    expect(failed.phase).toBe('ERROR');
    await cloud.enqueueSave('ACCOUNT_READY');
    expect(cloud.status()).toMatchObject({ phase: 'ERROR', message: failed.message, pending: 2 });
    expect(await cloud.sync({ trigger: 'AUTO' })).toMatchObject({ phase: 'ERROR', message: failed.message });
    expect((await cloud.sync()).phase).toBe('IDLE');
  } finally { await f.db.close(); }
});

it('preserves all five games once after a lost Drive response', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' });
    for (let i = 0; i < 5; i++) await cloud.enqueueGame(await f.addGame());
    f.server.loseWriteResponseOnce = true;
    await cloud.sync();
    expect(cloud.status().phase).toBe('ERROR');
    expect(await f.db.all('SELECT * FROM cloud_outbox')).not.toHaveLength(0);
    await cloud.sync(); await cloud.sync();
    expect(cloud.status().phase).toBe('IDLE');
    const saved = JSON.parse(f.server.save()!.body!);
    expect(saved.snapshot.games).toHaveLength(5);
    expect(Object.keys(saved.gameRatings)).toHaveLength(5);
    expect([...f.server.files.values()].filter((file) => file.mimeType === 'application/json')).toHaveLength(1);
  } finally { await f.db.close(); }
});

it('restores a full accepted save to a second phone without mixing accounts', async () => {
  const server = new GoogleServer(); const a = await cloudFixture(server); const b = await cloudFixture(server);
  try {
    const cloudA = new GoogleCloudService({ ...a, buildNumber: 'v17' });
    await a.db.run('UPDATE player_profile SET calibrated_rating = 1700 WHERE id=1');
    for (let i = 0; i < 3; i++) await cloudA.enqueueGame(await a.addGame());
    await cloudA.sync();
    const cloudB = new GoogleCloudService({ ...b, buildNumber: 'v17' });
    await cloudB.sync();
    expect(cloudB.status().phase).toBe('IDLE');
    expect(await b.db.get('SELECT COUNT(*) count FROM games')).toEqual({ count: 3 });
    expect(await b.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1700 });
    expect(await b.accounts.current()).toMatchObject({ subject: 'google-player' });
  } finally { await a.db.close(); await b.db.close(); }
});

it('keeps each phone benchmark local while restoring the same player progress', async () => {
  const server = new GoogleServer(); const a = await cloudFixture(server); const b = await cloudFixture(server);
  try {
    const cloudA = new GoogleCloudService({ ...a, buildNumber: 'v17' });
    const cloudB = new GoogleCloudService({ ...b, buildNumber: 'v17' });
    await a.db.run('UPDATE player_profile SET device_budgets=? WHERE id=1', [JSON.stringify({ threads: 4, hashMb: 256 })]);
    await a.db.run('UPDATE player_profile SET calibrated_rating=1700 WHERE id=1');
    await b.db.run('UPDATE player_profile SET device_budgets=? WHERE id=1', [JSON.stringify({ threads: 1, hashMb: 32 })]);
    await cloudA.sync(); await cloudB.sync();
    expect(await b.db.get('SELECT device_budgets FROM player_profile')).toEqual({ device_budgets: JSON.stringify({ threads: 1, hashMb: 32 }) });
    await cloudB.sync();
    expect(cloudB.status().phase).toBe('IDLE');
  } finally { await a.db.close(); await b.db.close(); }
});

it('asks on divergent saves even when timestamps and game counts match, then remembers the choice', async () => {
  const server = new GoogleServer(); const a = await cloudFixture(server); const b = await cloudFixture(server);
  try {
    const cloudA = new GoogleCloudService({ ...a, buildNumber: 'v17' });
    const cloudB = new GoogleCloudService({ ...b, buildNumber: 'v17' });
    await cloudA.enqueueSave('MANUAL'); await cloudA.sync(); await cloudB.sync();
    await a.db.run('UPDATE player_profile SET calibrated_rating=1700 WHERE id=1');
    await b.db.run('UPDATE player_profile SET calibrated_rating=1500 WHERE id=1');
    await cloudA.enqueueSave('MANUAL'); await cloudA.sync();
    await cloudB.enqueueSave('MANUAL'); await cloudB.sync();
    expect(cloudB.status().phase).toBe('CONFLICT');
    const conflict = cloudB.status();
    const calls = server.calls.length;
    await cloudB.enqueueSave('ACCOUNT_READY');
    expect(cloudB.status()).toMatchObject(conflict);
    expect(await cloudB.sync({ trigger: 'AUTO' })).toMatchObject(conflict);
    expect(server.calls).toHaveLength(calls);
    expect(await b.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1500 });
    await cloudB.resolveConflict('CLOUD'); await cloudB.sync();
    expect(cloudB.status().phase).toBe('IDLE');
    expect(await b.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1700 });
  } finally { await a.db.close(); await b.db.close(); }
});

it('uses the cloud ETag so another phone cannot be overwritten between comparison and write', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' });
    await cloud.sync();
    await f.db.run('UPDATE player_profile SET calibrated_rating=1750 WHERE id=1'); await cloud.enqueueSave('MANUAL');
    f.server.beforePatch = () => { f.server.save()!.revision++; };
    await cloud.sync();
    expect(cloud.status().phase).toBe('CONFLICT');
    expect(JSON.parse(f.server.save()!.body!).snapshot.rating).toBe(1608);
    expect(await f.db.all('SELECT * FROM cloud_outbox')).not.toHaveLength(0);
    f.setIdentity({ subject: 'other-google-player', name: 'Other player' });
    await f.accounts.signIn();
    await cloud.enqueueSave('ACCOUNT_READY');
    expect(cloud.status()).toMatchObject({ phase: 'PENDING', savedAt: null, sheetUrl: null });
    expect(cloud.status().conflict).toBeUndefined();
    await expect(cloud.resolveConflict('PHONE')).rejects.toThrow(/check the cloud save/i);
  } finally { await f.db.close(); }
});

it('deduplicates errors, redacts credentials and keeps only the last 500 error records on Drive', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' });
    for (let i = 0; i < 502; i++) { f.time.advance(1000); await cloud.recordError({ id: `error-${i}`, screen: 'Play', action: 'Save', message: 'Bearer secret-value' }); }
    await cloud.recordError({ id: 'error-501', screen: 'Play', action: 'Save', message: 'Bearer secret-value' });
    await cloud.sync(); await cloud.sync();
    const rows = JSON.parse(f.server.save()!.body!).errors;
    expect(rows).toHaveLength(500);
    expect(rows[0].time).toBe('2026-12-10T12:00:03.000Z');
    expect(JSON.stringify(rows)).not.toContain('secret-value');
  } finally { await f.db.close(); }
});

it('leaves a save pending during an active game and never writes its position to Drive', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' });
    const { GameService } = await import('../../src/services/gameService');
    const { FakeEngine, fakeDrawRules } = await import('../data/helpers');
    const games = new GameService({ db: f.db, time: f.time, ids: seqIds('active'), engine: new FakeEngine(), drawRules: fakeDrawRules() });
    const { game } = await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
    await cloud.enqueueSave('APP_PAUSE'); await cloud.sync();
    expect(cloud.status().phase).toBe('PENDING');
    expect(await f.db.all('SELECT * FROM cloud_outbox')).toHaveLength(1);
    expect(f.server.calls).toHaveLength(0);
    await games.resign(game.gameId); await cloud.sync();
    expect(cloud.status().phase).toBe('IDLE');
    expect(JSON.parse(f.server.save()!.body!).snapshot.games).toHaveLength(1);
  } finally { await f.db.close(); }
});

it('never replaces local progress from a tampered remote save and retains pending retry work', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' });
    await cloud.sync();
    const file = f.server.save()!; const payload = JSON.parse(file.body!);
    payload.snapshot.tables.player_profile[0].id = 2;
    file.body = JSON.stringify(payload); file.revision++;
    await cloud.enqueueSave('MANUAL'); await cloud.sync();
    expect(cloud.status().phase).toBe('ERROR');
    expect(await f.db.get('SELECT display_name FROM player_profile')).toEqual({ display_name: 'Player' });
    expect(await f.db.all('SELECT * FROM cloud_outbox')).not.toHaveLength(0);
  } finally { await f.db.close(); }
});

it('keeps auth failures out of payloads and never acknowledges the unsaved queue', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' });
    await cloud.enqueueSave('MANUAL');
    const request = f.auth.request;
    f.auth.request = async () => ({ status: 401, headers: {}, body: 'Bearer never-record-this' });
    await cloud.sync();
    expect(cloud.status().phase).toBe('ERROR');
    expect(await f.db.all('SELECT * FROM cloud_outbox')).not.toHaveLength(0);
    expect(JSON.stringify(await f.db.all('SELECT * FROM cloud_errors'))).not.toContain('never-record-this');
    f.auth.request = request; await cloud.sync();
    expect(cloud.status().phase).toBe('IDLE');
  } finally { await f.db.close(); }
});

it('queues a foreground result while Drive is slow and fences a stale remote pull', async () => {
  const server = new GoogleServer(); const a = await cloudFixture(server); const b = await cloudFixture(server);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    const cloudA = new GoogleCloudService({ ...a, buildNumber: 'v17' });
    const cloudB = new GoogleCloudService({ ...b, buildNumber: 'v17' });
    await cloudA.sync(); await cloudB.sync();
    await a.db.run('UPDATE player_profile SET calibrated_rating=1700 WHERE id=1'); await cloudA.enqueueSave('MANUAL'); await cloudA.sync();
    let reached!: () => void; const reading = new Promise<void>((resolve) => { reached = resolve; });
    const request = b.auth.request;
    b.auth.request = async (req) => { const response = await request(req); if (req.url.includes('alt=media')) { reached(); await gate; } return response; };
    const syncing = cloudB.sync(); await reading;
    await b.db.run('UPDATE player_profile SET calibrated_rating=1750 WHERE id=1');
    let enqueued = false;
    const foreground = cloudB.enqueueSave('PUZZLE_END').then(() => { enqueued = true; });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const finishedWithoutNetwork = enqueued;
    release(); await foreground; await syncing;
    expect(finishedWithoutNetwork).toBe(true);
    expect(await b.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1750 });
    expect(await b.db.all('SELECT * FROM cloud_outbox')).not.toHaveLength(0);
    expect(cloudB.status().phase).toBe('CONFLICT'); // bounded follow-up compares the newly retained phone result
  } finally { release?.(); await a.db.close(); await b.db.close(); }
});

it('rechecks local content inside the destination restore transaction, after remote validation', async () => {
  const server = new GoogleServer(); const a = await cloudFixture(server); const b = await cloudFixture(server);
  try {
    const cloudA = new GoogleCloudService({ ...a, buildNumber: 'v17' }); const cloudB = new GoogleCloudService({ ...b, buildNumber: 'v17' });
    await cloudA.sync(); await cloudB.sync();
    await a.db.run('UPDATE player_profile SET calibrated_rating=1700 WHERE id=1'); await cloudA.enqueueSave('MANUAL'); await cloudA.sync();
    const restore = BackupService.prototype.restoreBackup;
    let changed = false;
    vi.spyOn(BackupService.prototype, 'restoreBackup').mockImplementation(async function (this: BackupService, bytes, manifest, options) {
      if (options?.preserveCloudTables && !changed) { changed = true; await b.db.run('UPDATE player_profile SET calibrated_rating=1750 WHERE id=1'); }
      return restore.call(this, bytes, manifest, options);
    });
    await cloudB.sync();
    expect(changed).toBe(true);
    expect(await b.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1750 });
    expect(cloudB.status().phase).toBe('CONFLICT');
  } finally { vi.restoreAllMocks(); await a.db.close(); await b.db.close(); }
});

it('detects and uploads lesson progress stored in the audit table', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' }); await cloud.sync();
    await f.db.run("INSERT INTO audit_log(id,event,detail,created_at) VALUES('learn','LEARNING_PROGRESS',?,?)", [JSON.stringify({ placementDone: true, startingLevel: 1, stepProgress: { lesson1: 1 } }), f.time.nowIso()]);
    await cloud.enqueueSave('LESSON_END'); await cloud.sync();
    expect(JSON.parse(f.server.save()!.body!).snapshot.tables.audit_log.some((row: { event: string }) => row.event === 'LEARNING_PROGRESS')).toBe(true);
  } finally { await f.db.close(); }
});

it('scrubs emails and phone identifiers before persisting an error', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' });
    await cloud.recordError({ screen: 'User user@example.test', action: 'Call +91 98765 43210', message: 'Failed for user@example.test / +91 98765 43210' });
    const stored = JSON.stringify(await f.db.all('SELECT * FROM cloud_errors'));
    expect(stored).not.toContain('user@example.test'); expect(stored).not.toContain('98765');
  } finally { await f.db.close(); }
});

it('keeps queued games with their original account when another account signs in', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f, buildNumber: 'v17' });
    const a = (await f.accounts.current())!;
    const game = await f.addGame(); await cloud.enqueueGame(game);
    f.setIdentity({ subject: 'other-google-player', name: 'Other player' });
    const b = await f.accounts.signIn();
    await expect(cloud.enqueueGame(game)).rejects.toThrow(/finish this game/i);
    expect(await f.db.all('SELECT * FROM cloud_outbox WHERE player_id=?', [b.playerId])).toHaveLength(0);
    expect(await f.db.all('SELECT * FROM cloud_outbox WHERE player_id=?', [a.playerId])).toHaveLength(1);
    await cloud.enqueueSave('APP_PAUSE');
    expect(await f.db.all('SELECT * FROM cloud_outbox WHERE player_id=?', [b.playerId])).toHaveLength(1);
    f.setIdentity({ subject: 'google-player', name: 'Player' }); await f.accounts.signIn();
    expect(await f.db.get('SELECT id FROM games WHERE id=?', [game])).toEqual({ id: game });
  } finally { await f.db.close(); }
});

it('refuses an error carrying another account owner without writing either account error log', async () => {
  const f = await cloudFixture();
  try {
    const cloud = new GoogleCloudService({ ...f,buildNumber: 'v17' });
    const first=(await f.accounts.current())!;
    f.setIdentity({ subject: 'other-google-player',name: 'Other player' });await f.accounts.signIn();
    await expect(cloud.recordError({ id: 'old-error',screen: 'Play',action: 'Save',message: 'failed' },first.playerId)).rejects.toThrow(/player changed/i);
    expect(await f.db.get('SELECT COUNT(*) c FROM cloud_errors')).toEqual({ c: 0 });
    expect(await f.db.get('SELECT COUNT(*) c FROM cloud_outbox')).toEqual({ c: 0 });
  } finally { await f.db.close(); }
});
