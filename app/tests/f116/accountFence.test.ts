import {expect,it} from 'vitest';
import {createRealServices} from '../../src/integration/realServices';
import {EngineBridge} from '../../src/engine/engineBridge';
import {openSqlJsDb} from '../../src/data/sqljsDb';
import type {Db} from '../../src/shared/platform';
import type {UciEngine} from '../../src/shared/types';
import {freshDb} from '../shared/testDb';
import {FakeTime,seqIds} from '../training/helpers';
import {MemorySecretStore,firstLegal} from '../data/helpers';
import {GoogleServer} from '../cloud/helpers';

it.each(['marks','study'])('atomically saves marks and fences a queued %s write before sign-out',async(kind)=>{
  const raw=await freshDb(),time=new FakeTime(),server=new GoogleServer();
  let gateNext=false,entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),resume=new Promise<void>(resolve=>{release=resolve;});
  const db:Db={...raw,transaction:async fn=>{if(gateNext){gateNext=false;entered();await resume;}return raw.transaction(fn);}};
  const engine:UciEngine={impl:'STOCKFISH_WASM',async init(){},async setOption(){},async newGame(){},async stop(){},async quit(){},
    async analyse(fen,limits){return{fen,depth:limits.depth??4,engine:'STOCKFISH_WASM',lines:[{cp:0,mate:null,depth:4,multipv:1,moves:[firstLegal(fen)]}]};}};
  let offlineGoogle=false;
  const handle=await createRealServices({db,time,ids:seqIds('f116-account'),engine:new EngineBridge({wasm:async()=>engine}),secrets:new MemorySecretStore(),
    http:{async request(){throw new Error('No Lichess network in this test');}},connectivity:{async isOnline(){return true;}},openBytes:openSqlJsDb,createTempDb:openSqlJsDb,
    googleAuth:{async signIn(){return{subject:'study-test',name:'Player'};},async restore(){return null;},async signOut(){},request:request=>{if(offlineGoogle)throw new Error('Local test connection failure');return server.request(request);}},
    beginnerFeatures:true,analyseOnStart:false,maintenanceOnStart:false,seedDefaultSets:false,seedContent:async()=>undefined,timers:{setInterval:()=>0,clearInterval:()=>undefined}});
  try{
    await handle.services.account!.signIn();await handle.idle();offlineGoogle=true;
    const api=handle.services.study!,study=await api.createStudy({title:'My saved board'}),root=(await api.tree(study.id)).nodes[0]!;await handle.idle();
    const before=await raw.get<{revision:number}>("SELECT revision FROM cloud_outbox WHERE operation_key='save'");
    const saved=[{orig:'c4',brush:'blue' as const}];await api.saveMarks!(study.id,root.id,saved);await handle.idle();
    expect((await api.tree(study.id)).nodes[0]!.marks).toEqual(saved);
    expect((await raw.get<{revision:number}>("SELECT revision FROM cloud_outbox WHERE operation_key='save'"))!.revision).toBe((before?.revision??0)+1);
    gateNext=true;
    const saving=(kind==='marks'?api.saveMarks!(study.id,root.id,[{orig:'e4',brush:'green'}]):
      api.createStudy({title:'Another board'})).then(()=>null,(error:unknown)=>error);
    await started;await handle.services.account!.signOut();const outbox=await raw.all('SELECT * FROM cloud_outbox');release();expect(await saving).toBeInstanceOf(Error);
    expect(await raw.get('SELECT marks_json FROM analysis_nodes WHERE id=?',[root.id])).toEqual({marks_json:JSON.stringify(saved)});
    expect(await raw.all('SELECT id FROM analysis_studies')).toEqual([{id:study.id}]);
    expect(await raw.all('SELECT * FROM cloud_outbox')).toEqual(outbox);
    expect((await handle.services.account!.status()).player).toBeNull();
  }finally{release();await handle.idle();handle.dispose();await raw.close();}
});
