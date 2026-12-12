// Reproducible CC0 source selection and measured Stockfish proof. No synthetic rating or duplicated FEN quotas.
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseCsvLine} from './lib/csv.ts';
import {normalizeFen,playLine,positionFromFen,lineCp,winProb} from './lib/chess.ts';
import {loadContent,type ContentItemDoc} from './lib/content.ts';
import {engineFingerprint,loadNodeEngine} from './lib/engine.ts';

export interface PatternCandidate{id:string;theme:string;fen:string;rating:number;moves:string[];tags:string[];sourceGame:string}
/** depth is the requested fixed search depth; the release verifier separately records actual reached depths. */
export interface PatternVerification{engine:string;depth:number;verifiedPlayerPlies:number;sourceHash:string;hero?:{ply:number;bestCp:number;playedCp:number;lossPoints:number}[]}
const SOURCE='https://database.lichess.org/lichess_db_puzzle.csv.zst';
const CACHE='tmp/pdfs/middlegame-pattern-candidates.json',PROOF='tmp/pdfs/middlegame-patterns-verified.json';
const OUTPUT='content/middlegame/verified_patterns.json',DEPTH=14,TARGET=225,ADVANCED=100,BLIND=40;
const hash=(value:unknown):string=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const arg=(flag:string):string|undefined=>{const i=process.argv.indexOf(flag);return i<0?undefined:process.argv[i+1];};

export function eligibleCandidates(candidates:readonly PatternCandidate[],excludedFens:ReadonlySet<string>,excludedIds:ReadonlySet<string>):PatternCandidate[]{
 const keys=new Set(excludedFens),ids=new Set(excludedIds),out:PatternCandidate[]=[];
 for(const p of candidates){
  if(ids.has(p.id)||p.rating<800||p.rating>2800||!p.tags.includes('middlegame')||p.moves.length<3||p.moves.length>9||p.moves.length%2===0)continue;
  const line=playLine(p.fen,p.moves);if(!line.ok)continue;
  const key=normalizeFen(p.fen);if(keys.has(key))continue;
  keys.add(key);ids.add(p.id);out.push(p);
 }
 return out;
}
export function toContentItem(p:PatternCandidate,proof:PatternVerification,blind:boolean):ContentItemDoc{
 const played=playLine(p.fen,p.moves);if(!played.ok)throw new Error(`Illegal candidate ${p.id}`);
 if(blind&&p.moves.length!==5)throw new Error('Short visualisation requires an actual five-ply source line.');
 const san=played.steps.map((s)=>s.san),prelude=blind?san.slice(0,4):[],line=blind?san.slice(4):san;
 const theme=p.tags.includes('mate')?'Mating attack':p.theme==='calculation'?'Forcing combination':p.theme.replace(/([A-Z])/g,' $1');
 return{id:`vp-${hash(normalizeFen(p.fen)).slice(0,16)}`,kind:'MIDDLEGAME_EXERCISE',title:`${blind?'Visualise':'Calculate'}: ${theme} (${p.id.slice(8)})`,
  pillar:blind?'BLIND_VISUALISATION':p.tags.includes('sacrifice')?'DYNAMIC_IMBALANCE':'ADVANTAGE_CONVERSION',difficulty_rating:p.rating,calc_depth_plies:p.moves.length,
  source:`Lichess CC0 puzzle ${p.id.slice(8)}; ${p.sourceGame}`,license:'CC0-1.0',needs_source_check:true,
  source_checked_by:`Published CC0 database puzzle ${p.id.slice(8)}; normalized source record hash ${proof.sourceHash}`,
  provenance_notes:`Source rating ${p.rating}, not an assigned estimate. Tags: ${p.tags.join(', ')}. Original teaching text; no player identity or master attribution inferred.`,
  prompt:blind?'Keep the pieces still. Visualise the four announced moves, then find the continuation from the resulting board.':'Calculate checks, captures and threats. Find the sound continuation and compare the opponent’s replies.',
  explanation:`The verified continuation is ${san.join(' ')}. Lichess labels this position ${p.tags.filter((t)=>!['middlegame','short','long','veryLong','crushing','advantage'].includes(t)).join(', ')||'calculation'}. Follow the forcing replies before deciding what the final position achieves.`,
  source_puzzle:{id:p.id,theme:p.theme,source_url:SOURCE,source_game:p.sourceGame,rating:p.rating,tags:p.tags,solution_uci:p.moves},verification:proof,
  positions:[{id:'p1',fen:p.fen,side_to_move:p.fen.split(' ')[1]==='b'?'BLACK':'WHITE',...(blind?{prelude}:{}),best_move:line[0]!,line,check_line_moves:'hero'}]};
}
function exclusions():{fens:Set<string>;ids:Set<string>;existing:number}{
 const fens=new Set<string>(),ids=new Set<string>();
 const bank=JSON.parse(readFileSync('content/learn/practice.json','utf8')) as {puzzles:{id:string;fen:string}[]};
 for(const p of bank.puzzles){ids.add(p.id);fens.add(normalizeFen(p.fen));}
 const items=loadContent('content').items.filter((x)=>x.file!=='middlegame/verified_patterns.json');
 for(const {doc} of items)for(const p of doc.positions){fens.add(normalizeFen(p.fen));if(p.prelude){const line=playLine(p.fen,p.prelude);if(line.ok)fens.add(normalizeFen(line.finalFen));}}
 return{fens,ids,existing:items.filter((x)=>x.doc.kind==='MIDDLEGAME_EXERCISE').length};
}
async function collect(excluded:ReturnType<typeof exclusions>):Promise<PatternCandidate[]>{
 const prior=JSON.parse(readFileSync('tmp/pdfs/beginner-candidates.json','utf8')) as PatternCandidate[];
 if(existsSync(CACHE))return eligibleCandidates([...prior,...JSON.parse(readFileSync(CACHE,'utf8')) as PatternCandidate[]],excluded.fens,excluded.ids);
 const python=arg('--python')??process.env.BEGINNER_PYTHON,dll=arg('--zstd')??process.env.BEGINNER_ZSTD_DLL;
 if(!python||!dll)throw new Error('Supply the approved bundled --python and --zstd paths to stream more advanced source puzzles.');
 const child=spawn(python,['-u','tools/stream_puzzle_csv.py',dll],{stdio:['ignore','pipe','inherit']});
 const lines=createInterface({input:child.stdout!,crlfDelay:Infinity}),keys=new Set(excluded.fens),ids=new Set(excluded.ids),rows:PatternCandidate[]=[];
 let scanned=0;
 try{
  for await(const line of lines){
   if(line.startsWith('PuzzleId,'))continue;
   scanned++;if(scanned>300_000)break;
   const r=parseCsvLine(line),rating=Number(r[3]),tags=(r[7]??'').split(' '),moves=(r[2]??'').split(' '),id=`lichess-${r[0]}`;
   if(rating<2000||rating>2800||Number(r[4])>100||Number(r[5])<80||Number(r[6])<100||!tags.includes('middlegame')||moves.length<4||moves.length>10||ids.has(id))continue;
   const setup=playLine(r[1]!,moves.slice(0,1));if(!setup.ok)continue;
   const fen=setup.finalFen,key=normalizeFen(fen),solved=playLine(fen,moves.slice(1));if(keys.has(key)||!solved.ok)continue;
   const theme=tags.find((t)=>['fork','pin','skewer','discoveredAttack','deflection','attraction','interference','clearance','promotion','sacrifice','mate'].includes(t))??'calculation';
   ids.add(id);keys.add(key);rows.push({id,theme,fen,rating,moves:solved.steps.map((s)=>s.uci),tags,sourceGame:r[8]??''});
   if(rows.length%25===0)process.stdout.write(`Advanced candidates ${rows.length}; rows scanned ${scanned}\n`);
   if(rows.length>=220)break;
  }
 }finally{lines.close();child.stdout?.destroy();child.kill();}
 if(rows.length<120)throw new Error(`Only ${rows.length} advanced candidates after ${scanned} rows; no content was published.`);
 writeFileSync(CACHE,JSON.stringify(rows));
 process.stdout.write(`Cached ${rows.length} advanced rows from ${scanned} scanned source records.\n`);
 return eligibleCandidates([...prior,...rows],excluded.fens,excluded.ids);
}
async function main():Promise<void>{
 const excluded=exclusions(),pool=await collect(excluded);
 process.stdout.write(JSON.stringify({candidates:pool.length,advanced:pool.filter((p)=>p.rating>=2000).length,fivePly:pool.filter((p)=>p.moves.length===5).length,existing:excluded.existing})+'\n');
 if(process.argv.includes('--collect'))return;
 const engine=await loadNodeEngine(),fingerprint=engineFingerprint();
 const cached=existsSync(PROOF)?JSON.parse(readFileSync(PROOF,'utf8')) as Record<string,PatternVerification>:{};
 const items:ContentItemDoc[]=[],selected=new Set<string>(),attempted=new Set<string>(),keys=new Set(excluded.fens);let blindCount=0;
 const verify=async(p:PatternCandidate):Promise<PatternVerification|null>=>{
  const sourceHash=hash(p),old=cached[p.id];if(old?.engine===fingerprint&&old.sourceHash===sourceHash&&old.depth===DEPTH)return old;
  const hero:NonNullable<PatternVerification['hero']>=[];let fen=p.fen;
  for(let i=0;i<p.moves.length;i++){
   const step=playLine(fen,[p.moves[i]!]);if(!step.ok)return null;
   if(i%2===0){
    const top=(await engine.analyse(fen,{depth:DEPTH,multiPv:2})).lines[0];if(!top?.moves[0])return null;
    const best=playLine(fen,[top.moves[0]]);let playedCp=lineCp(top),lossPoints=0;
    if(best.steps[0]?.uci!==step.steps[0]?.uci&&!positionFromFen(step.finalFen).isCheckmate()){
     const after=(await engine.analyse(step.finalFen,{depth:DEPTH,multiPv:1})).lines[0];if(!after||top.mate!==null&&top.mate>0)return null;
     playedCp=-lineCp(after);lossPoints=Math.max(0,winProb(lineCp(top))-winProb(playedCp));if(lossPoints>=3)return null;
    }
    hero.push({ply:i+1,bestCp:lineCp(top),playedCp,lossPoints});
   }
   fen=step.finalFen;
  }
  const proof:PatternVerification={engine:fingerprint,depth:DEPTH,verifiedPlayerPlies:hero.length,sourceHash,hero};cached[p.id]=proof;writeFileSync(PROOF,JSON.stringify(cached));return proof;
 };
 const take=async(predicate:(p:PatternCandidate)=>boolean,goal:()=>boolean):Promise<void>=>{
  for(const p of pool){
   if(goal())break;if(!predicate(p)||selected.has(p.id)||attempted.has(p.id))continue;
   const blind=p.moves.length===5&&blindCount<BLIND,solve=blind?playLine(p.fen,p.moves.slice(0,4)).finalFen:p.fen;
   const candidateKeys=new Set([normalizeFen(p.fen),normalizeFen(solve)]);if([...candidateKeys].some((k)=>keys.has(k)))continue;
   attempted.add(p.id);const proof=await verify(p);if(!proof)continue;
   // Conversion labels need a measured edge. Neutral defensive calculations remain eligible for a genuine blind
   // drill or source-tagged sacrifice, but are not relabeled as advantage-conversion just to fill a quota.
   if(!blind&&!p.tags.includes('sacrifice')&&(proof.hero?.[0]?.bestCp??-Infinity)<50)continue;
   selected.add(p.id);for(const key of candidateKeys)keys.add(key);items.push(toContentItem(p,proof,blind));if(blind)blindCount++;
   if(items.length%10===0)process.stdout.write(`Verified ${items.length}/${TARGET}; advanced ${items.filter((x)=>Number(x.difficulty_rating)>=2000).length}; blind ${blindCount}\n`);
  }
 };
 try{
  await take((p)=>p.rating>=2000,()=>items.filter((x)=>Number(x.difficulty_rating)>=2000).length>=ADVANCED);
  await take((p)=>p.moves.length===5,()=>blindCount>=BLIND);
  await take(()=>true,()=>items.length>=TARGET);
 }finally{await engine.quit();}
 const advanced=items.filter((x)=>Number(x.difficulty_rating)>=2000).length;
 if(items.length<TARGET||advanced<ADVANCED||blindCount<BLIND||excluded.existing+items.length<300)throw new Error(`Quotas not met; no publication: ${JSON.stringify({new:items.length,advanced,blindCount,existing:excluded.existing})}`);
 const payload={schema:'gmf-content/1',source:SOURCE,license:'CC0-1.0',verification:{engine:fingerprint,depth:DEPTH,contentSha256:hash(items)},items};
 writeFileSync(OUTPUT,JSON.stringify(payload,null,2)+'\n');
 process.stdout.write(`Published ${items.length} distinct exercises; ${advanced} advanced; ${blindCount} short blind; total ${items.length+excluded.existing}; sha256 ${hash(items)}\n`);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch((error:unknown)=>{process.stderr.write(`${error instanceof Error?error.message:String(error)}\n`);process.exitCode=1;});
