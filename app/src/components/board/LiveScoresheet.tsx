import { useMemo,useState } from 'react';
import type { LiveGameView } from '../../ui/services';
import { fullMoveNumberAtPly } from '../../domain/startPosition';
import { playUci,positionKey } from '../../domain/drawRules';

/** Stored moves and rule facts only. It never changes the live board or requests analysis. */
export function LiveScoresheet({ game }: { game: LiveGameView }) {
  const [visible,setVisible] = useState(20);
  const rows = useMemo(() => {
    const groups = new Map<number,{ number: number; white?: string; black?: string }>();
    for (const move of game.moves) {
      const number = fullMoveNumberAtPly(game.startingFen,move.ply), row = groups.get(number) ?? { number };
      if (move.side === 'WHITE') row.white = move.san; else row.black = move.san;
      groups.set(number,row);
    }
    return [...groups.values()];
  }, [game.startingFen,game.moves]);
  const repetitions = useMemo(() => {
    try {
      const current = positionKey(game.fen); let fen = game.startingFen, count = positionKey(fen) === current ? 1 : 0;
      for (const move of game.moves) { fen = playUci(fen,move.uci); if (positionKey(fen) === current) count++; }
      return count;
    } catch { return null; } // An incomplete recovered score must not invent a repetition count.
  }, [game.fen,game.startingFen,game.moves]);
  const moveNumber = Number(game.fen.split(' ')[5]) || fullMoveNumberAtPly(game.startingFen,game.moves.length + 1);
  return <details className="options live-score"><summary>Moves · move {moveNumber}</summary>
    <div role="region" aria-label="Live scoresheet" className="options-body">
      {rows.length === 0 ? <p className="small muted">No moves played yet.</p> : <>
        {rows.length > visible && <button type="button" className="btn btn-small" onClick={() => setVisible((n) => n + 20)}>Show earlier moves</button>}
        <ol className="live-score-list">{rows.slice(-visible).map((row) => <li key={row.number}><span>{row.number}.</span><span>{row.white ?? '—'}</span><span>{row.black ?? '—'}</span></li>)}</ol>
      </>}
      <p className="small muted">{repetitions === null ? 'Position count is unavailable.' : `This position has appeared ${repetitions} ${repetitions === 1 ? 'time' : 'times'}.`}</p>
      {game.claimable.includes('THREEFOLD') && <p className="small">A repetition draw can be claimed.</p>}
    </div>
  </details>;
}
