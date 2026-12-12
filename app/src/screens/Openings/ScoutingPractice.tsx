import { useState } from 'react';
import type { ScoutingDrill } from '../../ui/services';
import { applyUci,turnOf } from '../../ui/chess';
import { DrillBoard,scoreLine } from '../../components/board/DrillBoard';
import { IronChessboard } from '../../components/board/IronChessboard';
import { Card,ErrorNote } from '../../components/common/ui';

/** A replay of the persisted preparation, kept separate from rated puzzle/SRS scoring. */
export function ScoutingPractice({ drills,onBack }: { drills: ScoutingDrill[]; onBack(): void }) {
  const [index,setIndex] = useState(0), drill = drills[index];
  const back = <button type="button" className="btn btn-small" onClick={onBack}>Back to opponent prep</button>;
  if (!drill) return <Card title="Prep finished"><p>{drills.length} prep items reviewed.</p><button type="button" className="btn btn-primary" onClick={onBack}>Done</button></Card>;
  const next = () => setIndex((n) => n + 1);
  if (drill.kind === 'CLOCK_PLAN') return <Card title={`Prep ${index + 1} of ${drills.length}`}>
    {back}<p>{drill.note}</p><p className="small muted">About {drill.minutes} minutes</p><button type="button" className="btn btn-primary" onClick={next}>Reviewed this plan</button>
  </Card>;
  if (!drill.fen || !drill.playerColor) return <Card title="Prep could not open">{back}<ErrorNote error="This item has no playable starting board. Build the prep again." /></Card>;
  let fen = drill.fen, offset = 0;
  while (offset < drill.uciLine.length && turnOf(fen) !== drill.playerColor) {
    const played = applyUci(fen,drill.uciLine[offset]!);
    if (!played) return <Card title="Prep could not open">{back}<ErrorNote error="The saved line could not be replayed. Build the prep again." /></Card>;
    fen = played.fen; offset++;
  }
  const expected = drill.uciLine.slice(offset), sans = drill.sanLine.slice(offset);
  return <Card title={`Prep ${index + 1} of ${drills.length}`}>
    {back}<p>{drill.note}</p><p className="small muted">These moves come from the saved opponent games.</p>
    <p className="small muted">About {drill.minutes} minutes · your rating stays the same</p>
    {expected.length === 0 ? <><IronChessboard mode="STUDY" fen={fen} orientation={drill.playerColor} interactive={false} /><button type="button" className="btn" onClick={next}>Next prep item</button></>
      : <DrillBoard key={index} fen={fen} playerColor={drill.playerColor} onStep={async (line) => {
        if (!line.every((uci,i) => uci === expected[i]) || line.length >= expected.length) return { done: true,replyUci: null };
        return { done: line.length + 1 >= expected.length,replyUci: expected[line.length]! };
      }} onComplete={async (line) => ({ correct: line.length === expected.length && line.every((uci,i) => uci === expected[i]),text: line.length === expected.length && line.every((uci,i) => uci === expected[i]) ? 'That follows the saved prep line.' : `The saved line is ${scoreLine(fen,sans)}.` })} onNext={next} nextLabel="Next prep item" />}
  </Card>;
}
