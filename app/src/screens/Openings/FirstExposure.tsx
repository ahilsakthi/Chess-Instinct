import { useState } from 'react';
import type { SrsCard } from '../../ui/services';
import { applyUci } from '../../ui/chess';
import { errorText } from '../../ui/hooks';
import { IronChessboard } from '../../components/board/IronChessboard';
import { Card,ErrorNote } from '../../components/common/ui';

export function FirstExposure({ card,onLearn,onRetry }: { card: SrsCard; onLearn(): Promise<void>; onRetry(): void }) {
  const [shown,setShown] = useState(false), [busy,setBusy] = useState(false), [error,setError] = useState<string | null>(null);
  const move = card.expectedUci ? applyUci(card.fen,card.expectedUci) : null;
  if (!move) return <Card title="Opening lesson"><ErrorNote error="The move for this lesson could not load." /><button type="button" className="btn" onClick={onRetry}>Reload opening lesson</button></Card>;
  return <Card title="Learn this move">
    {card.briefing && <p>{card.briefing}</p>}
    {card.traps?.map((trap,i) => <p className="small" key={i}>{trap}</p>)}
    <IronChessboard mode="STUDY" fen={shown ? move.fen : card.fen} orientation={card.playerColor} interactive={false} />
    {shown ? <><p>Play <strong>{card.expectedSan ?? move.san}</strong>.</p><p className="small muted">Your first look has no score.</p>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => {
        setBusy(true); setError(null); void onLearn().catch((e: unknown) => setError(errorText(e))).finally(() => setBusy(false));
      }}>{busy ? 'Saving…' : 'Continue'}</button></> : <button type="button" className="btn btn-primary" onClick={() => setShown(true)}>Show move</button>}
    <ErrorNote error={error} />{error && <button type="button" className="btn" onClick={onRetry}>Reload opening lesson</button>}
  </Card>;
}
