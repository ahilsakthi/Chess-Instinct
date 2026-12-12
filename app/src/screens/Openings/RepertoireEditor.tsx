import { useEffect,useMemo,useRef,useState } from 'react';
import type { ArsenalSummary } from '../../ui/services';
import { useServices } from '../../ui/ServicesContext';
import { errorText,useAsync } from '../../ui/hooks';
import { START_FEN,turnOf } from '../../ui/chess';
import { IronChessboard } from '../../components/board/IronChessboard';
import { Card,ErrorNote,Loading } from '../../components/common/ui';

export function RepertoireEditor({ arsenal,onBack,onChanged }: { arsenal: ArsenalSummary; onBack(): void; onChanged(): void }) {
  const api = useServices().training.repertoire;
  const data = useAsync(() => api.tree ? api.tree(arsenal.id) : Promise.reject(new Error('The opening editor could not open.')), [arsenal.id]);
  const [selected,setSelected] = useState<string | null>(null), [note,setNote] = useState(''), [traps,setTraps] = useState('');
  const [orientation,setOrientation] = useState(arsenal.color), [limit,setLimit] = useState(40);
  const [busy,setBusy] = useState(false), [error,setError] = useState<string | null>(null), [message,setMessage] = useState<string | null>(null), [resync,setResync] = useState(0);
  const [confirmRemove,setConfirmRemove] = useState(false);
  const keepButton = useRef<HTMLButtonElement>(null), removeButton = useRef<HTMLButtonElement>(null), previousButton = useRef<HTMLButtonElement>(null), startButton = useRef<HTMLButtonElement>(null);
  const [returnFocus,setReturnFocus] = useState<'remove' | 'position' | null>(null);
  const node = data.data?.find((n) => n.id === selected), fen = node?.fenAfter ?? START_FEN;
  const byId = useMemo(() => new Map((data.data ?? []).map((n) => [n.id,n])),[data.data]);
  useEffect(() => { setNote(node?.note ?? ''); }, [node?.id,node?.note]);
  useEffect(() => { setTraps((node?.traps ?? []).join('\n')); }, [node?.id,node?.traps]);
  useEffect(() => { setConfirmRemove(false); }, [node?.id]);
  useEffect(() => {
    if (busy) return;
    if (confirmRemove) keepButton.current?.focus();
    else if (returnFocus) {
      (returnFocus === 'remove' ? removeButton.current : node ? previousButton.current : startButton.current)?.focus();
      setReturnFocus(null);
    }
  }, [confirmRemove,busy,returnFocus,node]);
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null); setMessage(null);
    try { await work(); } catch (e) { setError(errorText(e)); setResync((n) => n + 1); } finally { setBusy(false); }
  };
  return <section aria-label="Repertoire editor"><button type="button" className="btn btn-small" onClick={onBack}>Back to opening sets</button>
    <h2>{arsenal.name}</h2><p className="small muted">Version {arsenal.version} · add moves on the board to save a line</p>
    {data.loading && !data.data && <Loading />}<ErrorNote error={data.error ?? error} />
    {data.error && <button type="button" className="btn" onClick={data.reload}>Retry opening tree</button>}
    {data.data && <>
      <IronChessboard mode="STUDY" fen={fen} playerColor={turnOf(fen)} orientation={orientation} interactive={!busy} resyncKey={resync} onMove={(uci) => void act(async () => {
        if (!api.addMove) throw new Error('This opening set cannot save moves yet.');
        const saved = await api.addMove(arsenal.id,{ parentId: node?.id ?? null,uci });
        data.setData(data.data!.some((n) => n.id === saved.id) ? data.data! : [...data.data!,saved]); setSelected(saved.id); onChanged();
      })} />
      <div className="row"><button ref={previousButton} type="button" className="btn" disabled={busy || !node} onClick={() => setSelected(node?.parentId ?? null)}>Previous position</button>
        <button ref={startButton} type="button" className="btn" disabled={busy} onClick={() => setSelected(null)}>Start position</button>
        <button type="button" className="btn btn-small" onClick={() => setOrientation((c) => c === 'WHITE' ? 'BLACK' : 'WHITE')}>Flip board</button></div>
      {data.data.length === 0 && <p className="small muted">Play the first move to begin this opening set.</p>}
      <details className="options"><summary>Saved branches</summary><div className="move-list">{data.data.slice(0,limit).map((entry) => {
        const path: string[] = [], seen = new Set<string>();
        let current: typeof entry | undefined = entry;
        while (current && !seen.has(current.id)) { seen.add(current.id); path.unshift(current.san); current = current.parentId ? byId.get(current.parentId) : undefined; }
        return <button type="button" className={`mv-btn${entry.id === selected ? ' mv-current' : ''}`} key={entry.id} aria-label={`Open line ${path.join(' ')}`} onClick={() => setSelected(entry.id)}>{path.join(' ')}</button>;
      })}</div>{data.data.length > limit && <button type="button" className="btn" onClick={() => setLimit((n) => n + 40)}>More saved moves</button>}</details>
      {node && <Card title={`Note for ${node.san}`}><label className="field">Move note<textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => {
          if (!api.saveNote || !api.tree) throw new Error('This opening note could not be saved.');
          await api.saveNote(arsenal.id,node.id,note); data.setData(await api.tree(arsenal.id)); onChanged(); setMessage('Move note saved.');
        })}>Save move note</button></Card>}
      {node?.playerMove && api.saveTrap && <details className="options"><summary>Trap alerts for {node.san}</summary><div className="options-body">
        <p className="small muted">One reminder per line, shown during practice. Clear the box for the built-in reminder.</p>
        <label className="field">Trap alerts<textarea rows={3} value={traps} onChange={(e) => setTraps(e.target.value)} /></label>
        <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => {
          const alerts = [...new Set(traps.split('\n').map((text) => text.trim()).filter(Boolean))];
          await api.saveTrap!(arsenal.id,node.id,alerts); data.setData(await api.tree!(arsenal.id)); onChanged(); setMessage('Trap alerts saved.');
        })}>Save trap alerts</button>
      </div></details>}
      {node && api.pruneLeaf && !data.data.some((entry) => entry.parentId === node.id) && <div className="options-body">
        {confirmRemove ? <div className="card card-warn" role="region" aria-label="Confirm repertoire move removal">
          <p>Remove {node.san} from this opening set?</p>
          <div className="row"><button type="button" className="btn btn-danger" disabled={busy} onClick={() => void act(async () => {
            await api.pruneLeaf!(arsenal.id,node.id);
            data.setData(data.data!.filter((entry) => entry.id !== node.id)); setSelected(node.parentId); setConfirmRemove(false); setReturnFocus('position'); onChanged(); setMessage('Move removed from this opening set.');
          })}>Remove this move</button><button ref={keepButton} type="button" className="btn" disabled={busy} onClick={() => { setConfirmRemove(false); setReturnFocus('remove'); }}>Keep this move</button></div>
        </div> : <button ref={removeButton} type="button" className="btn" disabled={busy} onClick={() => setConfirmRemove(true)}>Remove selected move</button>}
      </div>}
      {message && <p role="status">{message}</p>}
    </>}
  </section>;
}
