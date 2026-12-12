import {useEffect,useRef,useState} from 'react';
import type {OpeningDemo,OpeningLine} from '../../domain/practice';
import {BoardSurface} from '../../components/board/BoardSurface';
import {ErrorNote,Loading} from '../../components/common/ui';
import {applyUci} from '../../ui/chess';
import {errorText,useAsync} from '../../ui/hooks';
import type {Color} from '../../shared/types';

function prepare(demo:OpeningDemo,line:OpeningLine):{demo:OpeningDemo;frames:string[]} {
  if(demo.lineId!==line.id||demo.fen!==line.fen||demo.playerColor!==line.playerColor)throw new Error('This opening demonstration does not match the selected line.');
  if(!demo.plies.length)throw new Error('This opening demonstration has no moves yet.');
  const frames=[demo.fen];
  for(const ply of demo.plies){
    const before=frames[frames.length-1]!,move=applyUci(before,ply.uci);
    if(!move||move.san!==ply.san||!ply.reason.trim()||ply.playerColor!==(before.split(' ')[1]==='b'?'BLACK':'WHITE'))throw new Error('This opening demonstration could not be prepared.');
    frames.push(move.fen);
  }
  return{demo,frames};
}

export function OpeningDemonstration({line,load,onRecall,canRecall=false,orientation=line.playerColor}:{line:OpeningLine;load?:(id:string)=>Promise<OpeningDemo>;onRecall():Promise<void>|void;canRecall?:boolean;orientation?:Color}) {
  const lesson=useAsync(async()=>{if(!load)throw new Error('This opening demonstration is unavailable in this build.');return prepare(await load(line.id),line);},[line.id]);
  const [step,setStep]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null);
  const mounted=useRef(true),inFlight=useRef(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  // The parent keys each selected line. Resetting again after loading can erase the first fast Next tap.
  const beginRecall=async()=>{
    if(!load||inFlight.current)return;inFlight.current=true;setBusy(true);setError(null);
    try{prepare(await load(line.id),line);if(mounted.current)await onRecall();}
    catch(e){if(mounted.current)setError(errorText(e));}
    finally{inFlight.current=false;if(mounted.current)setBusy(false);}
  };
  if(lesson.loading&&!lesson.data)return <Loading what="Loading demonstration"/>;
  if(!lesson.data)return <><ErrorNote error={lesson.error}/><button type="button" className="btn" onClick={lesson.reload}>Reload demonstration</button></>;
  const {demo,frames}=lesson.data,ply=step>0?demo.plies[step-1]:null;
  const show=async(next:number)=>{
    if(!load||inFlight.current)return;inFlight.current=true;setBusy(true);setError(null);
    try{prepare(await load(line.id),line);if(mounted.current)setStep(next);}
    catch(e){if(mounted.current)setError(errorText(e));}
    finally{inFlight.current=false;if(mounted.current)setBusy(false);}
  };
  return <>
    <h2>{line.name}</h2>
    <BoardSurface fen={frames[step]??frames[0]!} orientation={orientation} movableColor={null} dests={new Map()} draggable={false} showDests={false}
      allowDraw={false} endFeedback={false} label="Opening demonstration" lastMove={ply?[ply.uci.slice(0,2),ply.uci.slice(2,4)]:undefined}/>
    <p className="small muted">{step===0?'Starting board':`Move ${step} of ${demo.plies.length}`} · Watch first. No score.</p>
    <div role="status" aria-label="Current opening move" aria-live="polite" aria-atomic="true">{ply?<><p><strong>{ply.playerColor==='WHITE'?'White':'Black'}: {ply.san}</strong></p><p>{ply.reason}</p></>:<p>{canRecall?'Try this line again, or replay the moves.':'Watch the moves and ideas, then try from memory.'}</p>}</div>
    <div className="row">
      <button type="button" className="btn" disabled={busy||step===0} onClick={()=>void show(step-1)}>Previous move</button>
      {step<demo.plies.length&&<button type="button" className={`btn${canRecall?'':' btn-primary'}`} disabled={busy} onClick={()=>void show(step+1)}>Show next move</button>}
      {(canRecall||step===demo.plies.length)&&<button type="button" className="btn btn-primary" disabled={busy} onClick={()=>void beginRecall()}>{busy?'Checking…':'Try from memory'}</button>}
      {step>0&&<button type="button" className="btn btn-small" disabled={busy} onClick={()=>void show(0)}>Replay demonstration</button>}
    </div>
    <ErrorNote error={error}/>
  </>;
}
