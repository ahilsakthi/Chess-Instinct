import { useEffect, useRef, useState } from 'react';
import { BOT_PRESETS } from '../../engine/beginnerOpponent';
import { botLabel } from './botLabels';
import type { WatchState } from '../../services/watchPlay';
import type { AppServices } from '../../ui/services';
import { useNav } from '../../ui/stores';
import { errorText } from '../../ui/hooks';
import { IronChessboard } from '../../components/board/IronChessboard';
import { ErrorNote, Screen } from '../../components/common/ui';

type Watch = NonNullable<AppServices['watch']>;
function computerName(id: string): string {
  const bot = BOT_PRESETS.find(b => b.id === id);
  return bot ? botLabel(bot) : 'Computer';
}
export function WatchGame({ watch, onBack }: { watch: Watch; onBack(): void }) {
  const [white,setWhite] = useState('pip'), [black,setBlack] = useState('milo');
  const [state,setState] = useState<WatchState | null>(null);
  const [error,setError] = useState<string | null>(null), [busy,setBusy] = useState(false);
  const go = useNav((n) => n.go), id = useRef<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (id.current) void watch.pause(id.current).catch(() => undefined); }; }, [watch]);
  useEffect(() => {
    if (state?.status !== 'RUNNING') return;
    let alive = true;
    const t = setTimeout(() => {
      setBusy(true);
      void watch.step(state.id).then((next) => { if (alive && mounted.current) { setState(next); setError(null); } }, (e: unknown) => {
        if (alive && mounted.current) { setError(errorText(e)); setState((s) => s ? { ...s,status: 'PAUSED' } : null); }
      }).finally(() => { if (mounted.current) setBusy(false); });
    },500);
    return () => { alive = false; clearTimeout(t); };
  }, [state,watch]);
  const run = async (fn: () => Promise<WatchState>) => {
    setBusy(true); setError(null);
    try { const next = await fn(); id.current = next.id; if (mounted.current) setState(next); }
    catch (e) { if (mounted.current) setError(errorText(e)); }
    finally { if (mounted.current) setBusy(false); }
  };
  const back = async () => {
    if (state && state.status !== 'COMPLETED') { try { await watch.pause(state.id); } catch (e) { setError(errorText(e)); return; } }
    onBack();
  };
  return <Screen title="Watch computers" actions={<button type="button" className="btn btn-small" onClick={() => void back()}>Back</button>}>
    {state ? <>
      <p className="small muted">White · {computerName(state.whiteBotId)}<br />Black · {computerName(state.blackBotId)}</p>
      <IronChessboard mode="STUDY" fen={state.fen} interactive={false} />
      <p role="status">{state.reason ?? (state.status === 'RUNNING' ? `${state.fen.split(' ')[1] === 'w' ? 'White' : 'Black'} is thinking…` : 'Paused. Continue when you are ready.')}</p>
      <div className="row">
        {state.status === 'RUNNING' ? <button type="button" className="btn btn-primary" onClick={() => void run(() => watch.pause(state.id))}>Pause</button>
          : state.status === 'PAUSED' && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run(() => watch.resume(state.id))}>Continue</button>}
        {state.status !== 'COMPLETED' && <button type="button" className="btn" onClick={() => void run(() => watch.stop(state.id))}>Stop</button>}
        <button type="button" className="btn" onClick={() => { void (async () => {
          try { if (state.status !== 'COMPLETED') await watch.pause(state.id); go('research',{ studyId: state.studyId }); }
          catch (e) { setError(errorText(e)); }
        })(); }}>Explore the moves</button>
      </div>
      <p className="small muted">{state.plies} moves by both sides. Saved as analysis; your rating stays the same.</p>
    </> : <>
      <label className="field">White computer<select value={white} onChange={(e) => setWhite(e.target.value)}>{BOT_PRESETS.map((b) => <option key={b.id} value={b.id}>{botLabel(b)}</option>)}</select></label>
      <label className="field">Black computer<select value={black} onChange={(e) => setBlack(e.target.value)}>{BOT_PRESETS.map((b) => <option key={b.id} value={b.id}>{botLabel(b)}</option>)}</select></label>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run(async () => { const created = await watch.start({ whiteBotId: white,blackBotId: black }); return created.status === 'COMPLETED' ? created : watch.resume(created.id); })}>{busy ? 'Starting…' : 'Watch'}</button>
    </>}
    <ErrorNote error={error} />
  </Screen>;
}
