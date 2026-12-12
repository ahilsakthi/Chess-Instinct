import {useEffect,useRef,useState} from 'react';
import {errorText} from '../../ui/hooks';

/** Offered only by verified feedback. Saving is optional and never repeats the reviewed answer. */
export function SaveShockLine({shockDrillId,onSave}:{shockDrillId:string;onSave(id:string):Promise<void>}){
  const [busy,setBusy]=useState(false),[saved,setSaved]=useState(false),[error,setError]=useState<string|null>(null);
  const pending=useRef(false),alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  if(saved)return <span className="small block" role="status">Line saved to your openings.</span>;
  return <span className="small block"><button type="button" className="btn btn-small" disabled={busy} onClick={()=>{
    if(pending.current)return;pending.current=true;setBusy(true);setError(null);
    void(async()=>{try{await onSave(shockDrillId);if(alive.current)setSaved(true);}catch(e){if(alive.current)setError(errorText(e));}finally{pending.current=false;if(alive.current)setBusy(false);}})();
  }}>{busy?'Saving line…':error?'Retry saving line':'Save this line'}</button>{error && <span className="error block" role="alert">{error}</span>}</span>;
}
