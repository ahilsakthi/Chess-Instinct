import {expect,it} from 'vitest';
import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {normalizeFen,playLine} from '../../../tools/lib/chess';
import {checkSchema} from '../../../tools/verify_content';
import type {ContentItemDoc} from '../../../tools/lib/content';
import type {PatternVerification} from '../../../tools/build_middlegame_patterns';

interface PatternDoc extends ContentItemDoc{
 pillar:string;difficulty_rating:number;calc_depth_plies:number;
 source_puzzle:{id:string;theme:string;rating:number;tags:string[];solution_uci:string[];source_game:string};verification:PatternVerification;
}
const sha=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
it('ships300 distinct real middlegame exercises with100 genuine advanced ratings and40 measured short blind drills',()=>{
 const payload=JSON.parse(readFileSync('content/middlegame/verified_patterns.json','utf8')) as {verification:{contentSha256:string};items:PatternDoc[]};
 const bank=JSON.parse(readFileSync('content/learn/practice.json','utf8')) as {puzzles:{id:string;fen:string}[]};
 const bankIds=new Set(bank.puzzles.map((p)=>p.id)),bankFens=new Set(bank.puzzles.map((p)=>normalizeFen(p.fen))),keys=new Set<string>(),ids=new Set<string>();
 const original=readdirSync('content/middlegame').filter((f)=>f.endsWith('.json')&&f!=='verified_patterns.json'&&!f.startsWith('_')).flatMap((f)=>(JSON.parse(readFileSync(`content/middlegame/${f}`,'utf8')) as {items?:ContentItemDoc[]}).items??[]).filter((d)=>d.kind==='MIDDLEGAME_EXERCISE');
 const oldKeys=new Set(original.map((d)=>normalizeFen(d.positions[0]!.fen)));
 expect(payload.items.length).toBeGreaterThanOrEqual(225);expect(payload.verification.contentSha256).toBe(sha(payload.items));
 for(const item of payload.items){
  expect(checkSchema(item),item.id).toEqual([]);const p=item.positions[0]!,key=normalizeFen(p.fen),source=item.source_puzzle,proof=item.verification;
  expect(keys.has(key)||oldKeys.has(key)||bankFens.has(key),item.id).toBe(false);keys.add(key);
  expect(ids.has(source.id)||bankIds.has(source.id),item.id).toBe(false);ids.add(source.id);
  expect(source.tags).toContain('middlegame');expect(item.difficulty_rating).toBe(source.rating);expect(source.source_game).toMatch(/^https:\/\/lichess\.org\//);
  const line=playLine(p.fen,[...(p.prelude??[]),...p.line!]),originalLine=playLine(p.fen,source.solution_uci);
  expect(line.ok,item.id).toBe(true);expect(line.finalFen,item.id).toBe(originalLine.finalFen);expect(item.calc_depth_plies).toBe(source.solution_uci.length);
  expect(proof.verifiedPlayerPlies).toBe(Math.ceil(source.solution_uci.length/2));expect(proof.hero).toHaveLength(proof.verifiedPlayerPlies);
  expect(proof.hero!.every((h)=>h.lossPoints>=0&&h.lossPoints<3)).toBe(true);expect(proof.depth).toBe(14);expect(proof.engine).toContain('stockfish.js@');
  if(item.pillar==='ADVANTAGE_CONVERSION')expect(proof.hero![0]!.bestCp,item.id).toBeGreaterThanOrEqual(50);
  expect(proof.sourceHash).toBe(sha({id:source.id,theme:source.theme,fen:p.fen,rating:source.rating,moves:source.solution_uci,tags:source.tags,sourceGame:source.source_game}));
  if(item.pillar==='BLIND_VISUALISATION'){expect(p.prelude).toHaveLength(4);expect(p.line).toHaveLength(1);expect(item.calc_depth_plies).toBe(5);}
 }
 expect(new Set([...oldKeys,...keys]).size).toBeGreaterThanOrEqual(300);
 expect(payload.items.filter((p)=>p.difficulty_rating>=2000).length).toBeGreaterThanOrEqual(100);
 expect(payload.items.filter((p)=>p.pillar==='BLIND_VISUALISATION').length).toBeGreaterThanOrEqual(40);
});
