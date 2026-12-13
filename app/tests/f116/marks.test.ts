import { expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import { StudyService } from '../../src/services/studyService';
import { validateStudyMarks } from '../../src/domain/studyMarks';
import { BackupService, packBackup, sha256Hex, tableCounts } from '../../src/services/backup';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { cloudFixture } from '../cloud/helpers';
import { compatibleCloudSnapshot, snapshotHash } from '../../src/services/accountService';
import { SCHEMA_VERSION } from '../../src/data/migrate';
import { migrate } from '../../src/data/migrate';
import { insertGame } from '../training/helpers';

const marks = [{ orig: 'e2', dest: 'e4', brush: 'green' }, { orig: 'd4', brush: 'red' }] as const;
let fixtureId=0;
async function setup() {
  const db = await freshDb(), time = new FakeTime(); let locked = false;
  const deps = { db, time, ids: seqIds('marks'), assertAnalysisAllowed: async () => { if (locked) throw new Error('Finish the live game first.'); },
    analysis: { analyse: async () => { throw new Error('No engine work expected'); } } };
  const s = new StudyService(deps), study = await s.createStudy({ title: 'My marked ideas' });
  const root = (await s.tree(study.id)).nodes[0]!;
  const backup = new BackupService({ db, time, ids: seqIds(`backup-${++fixtureId}`), secretStore: new MemorySecretStore(), openBytes: openSqlJsDb });
  return { db, s, study, root, backup, boot: () => new StudyService(deps), lock: () => { locked = true; } };
}

it('validates a bounded plain mark array, deduplicates and canonicalizes same-square arrows', () => {
  expect(validateStudyMarks([...marks, marks[0], { orig:'a1', dest:'a1', brush:'blue' }])).toEqual([...marks, { orig:'a1', brush:'blue' }]);
  for (const bad of [null, {}, [{orig:'e9',brush:'green'}], [{orig:'a1',brush:'url(x)'}], [{orig:'a1',brush:'green',customSvg:'x'}], Array.from({length:129},()=>marks[0])]) {
    expect(() => validateStudyMarks(bad)).toThrow(/mark/i);
  }
});

it('saves and reopens marks on their exact legal node without changing board or game data', async () => {
  const f = await setup(); try {
    const e4 = await f.s.addMove(f.study.id, f.root.id, 'e2e4');
    await f.s.saveMarks(f.study.id, e4.id, [...marks]);
    const tree = await f.boot().tree(f.study.id);
    expect(tree.nodes.find(n=>n.id===e4.id)).toMatchObject({fen:e4.fen,uci:'e2e4',marks:[...marks]});
    expect(tree.nodes.find(n=>n.id===f.root.id)!.marks).toEqual([]);
    expect(await f.db.all('SELECT * FROM game_moves')).toEqual([]);
    await f.s.saveMarks(f.study.id,e4.id,[]);
    expect(await f.db.get('SELECT marks_json FROM analysis_nodes WHERE id=?',[e4.id])).toEqual({marks_json:null});
  } finally { await f.db.close(); }
});

it('refuses foreign node, invalid marks and live-game writes without changing the saved marks', async () => {
  const f=await setup(); try {
    const other=await f.s.createStudy({title:'Other board'});
    await expect(f.s.saveMarks(other.id,f.root.id,[...marks])).rejects.toThrow(/position/i);
    await expect(f.s.saveMarks(f.study.id,f.root.id,[{orig:'a9',brush:'green'}] as never)).rejects.toThrow(/mark/i);
    f.lock();await expect(f.s.saveMarks(f.study.id,f.root.id,[...marks])).rejects.toThrow(/live/i);
    expect(await f.db.get('SELECT marks_json FROM analysis_nodes WHERE id=?',[f.root.id])).toEqual({marks_json:null});
  } finally { await f.db.close(); }
});

it('restores marked nodes from a complete database backup and rejects malformed marks before replacement', async () => {
  const f=await setup(), target=await setup(); try {
    await f.s.saveMarks(f.study.id,f.root.id,[...marks]);
    const exported=await f.backup.exportBackup();
    await target.backup.restoreBackup(exported.bytes,exported.manifest);
    expect((await target.boot().tree(f.study.id)).nodes[0]!.marks).toEqual([...marks]);
    await f.db.run('UPDATE analysis_nodes SET marks_json=? WHERE id=?',[JSON.stringify([{orig:'z9',brush:'green'}]),f.root.id]);
    const bytes=await f.db.exportBytes(), manifest={schemaVersion:SCHEMA_VERSION,createdAt:'2026-12-10T00:00:00Z',tableCounts:await tableCounts(f.db),sha256:await sha256Hex(bytes)};
    await expect(target.backup.restoreBackup(packBackup(manifest,bytes))).rejects.toThrow(/mark/i);
    expect((await target.boot().tree(f.study.id)).nodes[0]!.marks).toEqual([...marks]);
  } finally { await f.db.close();await target.db.close(); }
});

it('preserves exact pre-016 cloud hashes for missing, null and empty marks but hashes real marks', async () => {
  const f=await cloudFixture();try {
    const snapshot=await f.accounts.capture();
    snapshot.tables.analysis_nodes=[{id:'n',study_id:'s',fen:'f'}];
    const old=await snapshotHash(snapshot);
    snapshot.tables.analysis_nodes[0]!.marks_json=null;expect(await snapshotHash(snapshot)).toBe(old);
    snapshot.tables.analysis_nodes[0]!.marks_json='[]';expect(await snapshotHash(snapshot)).toBe(old);
    snapshot.tables.analysis_nodes[0]!.marks_json=JSON.stringify(marks);expect(await snapshotHash(snapshot)).not.toBe(old);
    for (const schemaVersion of [15, 16]) {
      expect(compatibleCloudSnapshot({...snapshot,schemaVersion}).schemaVersion).toBe(17);
    }
  }finally{await f.db.close();}
});

it('rechecks an active local game inside the transaction even if the outer live guard passes', async()=>{
  const f=await setup();try{
    await insertGame(f.db,{id:'active',completedAt:'2026-12-10T00:00:00Z',active:true,result:'*'});
    await expect(f.s.saveMarks(f.study.id,f.root.id,[...marks])).rejects.toThrow(/live/i);
    expect((await f.db.get<{marks_json:null}>('SELECT marks_json FROM analysis_nodes WHERE id=?',[f.root.id]))!.marks_json).toBeNull();
  }finally{await f.db.close();}
});

it('round-trips marks through account capture/apply and accepts a real pre-column backup',async()=>{
  const f=await cloudFixture(), old=await openSqlJsDb();try{
    const s=new StudyService({db:f.db,time:new FakeTime(),ids:seqIds('cloud-study'),assertAnalysisAllowed:async()=>undefined,analysis:{analyse:async()=>{throw new Error('No engine expected');}}});
    const study=await s.createStudy({title:'Cloud marked board'}),root=(await s.tree(study.id)).nodes[0]!;
    await s.saveMarks(study.id,root.id,[...marks]);const captured=await f.accounts.capture();
    await s.saveMarks(study.id,root.id,[]);await f.accounts.apply(captured);
    expect((await s.tree(study.id)).nodes[0]!.marks).toEqual([...marks]);
    const bad=structuredClone(captured);bad.tables.analysis_nodes![0]!.marks_json='[{"orig":"z9","brush":"green"}]';
    await expect(f.accounts.apply(bad)).rejects.toThrow(/mark/i);
    expect((await s.tree(study.id)).nodes[0]!.marks).toEqual([...marks]);
    const legacy=structuredClone(captured);legacy.schemaVersion=15;
    for(const row of legacy.tables.analysis_nodes??[])delete row.marks_json;
    const oldHash=await snapshotHash(legacy);await f.accounts.apply(legacy);
    expect((await s.tree(study.id)).nodes[0]!.marks).toEqual([]);
    expect(await snapshotHash(await f.accounts.capture())).toBe(oldHash);
    await migrate(old,{16:'SELECT 1;'});await old.exec('PRAGMA user_version=15');
    expect((await old.all<{name:string}>('PRAGMA table_info(analysis_nodes)')).map(c=>c.name)).not.toContain('marks_json');
    const oldStudyService=new StudyService({db:old,time:new FakeTime(),ids:seqIds('old-study'),assertAnalysisAllowed:async()=>undefined,analysis:{analyse:async()=>{throw new Error('No engine expected');}}});
    const oldStudy=await oldStudyService.createStudy({title:'Old saved board'});
    const bytes=await old.exportBytes(),manifest={schemaVersion:15,createdAt:'2026-12-10T00:00:00Z',tableCounts:await tableCounts(old),sha256:await sha256Hex(bytes)};
    const target=await setup();try{
      await target.backup.restoreBackup(packBackup(manifest,bytes));
      expect((await target.db.all<{name:string}>('PRAGMA table_info(analysis_nodes)')).map(c=>c.name)).toContain('marks_json');
      expect((await target.boot().tree(oldStudy.id)).nodes[0]!.marks).toEqual([]);
    }finally{await target.db.close();}
  }finally{await f.db.close();await old.close();}
});
