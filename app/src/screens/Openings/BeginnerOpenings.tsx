import { useRef, useState } from 'react';
import { DrillBoard } from '../../components/board/DrillBoard';
import { Card, EmptyState, ErrorNote, Loading, Screen } from '../../components/common/ui';
import { errorText,useAsync } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import type { OpeningLine } from '../../domain/practice';
import {OpeningDemonstration} from './OpeningDemonstration';
import {useOpeningOwner} from './useOpeningOwner';
import {applyUci,turnOf} from '../../ui/chess';
import type {Color} from '../../shared/types';

export function BeginnerOpenings({ onMore }: { onMore(): void }) {
  const { practice,account } = useServices();
  const courses = useAsync(async () => practice!.openings(), [practice]);
  const [line, setLine] = useState<OpeningLine | null>(null);
  const [phase,setPhase]=useState<'demo'|'recall'>('demo');
  const [run, setRun] = useState(0);
  const [idea, setIdea] = useState('');
  const [side,setSide]=useState<Color>('WHITE'),[prefix,setPrefix]=useState<string[]>([]),[recallFen,setRecallFen]=useState<string|null>(null);
  const [preparing,setPreparing]=useState(false),[recallError,setRecallError]=useState<string|null>(null);
  // This is session-only evidence of correct recall, never a fabricated persisted learning score.
  const [recalled,setRecalled]=useState<Set<string>>(()=>new Set());
  const generation=useRef(0),runOwner=useRef<string|null>(null),preparation=useRef<{ticket:number}|null>(null);
  const last = useRef<{ticket:number;correct: boolean; expectedSan: string; reason: string } | null>(null);
  const reset=(next:OpeningLine|null,color:Color=next?.playerColor??'WHITE')=>{generation.current++;last.current=null;runOwner.current=null;preparation.current=null;setPreparing(false);setRecallError(null);setIdea('');setPrefix([]);setRecallFen(null);setSide(color);setPhase('demo');setRun(n=>n+1);setLine(next);};
  const owner=useOpeningOwner(account,()=>{setRecalled(new Set());reset(null);});
  const ticket=generation.current,isCurrent=()=>generation.current===ticket;
  const startRecall=async()=>{
    if(!line||!isCurrent()||preparation.current?.ticket===ticket)return;
    const operation={ticket};preparation.current=operation;setPreparing(true);setRecallError(null);
    try{
      const ownerId=await owner.enter();if(!isCurrent())return;
      const initial=await practice!.openingReply(line.id,[],side);await owner.check(ownerId);if(!isCurrent())return;
      let fen=line.fen;const lead=initial.replyUci?[initial.replyUci]:[];
      if(initial.replyUci){
        if(turnOf(fen)===side)throw new Error('This reply is not an opponent move.');
        const moved=applyUci(fen,initial.replyUci);if(!moved)throw new Error('The opening reply is not legal here.');fen=moved.fen;
      }
      if(turnOf(fen)!==side||initial.done)throw new Error('This line has no moves to practise for this side.');
      generation.current++;last.current=null;runOwner.current=ownerId;
      setPrefix(lead);setRecallFen(fen);setIdea(initial.replyUci?initial.reason:'');setRun(n=>n+1);setPhase('recall');
    }finally{if(preparation.current===operation){preparation.current=null;setPreparing(false);}}
  };
  const back = line ? <button type="button" className="btn" onClick={() => reset(null)}>All openings</button> : undefined;
  return <Screen title="Openings" actions={back}>
    <ErrorNote error={owner.error}/>{owner.error&&<button type="button" className="btn" onClick={owner.retry}>Check account again</button>}
    <ErrorNote error={recallError}/>
    {line ? phase==='demo'?<><label className="field">Practise as<select value={side} disabled={preparing} onChange={event=>{const color=event.target.value;if(color==='WHITE'||color==='BLACK')reset(line,color);}}><option value="WHITE">White</option><option value="BLACK">Black</option></select></label>
      <OpeningDemonstration key={`${line.id}:${side}`} line={line} orientation={side} load={practice?.openingDemo} canRecall={owner.ready&&recalled.has(`${line.id}:${side}`)} onRecall={startRecall}/></>:<>
      <button type="button" className="btn btn-small" onClick={()=>reset(line,side)}>See the moves again</button>
      {!owner.ready&&(owner.pending?<Loading what="Checking your account"/>:<p className="small">Practice is paused.</p>)}
      {preparing&&<Loading what="Preparing the opening"/>}
      <div hidden={!owner.ready} inert={!owner.ready||preparing}><DrillBoard key={`${line.id}:${side}:${run}`} fen={recallFen??line.fen} playerColor={side}
      header={<><h2>{line.name}</h2><p className="small muted">{side === 'WHITE' ? 'Play White.' : 'Play Black.'} The bot replies.</p>{idea && <p className="small">{idea}</p>}</>}
      onStep={async (moves) => {
        const expectedOwner=runOwner.current;if(!expectedOwner)throw new Error('Reopen this opening.');
        await owner.check(expectedOwner);if(!isCurrent())throw new Error('This opening practice ended.');
        const r=await practice!.openingReply(line.id,[...prefix,...moves],side);
        await owner.check(expectedOwner);if(!isCurrent())throw new Error('This opening practice ended.');
        last.current={...r,ticket};setIdea(r.reason);return{done:r.done,replyUci:r.replyUci};
      }}
      onComplete={async () => {
        const expectedOwner=runOwner.current;if(!expectedOwner)throw new Error('Reopen this opening.');await owner.check(expectedOwner);
        if(!isCurrent()||last.current?.ticket!==ticket)return{correct:null,text:'This practice run ended.'};
        const result=last.current;if(result.correct)setRecalled(current=>new Set([...current,`${line.id}:${side}`]));
        return{correct:result.correct,text:result.correct?'You remembered the line.':`The move was ${result.expectedSan}. ${result.reason}`};
      }}
      onNext={()=>{void startRecall().catch(error=>{if(isCurrent())setRecallError(errorText(error));});}} nextLabel="Practise again" /></div></> : <>
      {courses.loading && <Loading />}<ErrorNote error={courses.error} />
      {courses.error && <button type="button" className="btn" onClick={courses.reload}>Try again</button>}
      {courses.data?.length===0&&<EmptyState title="No opening lessons are ready."><button type="button" className="btn" onClick={courses.reload}>Reload openings</button></EmptyState>}
      {courses.data?.map((course) => <Card title={course.name} key={course.id}><div className="choice-list">
        {course.lines.map((l) => <button type="button" className="btn" key={l.id} onClick={() => reset(l)}>{l.name}</button>)}
      </div></Card>)}
      <details className="options"><summary>Your own opening sets</summary><button type="button" className="btn" onClick={onMore}>Open my sets</button></details>
    </>}
  </Screen>;
}
