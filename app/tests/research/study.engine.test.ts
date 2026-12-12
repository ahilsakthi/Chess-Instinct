import { expect,it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime,seqIds } from '../training/helpers';
import { EngineBridge } from '../../src/engine/engineBridge';
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { StudyService } from '../../src/services/studyService';
import { PracticeService } from '../../src/domain/practice';
import { playUci,positionFromFen } from '../../src/domain/drawRules';

it('creates and solves a custom exercise from genuine local Stockfish analysis',async()=>{
 const db=await freshDb(),time=new FakeTime(),ids=seqIds('real-study'),guard=async()=>{};
 const engine=new EngineBridge({wasm:()=>createNodeEngine(),options:{Hash:16}});
 try{
  const s=new StudyService({db,time,ids,analysis:engine,assertAnalysisAllowed:guard});
  const study=await s.createStudy({title:'Finish safely',fen:'7k/5Q2/6K1/8/8/8/8/8 w - - 0 1'}),root=(await s.tree(study.id)).nodes[0]!;
  const ex=await s.createExercise(study.id,root.id,{rating:800});
  const row=(await db.get<{solution_uci:string;analysis_depth:number}>('SELECT solution_uci,analysis_depth FROM custom_exercises WHERE id=?',[ex.id]))!;
  const solution=JSON.parse(row.solution_uci) as string[];let fen=root.fen;for(const u of solution)fen=playUci(fen,u);
  expect(positionFromFen(fen).isCheckmate()).toBe(true);expect(row.analysis_depth).toBeGreaterThan(0);
  const p=new PracticeService({db,time,ids,assertAnalysisAllowed:guard});const puzzle=(await p.next({customOnly:true}))!;
  expect(puzzle).not.toHaveProperty('solutionUci');expect(await p.submit(puzzle.id,solution)).toMatchObject({correct:true,points:100});
 }finally{await engine.quit();}
},60000);
