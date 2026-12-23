import { expect,it } from 'vitest';
import { GoogleCloudService } from '../../src/services/googleCloud';
import { cloudFixture,GoogleServer } from './helpers';
import { BackupService, sha256Hex } from '../../src/services/backup';
import { AccountService, snapshotHash } from '../../src/services/accountService';
import { importPgn } from '../../src/lichess/gamesSync';
import { MovesRepo } from '../../src/data/repositories/movesRepo';
import type { CloudSnapshot } from '../../src/shared/types';
import { SCHEMA_VERSION } from '../../src/data/migrate';
import { insertPuzzle } from '../training/helpers';
import { seedCompactPuzzleBank } from '../../src/data/compactPuzzleBank';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { MemorySecretStore } from '../data/helpers';
import { STANDARD_START_FEN } from '../../src/domain/startPosition';

const remoteLookup = (url: string) => url.includes('appProperties') || decodeURIComponent(url).includes("key='playerId'");
function deferred() { let resolve!: () => void;const promise=new Promise<void>((done) => { resolve=done; });return { promise,resolve }; }

it('throttles persistent errors and updates the same revision with the latest sanitized diagnostic',async()=>{
  const f=await cloudFixture();
  try {
    let tries=0;
    f.auth.request=async()=>{tries++;throw new Error('failure '+tries+' user@example.test');};
    const cloud=new GoogleCloudService({...f,buildNumber:'17'});
    for(let i=0;i<8;i++) await cloud.sync();
    expect(Date.parse(cloud.nextRetryAt()!)-f.time.nowMs()).toBeGreaterThanOrEqual(900000);
    await cloud.sync({trigger:'AUTO'});expect(tries).toBe(8);
    expect(await f.db.all("SELECT message FROM cloud_errors WHERE id='sync:errors:1'")).toEqual([{message:'failure 8 [email removed]'}]);
  } finally {await f.db.close();}
});

it('keeps complete immutable saves without tags, retries a lost response once and rejects concurrent branches', async () => {
  const f=await cloudFixture();
  try {
    const saves=()=>[...f.server.files.values()].filter(file=>file.mimeType==='application/json');
    let fork=false,patches=0;
    const auth={...f.auth,driveMetadataVersions:true,request:async(req:Parameters<typeof f.auth.request>[0])=>{
      const url=new URL(req.url);
      if(req.url.includes('fields=id,version,sha256Checksum')) {
        const file=f.server.files.get(url.pathname.split('/').pop()!)!;
        return {status:200,headers:{},body:JSON.stringify({id:file.id,version:String(file.revision),sha256Checksum:await sha256Hex(new TextEncoder().encode(file.body))})};
      }
      if(req.method==='PATCH') patches++;
      const res=await f.auth.request(req);
      if(fork && req.url.includes('uploadType=multipart')) {
        const newest=saves().at(-1)!;
        f.server.files.set('sibling',{...newest,id:'sibling'});
      }
      if(url.searchParams.has('q')) {
        const list=JSON.parse(res.body);
        for(const file of list.files) file.version=String(file.revision);
        res.body=JSON.stringify(list);
      }
      return {...res,headers:{}};
    }};
    const cloud=new GoogleCloudService({...f,auth,buildNumber:'17'});
    expect((await cloud.sync()).phase).toBe('IDLE');
    const original=saves()[0]!.body;
    await f.db.run('UPDATE player_profile SET calibrated_rating=1777 WHERE id=1');
    f.server.loseWriteResponseOnce=true;
    expect((await cloud.sync()).phase).toBe('ERROR');
    expect((await cloud.sync()).phase).toBe('IDLE');
    expect((await cloud.sync()).phase).toBe('IDLE');
    expect(saves()).toHaveLength(2);expect(saves()[0]!.body).toBe(original);
    expect(JSON.parse(saves()[1]!.body!).snapshot.rating).toBe(1777);
    const [older,confirmed]=saves();
    const before=f.server.calls.length;
    f.server.files.delete(confirmed!.id);
    const partial=await cloud.sync({trigger:'AUTO'});
    expect(partial.phase).toBe('ERROR');
    expect(partial.message).toMatch(/Drive.*Trash/i);
    await cloud.enqueueSave('EDIT');
    expect(cloud.status().phase).toBe('ERROR');
    expect(cloud.status().message).toBe(partial.message);
    expect(await cloud.sync({trigger:'AUTO'})).toMatchObject({phase:'ERROR',message:partial.message});
    expect(await f.db.get('SELECT calibrated_rating FROM player_profile WHERE id=1')).toEqual({calibrated_rating:1777});
    f.server.files.delete(older!.id);
    expect((await cloud.sync()).phase).toBe('ERROR');
    expect(f.server.calls.slice(before).some(req=>req.method==='POST'||req.method==='PATCH')).toBe(false);
    f.server.files.set(older!.id,older!);
    f.server.files.set(confirmed!.id,confirmed!);
    expect((await cloud.sync()).phase).toBe('IDLE');
    expect(cloud.status().message).toBeUndefined();
    await f.db.run('UPDATE player_profile SET calibrated_rating=1800 WHERE id=1');
    fork=true;
    expect((await cloud.sync()).phase).toBe('ERROR');
    expect(cloud.status().message).toMatch(/both copies/i);
    expect((await cloud.sync()).phase).toBe('ERROR');
    expect(saves()).toHaveLength(4);expect(patches).toBe(0);
    await f.accounts.signOut();
    expect(cloud.status().message).toBeUndefined();
  } finally { await f.db.close(); }
});

it('caches a checksum-confirmed creation and refuses a mismatched media body before patching', async () => {
  const f=await cloudFixture();
  try {
    let media=0, patches=0;
    const auth={...f.auth,driveMetadataVersions:true,request:async(req:Parameters<typeof f.auth.request>[0]): ReturnType<typeof f.auth.request> =>{
      if(req.url.includes('fields=id,version,sha256Checksum')) {
        const file=f.server.save()!;
        const sha256Checksum=await sha256Hex(new TextEncoder().encode(file.body));
        return {status:200,headers:{ETag:'"1"'},body:JSON.stringify({id:file.id,version:String(file.revision),sha256Checksum})};
      }
      if(req.method==='PATCH') patches++;
      const res=await f.auth.request(req);
      if(req.url.includes('alt=media')) {media++;return {...res,headers:{},body:res.body+' '};}
      return {...res,headers:{}};
    }};
    const cloud=new GoogleCloudService({...f,auth,buildNumber:'17'});
    expect((await cloud.sync()).phase).toBe('IDLE');
    expect((await cloud.sync({trigger:'AUTO'})).phase).toBe('IDLE');expect(media).toBe(0);
    await f.db.run('UPDATE player_profile SET calibrated_rating=1777 WHERE id=1');
    expect((await cloud.sync()).phase).toBe('ERROR');expect(media).toBe(1);expect(patches).toBe(0);
  } finally { await f.db.close(); }
});

it('checks metadata when media has no tag, fences mutations, and honours manual requests during a quick check', async () => {
  const f=await cloudFixture(); const gate=deferred(),entered=deferred();
  try {
    let pause=false, media=0, patches=0, race=false, weak=false;
    const auth={...f.auth,driveMetadataVersions:true,request:async(req:Parameters<typeof f.auth.request>[0]): ReturnType<typeof f.auth.request> =>{
      if(req.url.includes('fields=id,version,sha256Checksum')) {
        const file=f.server.save()!;
        if(pause) { entered.resolve();await gate.promise; }
        return {status:200,headers:{etag: weak?'W/"1"':'"meta'+file.revision+'"'},body:JSON.stringify({id:file.id,version:String(file.revision)})};
      }
      if(req.method==='PATCH') {
        patches++;
        expect(req.headers?.['If-Match']).toBe('"meta'+f.server.save()!.revision+'"');
        req={...req,headers:{...req.headers,'If-Match':'"'+f.server.save()!.revision+'"'}};
      }
      const res=await f.auth.request(req);
      if(req.url.includes('alt=media')) {media++;if(race) f.server.save()!.revision++; }
      return {...res,headers:{}};
    }};
    const cloud=new GoogleCloudService({...f,auth,buildNumber:'17'});
    expect((await cloud.sync()).phase).toBe('IDLE');
    expect((await cloud.sync()).phase).toBe('IDLE');
    const count=media;pause=true;
    const check=cloud.sync({trigger:'AUTO'});await entered.promise;
    const manual=cloud.sync();gate.resolve();await check;
    expect((await manual).phase).toBe('IDLE');expect(media).toBe(count+1);
    expect((await cloud.sync({trigger:'AUTO'})).phase).toBe('IDLE');expect(media).toBe(count+1);
    await f.db.run('UPDATE player_profile SET calibrated_rating=1777 WHERE id=1');
    expect((await cloud.sync()).phase).toBe('IDLE');expect(patches).toBe(1);
    await f.db.run('UPDATE player_profile SET calibrated_rating=1800 WHERE id=1');
    race=true;expect((await cloud.sync()).phase).toBe('ERROR');
    race=false;weak=true;expect((await cloud.sync()).phase).toBe('ERROR');
    expect(patches).toBe(1);
  } finally { gate.resolve();await f.db.close(); }
});

it('checks unchanged pause checkpoints without a saving banner or rewriting Sheets, but uploads edits', async () => {
  const f=await cloudFixture();
  try {
    const cloud=new GoogleCloudService({...f,buildNumber:'17'});
    expect((await cloud.sync()).phase).toBe('IDLE');
    const request=f.auth.request, phases:string[]=[];
    let checks=0, sheets=0;
    f.auth.request=async req=>{
      if(req.headers?.['If-None-Match']) {
        checks++;
        return {status:304,body:'',headers:{}};
      }
      if(req.url.includes('sheets.googleapis.com')) sheets++;
      return request(req);
    };
    cloud.subscribe(status=>phases.push(status.phase));
    await cloud.enqueueSave('APP_PAUSE');
    expect(await cloud.sync({trigger:'AUTO'})).toMatchObject({phase:'IDLE',pending:0});
    await cloud.sync({trigger:'AUTO'});
    expect({checks,sheets}).toEqual({checks:2,sheets:0});
    expect(phases.filter(phase => phase === 'CHECKING')).toHaveLength(2);
    expect(phases).not.toContain('SYNCING');
    await f.db.run('UPDATE player_profile SET calibrated_rating=1777 WHERE id=1');
    await cloud.enqueueSave('APP_PAUSE');
    expect((await cloud.sync({trigger:'AUTO'})).phase).toBe('IDLE');
    expect(JSON.parse(f.server.save()!.body!).snapshot.rating).toBe(1777);
    expect(phases).toContain('SYNCING');
    expect(sheets).toBeGreaterThan(0);
  } finally { await f.db.close(); }
});

it('preserves newer pause revisions during checks and fully syncs a subsequent edit', async () => {
  const f=await cloudFixture();
  try {
    const cloud=new GoogleCloudService({...f,buildNumber:'17'});
    await cloud.sync();
    const request=f.auth.request;
    let checks=0;
    f.auth.request=async req=>{
      if(req.headers?.['If-None-Match']) {
        checks++;
        await cloud.enqueueSave('APP_PAUSE');
        return {status:304,body:'',headers:{}};
      }
      return request(req);
    };
    await cloud.enqueueSave('APP_PAUSE');
    expect(await cloud.sync({trigger:'AUTO'})).toMatchObject({phase:'PENDING',pending:1});
    expect(checks).toBe(2);
    expect(await f.db.get('SELECT revision FROM cloud_outbox')).toEqual({revision:3});
    await cloud.enqueueSave('EDIT');
    expect(await cloud.sync({trigger:'AUTO'})).toMatchObject({phase:'IDLE',pending:0});
    expect(checks).toBe(2);
  } finally { await f.db.close(); }
});

it('uploads an edit committed while a pause checkpoint waits for a Drive 304', async () => {
  const f=await cloudFixture();
  try {
    const cloud=new GoogleCloudService({...f,buildNumber:'17'});
    const playerId=(await f.accounts.current())!.playerId;
    expect((await cloud.sync()).phase).toBe('IDLE');
    expect(JSON.parse(f.server.save()!.body!).snapshot.rating).not.toBe(1777);
    const request=f.auth.request;
    let checks=0;
    f.auth.request=async req=>{
      if(req.headers?.['If-None-Match']) {
        checks++;
        await cloud.saveLocalEdit(playerId, async tx=>{
          await tx.run('UPDATE player_profile SET calibrated_rating=1777 WHERE id=1');
        });
        return {status:304,body:'',headers:{}};
      }
      return request(req);
    };
    await cloud.enqueueSave('APP_PAUSE');
    expect(await cloud.sync({trigger:'AUTO'})).toMatchObject({phase:'IDLE',pending:0});
    expect(checks).toBe(1);
    expect(JSON.parse(f.server.save()!.body!).snapshot.rating).toBe(1777);
    expect(await f.db.all('SELECT operation_key FROM cloud_outbox')).toEqual([]);
  } finally { await f.db.close(); }
});

it('uses a conditional Drive read only for unchanged automatic checks with a clean outbox', async () => {
  const f=await cloudFixture();
  try {
    await new GoogleCloudService({...f,buildNumber:'17'}).sync();
    const request=f.auth.request; let checks=0, sheetWrites=0;
    f.auth.request=async(req)=>{
      if(req.headers?.['If-None-Match']) {
        checks++;expect(req.headers['If-None-Match']).toBe('"1"');
        return {status:304,body:'',headers:{}};
      }
      if(req.url.includes('batchUpdate')) sheetWrites++;
      return request(req);
    };
    const reboot=new GoogleCloudService({...f,buildNumber:'17'});
    expect((await reboot.sync({trigger:'AUTO'})).phase).toBe('IDLE');
    expect(checks).toBe(1);expect(sheetWrites).toBe(0);
    await f.db.run('UPDATE player_profile SET calibrated_rating=1777 WHERE id=1');
    expect((await reboot.sync({trigger:'AUTO'})).phase).toBe('IDLE');
    expect(JSON.parse(f.server.save()!.body!).snapshot.rating).toBe(1777);
    await reboot.enqueueSave('MANUAL');
    expect((await reboot.sync({trigger:'AUTO'})).phase).toBe('IDLE');
    await reboot.sync();
    expect(checks).toBe(1);
  } finally { await f.db.close(); }
});

it('coalesces concurrent callers into one pass when no new result arrived',async () => {
  const f=await cloudFixture();const gate=deferred(),entered=deferred();
  try {
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' });const request=f.auth.request;let lookups=0;
    f.auth.request=async (req) => { if(remoteLookup(req.url)) { lookups++;entered.resolve();await gate.promise; }return request(req); };
    await cloud.enqueueSave('PAUSE');const first=cloud.sync();await entered.promise;
    const calls=Array.from({ length:50 },() => cloud.sync());
    const samePromise=calls.every((call) => call===first);
    gate.resolve();await Promise.all([first,...calls]);
    expect(samePromise).toBe(true);
    expect(lookups).toBe(1);expect(cloud.status().phase).toBe('IDLE');
  } finally { gate.resolve();await f.db.close(); }
});

it('saves a newer outbox revision in one bounded follow-up after slow HTTP',async () => {
  const f=await cloudFixture();const gate=deferred(),entered=deferred();
  try {
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' });const request=f.auth.request;let lookups=0;
    f.auth.request=async (req) => { if(remoteLookup(req.url)) { if(++lookups===1) { entered.resolve();await gate.promise; } }return request(req); };
    await cloud.enqueueSave('PAUSE');const syncing=cloud.sync();await entered.promise;
    await f.db.run('UPDATE player_profile SET calibrated_rating=1777 WHERE id=1');await cloud.enqueueSave('RESULT');
    gate.resolve();await syncing;
    expect(lookups).toBe(2);expect(cloud.status().phase).toBe('IDLE');
    expect(JSON.parse(f.server.save()!.body!).snapshot.rating).toBe(1777);
    expect(await f.db.all('SELECT * FROM cloud_outbox')).toHaveLength(0);
  } finally { gate.resolve();await f.db.close(); }
});

it('never grows an unbounded work chain when writes continue throughout both passes',async () => {
  const f=await cloudFixture();
  try {
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' });const request=f.auth.request;let lookups=0;
    f.auth.request=async (req) => {
      if(remoteLookup(req.url)) { ++lookups;await f.db.run('UPDATE player_profile SET calibrated_rating=? WHERE id=1',[1700+lookups]);await cloud.enqueueSave('NEW_RESULT'); }
      return request(req);
    };
    await cloud.enqueueSave('PAUSE');await cloud.sync();
    expect(lookups).toBe(2);expect(cloud.status().phase).toBe('PENDING');
    expect(await f.db.all('SELECT * FROM cloud_outbox')).not.toHaveLength(0);
  } finally { await f.db.close(); }
});

it('honours429 Retry-After seconds for automatic and explicit manual calls without polling HTTP',async () => {
  const f=await cloudFixture();
  try {
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' });const request=f.auth.request;let blocked=true,requests=0;
    f.auth.request=async (req) => { requests++;return blocked ? { status:429,headers:{ 'Retry-After':'120' },body:'' } : request(req); };
    await cloud.enqueueSave('RESULT');await cloud.sync();
    expect(cloud.nextRetryAt()).toBe(new Date(f.time.nowMs()+120000).toISOString());
    for(let i=0;i<20;i++) await cloud.sync({ trigger:i%2 ? 'AUTO':'MANUAL' });
    expect(requests).toBe(1);expect(await f.db.all('SELECT * FROM cloud_outbox')).not.toHaveLength(0);
    f.time.advance(119999);await cloud.sync();expect(requests).toBe(1);
    blocked=false;f.time.advance(1);await cloud.sync();expect(cloud.status().phase).toBe('IDLE');expect(cloud.nextRetryAt()).toBeNull();
  } finally { await f.db.close(); }
});

it('accepts HTTP-date Retry-After and backs off a malformed/absent retry header exponentially',async () => {
  const f=await cloudFixture();
  try {
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' });let requests=0;
    f.auth.request=async () => ({ status:429,headers:{ 'retry-after':++requests===1 ? new Date(f.time.nowMs()+90000).toUTCString():'invalid' },body:'' });
    await cloud.enqueueSave('RESULT');await cloud.sync();const first=Date.parse(cloud.nextRetryAt()!);
    expect(first).toBe(f.time.nowMs()+90000);f.time.advance(90000);await cloud.sync();
    const second=Date.parse(cloud.nextRetryAt()!)-f.time.nowMs();expect(second).toBeGreaterThan(0);
    f.time.advance(second);await cloud.sync();expect(Date.parse(cloud.nextRetryAt()!)-f.time.nowMs()).toBeGreaterThan(second);
  } finally { await f.db.close(); }
});

it('allows an explicit manual retry of a transient failure while AUTO obeys backoff',async () => {
  const f=await cloudFixture();
  try {
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' });const request=f.auth.request;let failed=true,requests=0;
    f.auth.request=async (req) => { requests++;if(failed) throw new Error('connection lost');return request(req); };
    await cloud.enqueueSave('RESULT');await cloud.sync({ trigger:'AUTO' });expect(cloud.nextRetryAt()).not.toBeNull();
    await cloud.sync({ trigger:'AUTO' });expect(requests).toBe(1);
    failed=false;await cloud.sync({ trigger:'MANUAL' });expect(cloud.status().phase).toBe('IDLE');
  } finally { await f.db.close(); }
});

it('does not swallow a manual retry that arrives during an automatic cooldown check',async () => {
  const f=await cloudFixture();const gate=deferred(),entered=deferred();
  try {
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' }),request=f.auth.request;let failed=true,requests=0;
    f.auth.request=async (req) => { requests++;if(failed) throw new Error('connection lost');return request(req); };
    await cloud.enqueueSave('RESULT');await cloud.sync({ trigger:'AUTO' });
    failed=false;const get=f.db.get.bind(f.db);let held=false;
    f.db.get=async <T,>(sql:string,params?:unknown[]) => { if(sql.includes('SELECT folder_id') && !held) { held=true;entered.resolve();await gate.promise; }return get<T>(sql,params); };
    const automatic=cloud.sync({ trigger:'AUTO' });await entered.promise;const manual=cloud.sync({ trigger:'MANUAL' });
    gate.resolve();await Promise.all([automatic,manual]);expect(requests).toBeGreaterThan(1);expect(cloud.status().phase).toBe('IDLE');
  } finally { gate.resolve();await f.db.close(); }
});

it('persists mandatory retry deadlines across reopening the cloud service',async () => {
  const f=await cloudFixture();
  try {
    let requests=0;f.auth.request=async () => { requests++;return { status:429,headers:{ 'retry-after':'60' },body:'' }; };
    const first=new GoogleCloudService({ ...f,buildNumber:'17' });await first.enqueueSave('RESULT');await first.sync();
    const second=new GoogleCloudService({ ...f,buildNumber:'17' });await second.sync({ trigger:'MANUAL' });
    expect(requests).toBe(1);expect(second.nextRetryAt()).toBe(first.nextRetryAt());
  } finally { await f.db.close(); }
});

it('backs off Drive403 quota errors without treating permission errors as a rate limit',async () => {
  const f=await cloudFixture();
  try {
    let requests=0;f.auth.request=async () => { requests++;return { status:403,headers:{},body:JSON.stringify({ error:{ errors:[{ reason:'userRateLimitExceeded' }] } }) }; };
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' });await cloud.enqueueSave('RESULT');await cloud.sync();
    expect(cloud.status().phase).toBe('PENDING');await cloud.sync({ trigger:'MANUAL' });expect(requests).toBe(1);
  } finally { await f.db.close(); }
});

it('applies an explicit conflict choice made immediately by a status listener after the current pass',async () => {
  const server=new GoogleServer(),a=await cloudFixture(server),b=await cloudFixture(server);
  try {
    const cloudA=new GoogleCloudService({ ...a,buildNumber:'17' }),cloudB=new GoogleCloudService({ ...b,buildNumber:'17' });
    await cloudA.sync();await cloudB.sync();
    await a.db.run('UPDATE player_profile SET calibrated_rating=1700 WHERE id=1');await cloudA.enqueueSave('RESULT');await cloudA.sync();
    await b.db.run('UPDATE player_profile SET calibrated_rating=1500 WHERE id=1');await cloudB.enqueueSave('RESULT');
    let choice:Promise<unknown>|undefined;
    const remove=cloudB.subscribe((status) => { if(status.phase==='CONFLICT' && !choice) choice=cloudB.resolveConflict('PHONE'); });
    await cloudB.sync();await choice;remove();
    expect(choice).toBeDefined();expect(cloudB.status().phase).toBe('IDLE');expect(JSON.parse(server.save()!.body!).snapshot.rating).toBe(1500);
  } finally { await a.db.close();await b.db.close(); }
});

it('does not materialize an unchanged known remote database when no remote user rows will be applied',async () => {
  const f=await cloudFixture();
  try {
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' });await cloud.sync();
    const restore=vi.spyOn(BackupService.prototype,'restoreBackup');
    await cloud.enqueueSave('PAUSE');await cloud.sync();expect(restore).not.toHaveBeenCalled();
    await f.db.run('UPDATE player_profile SET calibrated_rating=1700 WHERE id=1');await cloud.enqueueSave('RESULT');await cloud.sync();
    expect(restore).not.toHaveBeenCalled();expect(JSON.parse(f.server.save()!.body!).snapshot.rating).toBe(1700);
  } finally { vi.restoreAllMocks();await f.db.close(); }
});

it.each([11, 12, 13])('preserves history and hash when upgrading a schema %i cloud save', async (version) => {
  const f=await cloudFixture();
  try {
    const [gameId] = (await importPgn(f.db, '[White "Player"]\n[Black "Other"]\n[Result "1/2-1/2"]\n\n1. e4 e5 1/2-1/2', { playerColor: 'WHITE' })).gameIds;
    await insertPuzzle(f.db, { id: 'legacy', rating: 1600 });
    const oldShape = (snapshot: CloudSnapshot) => {
      snapshot.schemaVersion = version;
      for (const move of snapshot.tables.game_moves!) delete move.player_reflection;
      for (const puzzle of snapshot.tables.puzzles!) delete puzzle.setup_plies;
      return snapshot;
    };
    const snapshot = oldShape(await f.accounts.capture());
    snapshot.rating=1800;snapshot.tables.player_profile![0]!.calibrated_rating=1800;
    const oldHash = await snapshotHash(snapshot);
    await expect(f.accounts.apply(snapshot)).resolves.toBeUndefined();
    expect(await snapshotHash(await f.accounts.capture())).toBe(oldHash);
    expect(await f.db.get('SELECT setup_plies FROM puzzles WHERE puzzle_id = ?', ['legacy'])).toEqual({ setup_plies: 1 });
    const moves = new MovesRepo(f.db);
    const savedMove = await moves.getByPly(gameId!, 1);
    expect(savedMove).toMatchObject({ san: 'e4', reflection: null });
    const cloud=new GoogleCloudService({ ...f,buildNumber:'17' });await cloud.sync();
    const saved=f.server.save()!,envelope=JSON.parse(saved.body!);
    envelope.snapshot = oldShape(envelope.snapshot);saved.body=JSON.stringify(envelope);saved.revision++;
    await moves.setReflection(gameId!, savedMove!.id, 'Looked for space.');
    await cloud.enqueueSave('REVIEW_NOTE');
    await cloud.sync();expect(cloud.status().phase).toBe('IDLE');
    const updated = JSON.parse(f.server.save()!.body!).snapshot;
    expect(updated.schemaVersion).toBe(SCHEMA_VERSION);
    expect(updated.tables.game_moves).toContainEqual(expect.objectContaining({ id: savedMove!.id, player_reflection: 'Looked for space.' }));
    expect(await f.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating:1800 });
  } finally { await f.db.close(); }
});

it('keeps the starter puzzles when a returning account automatically applies a newer schema-13 save', async () => {
  const f = await cloudFixture();
  try {
    const accounts = new AccountService({ db: f.db, auth: f.auth, secrets: new MemorySecretStore(),
      time: f.time, createTempDb: (bytes) => openSqlJsDb(bytes), seedLocalCatalog: seedCompactPuzzleBank });
    const cloud = new GoogleCloudService({ ...f, accounts, buildNumber: 'test' });
    await cloud.sync();
    const file = f.server.save()!;
    const envelope = JSON.parse(file.body!);
    envelope.snapshot.schemaVersion = 13;
    envelope.snapshot.tables.player_profile[0].calibrated_rating = 1750;
    envelope.snapshot.rating = 1750;
    file.body = JSON.stringify(envelope);
    file.revision++;
    await seedCompactPuzzleBank(f.db);
    expect((await cloud.sync({ trigger: 'AUTO' })).phase).toBe('IDLE');
    expect(await f.db.get('SELECT calibrated_rating FROM player_profile')).toEqual({ calibrated_rating: 1750 });
    expect(await f.db.get('SELECT COUNT(*) AS count FROM puzzles')).toEqual({ count: 700 });
  } finally { await f.db.close(); }
});

it('preserves a schema-14 study evaluation and hashes real new analysis details', async () => {
  const f = await cloudFixture();
  try {
    const now = f.time.nowIso();
    await f.db.run("INSERT INTO analysis_studies(id,title,root_fen,created_at,updated_at) VALUES('study','My study',?,?,?)", [STANDARD_START_FEN, now, now]);
    await f.db.run("INSERT INTO analysis_nodes(id,study_id,fen,created_at) VALUES('root','study',?,?)", [STANDARD_START_FEN, now]);
    await f.db.run(`INSERT INTO study_evaluations(id,node_id,source,label,cp,depth,pv_uci,created_at)
      VALUES('eval','root','STOCKFISH','Stockfish',30,12,'["e2e4"]',?)`, [now]);
    const legacy = await f.accounts.capture();
    legacy.schemaVersion = 14;
    delete legacy.tables.study_evaluations![0]!.evaluation_details;
    const legacyHash = await snapshotHash(legacy);
    await f.accounts.apply(legacy);
    expect(await f.db.get("SELECT evaluation_details FROM study_evaluations WHERE id='eval'")).toEqual({ evaluation_details: null });
    expect(await snapshotHash(await f.accounts.capture())).toBe(legacyHash);

    const details = JSON.stringify({ engine: 'STOCKFISH_WASM', engineVersion: null, requestedLines: 1, strengthElo: null, chosenUci: null,
      lines: [{ multipv: 1, cp: 30, mate: null, depth: 12, pvUci: ['e2e4'] }] });
    await f.db.run("UPDATE study_evaluations SET evaluation_details=? WHERE id='eval'", [details]);
    const current = await f.accounts.capture();
    expect(await snapshotHash(current)).not.toBe(legacyHash);
    await f.accounts.apply(current);
    expect(await f.db.get("SELECT evaluation_details FROM study_evaluations WHERE id='eval'")).toEqual({ evaluation_details: details });
  } finally { await f.db.close(); }
});
