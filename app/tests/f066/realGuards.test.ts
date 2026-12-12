import {expect,it} from 'vitest';
import {createRealServices} from '../../src/integration/realServices';
import {EngineBridge} from '../../src/engine/engineBridge';
import {openSqlJsDb} from '../../src/data/sqljsDb';
import type {UciEngine} from '../../src/shared/types';
import {freshDb} from '../shared/testDb';
import {FakeTime,seqIds} from '../training/helpers';
import {MemorySecretStore,firstLegal} from '../data/helpers';
import {GoogleServer} from '../cloud/helpers';

it('wires real read guards for sign-in and active games without producing progress or cloud saves',async()=>{
  const db=await freshDb(),time=new FakeTime(),server=new GoogleServer();
  const engine:UciEngine={impl:'STOCKFISH_WASM',async init(){},async setOption(){},async newGame(){},async stop(){},async quit(){},
    async analyse(fen,limits){return{fen,depth:limits.depth??4,engine:'STOCKFISH_WASM',lines:[{cp:0,mate:null,depth:4,multipv:1,moves:[firstLegal(fen)]}]};}};
  const handle=await createRealServices({db,time,ids:seqIds('f065'),engine:new EngineBridge({wasm:async()=>engine}),secrets:new MemorySecretStore(),
    http:{async request(){throw new Error('No Lichess network in this test');}},connectivity:{async isOnline(){return true;}},openBytes:openSqlJsDb,createTempDb:openSqlJsDb,
    googleAuth:{async signIn(){return{subject:'opening-test',name:'Player'};},async restore(){return null;},async signOut(){},request:request=>server.request(request)},
    beginnerFeatures:true,analyseOnStart:false,maintenanceOnStart:false,seedDefaultSets:false,seedContent:async()=>undefined,timers:{setInterval:()=>0,clearInterval:()=>undefined}});
  try{
    const api=handle.services.practice!;await expect(api.openingDemo!('italian-1')).rejects.toThrow(/sign in/i);
    await handle.services.account!.signIn();await handle.idle();const before=await db.exportBytes(),requests=server.calls.length;
    expect((await api.openingDemo!('italian-1')).plies.length).toBeGreaterThan(0);expect(await db.exportBytes()).toEqual(before);expect(server.calls).toHaveLength(requests);
    const game=await handle.services.gameService.createGame({mode:'SPARRING',engineProfile:'LADDER_SPARRING_HUMANLIKE',playerColor:'WHITE',timeControl:{initialSec:600,incrementSec:0}});
    await expect(api.openingDemo!('italian-1')).rejects.toThrow(/locked while a game/i);
    await expect(api.openingReply('italian-1',['d2d4'])).rejects.toThrow(/locked while a game/i);
    await handle.core.games.abortBeforeFirstMove(game.id);
  }finally{await handle.idle();handle.dispose();await db.close();}
});
