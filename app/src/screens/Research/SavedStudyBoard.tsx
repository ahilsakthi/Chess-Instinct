import { useEffect, useRef, useState } from 'react';
import type { Color, BoardArrow } from '../../shared/types';
import type { StudyNode } from '../../services/studyService';
import { STUDY_BRUSHES, validateStudyMarks, type StudyBrush, type StudyMark } from '../../domain/studyMarks';
import { BoardSurface } from '../../components/board/BoardSurface';
import { BOARD_MARK_LABELS } from '../../components/board/boardAdapter';
import { IronChessboard } from '../../components/board/IronChessboard';
import { ErrorNote } from '../../components/common/ui';
import { turnOf } from '../../ui/chess';
import { errorText } from '../../ui/hooks';

interface Props {
  node: StudyNode; orientation:Color; onMove(uci:string):void;
  interactive?:boolean; resyncKey?:number; arrows?:BoardArrow[];
  saveMarks(marks:StudyMark[]):Promise<void>;
}
export function SavedStudyBoard(p:Props) {
  // Remount only on node selection; board flip must preserve a draft and pending arrow coordinates.
  return <NodeMarks key={p.node.id} {...p}/>;
}
function NodeMarks(p:Props) {
  const [marking,setMarking]=useState(false),[tool,setTool]=useState<'square'|'arrow'>('square');
  const [brush,setBrush]=useState<StudyBrush>('green'),[origin,setOrigin]=useState<string|null>(null);
  const [draft,setDraft]=useState<StudyMark[]>(p.node.marks??[]),[saved,setSaved]=useState(JSON.stringify(p.node.marks??[]));
  const [from,setFrom]=useState('a1'),[to,setTo]=useState('a2');
  const [busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null),[message,setMessage]=useState<string|null>(null);
  const saving=useRef(false),mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const dirty=JSON.stringify(draft)!==saved;
  const incomingMarks=JSON.stringify(p.node.marks??[]);
  useEffect(()=>{
    // Refresh clean saved state, but never replace an in-progress local draft with a background reload.
    if(!dirty&&!saving.current){setDraft(p.node.marks??[]);setSaved(incomingMarks);}
  },[incomingMarks]);
  const add=(orig:string,dest?:string)=>{
    if(busy)return;
    try{
      const mark=validateStudyMarks([{orig,...(dest?{dest}:{}),brush}])[0]!;
      const key=JSON.stringify(mark),exists=draft.some(m=>JSON.stringify(m)===key);
      setDraft(validateStudyMarks(exists?draft.filter(m=>JSON.stringify(m)!==key):[...draft,mark]));
      setOrigin(null);setMessage(null);setError(null);
    }catch(e){setError(errorText(e));}
  };
  const select=(square:string)=>{
    if(!marking || busy)return;
    if(tool==='square')add(square);else if(origin)add(origin,square);else setOrigin(square);
  };
  const save=async()=>{
    if(saving.current)return;saving.current=true;setBusy(true);setError(null);setMessage(null);
    const next=[...draft];
    try{await p.saveMarks(next);if(mounted.current){setSaved(JSON.stringify(next));setMessage('Marks saved.');}}
    catch(e){if(mounted.current)setError(errorText(e));}
    finally{saving.current=false;if(mounted.current)setBusy(false);}
  };
  const shapes=origin?[...draft,{orig:origin,brush}]:draft;
  return <>
    {marking?<BoardSurface fen={p.node.fen} orientation={p.orientation} movableColor={null} dests={new Map()} draggable={false} showDests={false}
      marking marks={shapes} arrows={p.arrows} allowDraw={false} onSelect={select} label="Saved board: marking mode"/>
      :<IronChessboard mode="STUDY" fen={p.node.fen} orientation={p.orientation} playerColor={turnOf(p.node.fen)} interactive={p.interactive!==false&&!dirty} resyncKey={p.resyncKey}
        marks={draft} arrows={p.arrows} allowDraw={false} onMove={p.onMove}/>}
    <div className="row">
      <button type="button" className="btn btn-small" aria-pressed={marking} disabled={busy} onClick={()=>{setMarking(!marking);setOrigin(null);}}>{marking?'Done marking':'Mark board'}</button>
      {dirty&&<button type="button" className="btn btn-primary" disabled={busy} onClick={()=>void save()}>{busy?'Saving marks…':error?'Retry saving marks':'Save marks'}</button>}
    </div>
    {marking&&<div className="options-body">
      <p className="small">{tool==='square'?'Tap a square to mark or clear it.':'Tap the start and end squares.'} Moves are paused while marking.</p>
      <div className="row">
        <label className="field">Mark type<select value={tool} disabled={busy} onChange={e=>{setTool(e.target.value as 'square'|'arrow');setOrigin(null);}}><option value="square">Square</option><option value="arrow">Arrow</option></select></label>
        <label className="field">Mark color<select value={brush} disabled={busy} onChange={e=>setBrush(e.target.value as StudyBrush)}>{STUDY_BRUSHES.map(color=><option key={color} value={color}>{BOARD_MARK_LABELS[color]}</option>)}</select></label>
      </div>
      {origin&&<p role="status" className="small">Arrow starts on {origin}. <button type="button" className="btn btn-small" onClick={()=>setOrigin(null)}>Cancel arrow</button></p>}
      <details className="options"><summary>Use square names</summary><form onSubmit={e=>{e.preventDefault();add(from,tool==='arrow'?to:undefined);}}>
        <label className="field">From square<select value={from} onChange={e=>setFrom(e.target.value)}>{squares.map(square=><option key={square}>{square}</option>)}</select></label>
        {tool==='arrow'&&<label className="field">To square<select value={to} onChange={e=>setTo(e.target.value)}>{squares.map(square=><option key={square}>{square}</option>)}</select></label>}
        <button type="submit" className="btn" disabled={busy}>Add mark</button>
      </form></details>
      <button type="button" className="btn btn-small" disabled={busy||draft.length===0} onClick={()=>{setDraft([]);setOrigin(null);setMessage(null);setError(null);}}>Clear marks</button>
    </div>}
    <ErrorNote error={error}/>{message&&<p className="small" role="status">{message}</p>}
    {dirty&&!busy&&<p className="small muted" role="status">Unsaved marks.</p>}
  </>;
}
const squares=Array.from({length:64},(_,i)=>`${'abcdefgh'[i%8]}${Math.floor(i/8)+1}`);
