import { useEffect,useRef,useState } from 'react';
import type { OptionalPuzzlePacks,OptionalPuzzlePackOffer } from '../../data/optionalPuzzlePacks';
import { errorText,useAsync } from '../../ui/hooks';
import { Card,ErrorNote,Loading } from '../../components/common/ui';

/** Catalog access is deliberately lazy: no remote read before the player's explicit action. */
export function OptionalPacks({packs,onInstalled}:{packs:OptionalPuzzlePacks;onInstalled():void}){
  const [open,setOpen]=useState(false),[requested,setRequested]=useState(false);
  return <div className="options-body"><button type="button" className="btn" aria-expanded={open} onClick={()=>{setRequested(true);setOpen((value)=>!value);}}>{open?'Close puzzle list':'Get more puzzles'}</button>
    {requested && <PackCatalog packs={packs} visible={open} onInstalled={onInstalled} />}
  </div>;
}

function PackCatalog({packs,visible,onInstalled}:{packs:OptionalPuzzlePacks;visible:boolean;onInstalled():void}){
  const catalog=useAsync(()=>packs.list(),[packs]);
  const [busy,setBusy]=useState<string|null>(null),[error,setError]=useState<string|null>(null),[message,setMessage]=useState<string|null>(null),[progress,setProgress]=useState<{done:number;total:number}|null>(null);
  const alive=useRef(true),inFlight=useRef(false);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const install=async(pack:OptionalPuzzlePackOffer)=>{
    if(inFlight.current || pack.installed)return;
    inFlight.current=true;setBusy(pack.id);setError(null);setMessage(null);setProgress(null);
    try{
      const result=await packs.install(pack.id,pack.revision,(done,total)=>{if(alive.current)setProgress({done,total});});
      if(alive.current){setMessage(result.status==='IMPORTED'?'Pack installed.':'This pack is already installed.');catalog.reload();onInstalled();}
    }catch(e){if(alive.current)setError(errorText(e));}
    finally{inFlight.current=false;if(alive.current){setBusy(null);setProgress(null);}}
  };
  return <section hidden={!visible} aria-label="Optional puzzle packs">
    {catalog.loading && <Loading what="Checking optional puzzle packs" />}<ErrorNote error={catalog.error ?? error} />
    {catalog.error && <button type="button" className="btn" onClick={catalog.reload}>Retry puzzle list</button>}
    {!catalog.loading && !catalog.error && catalog.data?.length===0 && <p>No optional puzzle packs are published yet.</p>}
    {catalog.data?.map((pack)=><Card key={pack.id} title={pack.title}>
      <p className="small muted">{pack.puzzles} puzzles · ratings {pack.rating.min}–{pack.rating.max} · {(pack.bytes/1024/1024).toFixed(1)} MiB compressed</p>
      <p className="small muted">Some puzzles may already be on this phone.</p>
      <button type="button" className="btn" disabled={pack.installed || busy!==null || catalog.loading} aria-label={`${pack.installed?'Installed':'Add'} ${pack.title}`} onClick={()=>void install(pack)}>{pack.installed?'Installed':busy===pack.id?'Adding puzzles…':'Add pack'}</button>
    </Card>)}
    {busy && progress && <div role="status"><p>Preparing {progress.done} of {progress.total} puzzles</p><progress className="pack-progress" aria-label="Puzzle pack progress" value={progress.done} max={Math.max(1,progress.total)} /></div>}
    {message && <p role="status">{message}</p>}
    {!catalog.error && <button type="button" className="btn btn-small" disabled={busy!==null || catalog.loading} onClick={catalog.reload}>Refresh puzzle list</button>}
  </section>;
}
