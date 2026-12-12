import { useState } from 'react';
import { Card,Screen } from '../../components/common/ui';
import { useNav } from '../../ui/stores';
import { OnlyMoveSprint } from '../Play/OnlyMoveSprint';

export const PRESSURE_MS=3*60_000;
export const PRESSURE_DECISIONS=10;

export function ClockPressureScreen(){
  const [started,setStarted]=useState(false);
  const gameId=useNav((n)=>n.params.gameId),go=useNav((n)=>n.go);
  const back=()=>go('analysis',gameId?{gameId}:{});
  return <Screen title="Clock practice" actions={<button type="button" className="btn btn-small" onClick={back}>Back to analysis</button>}>
    {started ? <OnlyMoveSprint key={gameId} gameId={gameId} durationMs={PRESSURE_MS} decisionLimit={PRESSURE_DECISIONS} onDone={back} />
      : <Card title="Up to 10 decisions in 3 minutes"><p>Replay your clock mistakes. If none are ready, try practice positions.</p><button type="button" className="btn btn-primary" onClick={()=>setStarted(true)}>Start clock practice</button></Card>}
  </Screen>;
}
