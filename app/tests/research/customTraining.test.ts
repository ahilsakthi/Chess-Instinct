import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertGame, seqIds } from '../training/helpers';
import { StudyService } from '../../src/services/studyService';
import { PracticeService, type PracticeDefinition } from '../../src/domain/practice';
import { applyUci, uciToSan } from '../../src/domain/featureExtractor';
const START='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
async function setup(){
 const db=await freshDb();await db.exec(readFileSync(new URL('../../src/data/migrations/009_analysis_research.sql',import.meta.url),'utf8'));
 const time=new FakeTime(),ids=seqIds('custom');let locked=false;
 const guard=async()=>{if(locked)throw new Error('Finish the live game first.');};
 const deps={db,time,ids,assertAnalysisAllowed:guard,analysis:{analyse:async(fen:string)=>({fen,depth:16,engine:'STOCKFISH_WASM' as const,lines:[{moves:['e2e4','e7e5','g1f3'],cp:25,mate:null,depth:16,multipv:1}]})}};
 return{db,time,ids,s:new StudyService(deps),boot:()=>new StudyService(deps),guard,lock:()=>{locked=true;}};
}
it('turns a selected analysis position into a real persisted exercise and guards its cached answer',async()=>{
 const {s,db,time,ids,guard,lock}=await setup(),study=await s.createStudy({title:'My opening idea',fen:START}),root=(await s.tree(study.id)).nodes[0]!;
 const ex=await s.createExercise(study.id,root.id,{title:'Find an active start',rating:800});
 const sample:PracticeDefinition={id:'sample',theme:'mateIn1',fen:'7k/5Q2/6K1/8/8/8/8/8 w - - 0 1',rating:800,solutionUci:['f7f8'],hints:['Queen','f8','Qf8#'],source:'test',verification:{}};
 const p=new PracticeService({db,time,ids,puzzles:[sample],assertAnalysisAllowed:guard});
 expect((await p.customs()).map((x)=>x.id)).toContain(`custom:${ex.id}`);
 const chosen=(await p.next({customOnly:true}))!;expect(chosen.fen).toBe(START);expect(chosen).not.toHaveProperty('solutionUci');
 lock();await expect(p.hint(chosen.id)).rejects.toThrow(/live/);
});
it('guesses actual recorded moves, preserves first-try scoring and resumes the saved session',async()=>{
 const {s,db,boot}=await setup();await insertGame(db,{id:'recorded',completedAt:'2026-12-10T12:00:00Z',result:'1-0',active:true});
 let fen=START;let ply=0;
 for(const uci of ['e2e4','e7e5','g1f3','b8c6']){
  const after=applyUci(fen,uci);ply++;
  await db.run('INSERT INTO game_moves(id,game_id,ply,side,fen_before,fen_after,uci,san) VALUES(?,?,?,?,?,?,?,?)',[`m${ply}`,'recorded',ply,ply%2?'WHITE':'BLACK',fen,after,uci,uciToSan(fen,uci)]);fen=after;
  await db.run("UPDATE games SET current_fen=? WHERE id='recorded'",[fen]);
 }
 await db.run("UPDATE games SET status='COMPLETED' WHERE id='recorded'");
 const run=await s.startGuess('recorded','WHITE');
 expect(await s.guess(run.id,'d2d4')).toMatchObject({correct:false,expectedSan:'e4'});
 expect((await s.guess(run.id,'e2e4')).state).toMatchObject({attempted:1,correct:0,done:false});
 expect((await s.guess(run.id,'g1f3')).state).toMatchObject({attempted:2,correct:1,done:true});
 expect(await boot().guessState(run.id)).toMatchObject({attempted:2,correct:1,done:true});
});
