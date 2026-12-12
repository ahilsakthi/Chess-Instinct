import { useState } from 'react';
import { useServices } from '../../ui/ServicesContext';
import { useAsync } from '../../ui/hooks';
import { Card, ErrorNote, Loading, Stat } from '../common/ui';

/** Personal results come from saved, finished games; analysis simulations never enter this API. */
export function PlayerResults({ detailed = false }: { detailed?: boolean }) {
  const { analytics } = useServices();
  const data = useAsync(() => analytics.playerStats ? analytics.playerStats() : Promise.resolve(null), [analytics]);
  const [limit,setLimit] = useState(10);
  if (!analytics.playerStats) return null;
  return <>
    {data.loading && <Loading what="Reading your results" />}<ErrorNote error={data.error} />
    {data.error && <button type="button" className="btn" onClick={data.reload}>Retry results</button>}
    {data.data && <>
      <Card title={`${data.data.overall.games} ${data.data.overall.games === 1 ? 'game' : 'games'} played`}>
        <div className="stats stats-3"><Stat label="Won" value={data.data.overall.wins} /><Stat label="Drawn" value={data.data.overall.draws} /><Stat label="Lost" value={data.data.overall.losses} /></div>
        {data.data.milestones.length > 0 && <ul aria-label="Milestones" className="milestone-list">{data.data.milestones.map((m) => <li key={m.id}><span aria-hidden="true">✓</span> {m.label}</li>)}</ul>}
      </Card>
      {detailed && <>
        <Card title="White and Black"><table className="performance-table"><thead><tr><th>Side</th><th>Games</th><th>Won</th><th>Drawn</th><th>Lost</th></tr></thead><tbody>
          {(['WHITE','BLACK'] as const).map((side) => { const n = data.data!.byColor[side]; return <tr key={side}><th scope="row">{side === 'WHITE' ? 'White' : 'Black'}</th><td>{n.games}</td><td>{n.wins}</td><td>{n.draws}</td><td>{n.losses}</td></tr>; })}
        </tbody></table></Card>
        <Card title="Your openings">
          {data.data.openings.length === 0 && <p className="small muted">Opening results appear after you save a finished game.</p>}
          <ul className="plain">{data.data.openings.slice(0,limit).map((o) => <li key={`${o.ecoCode}:${o.openingName}`}><strong>{o.openingName}</strong>{o.ecoCode && <span className="small muted"> · {o.ecoCode}</span>}<p className="small">{o.games} games · {o.wins} won · {o.draws} drawn · {o.losses} lost</p></li>)}</ul>
          {data.data.openings.length > limit && <button type="button" className="btn" onClick={() => setLimit((n) => n + 20)}>More openings</button>}
        </Card>
      </>}
    </>}
  </>;
}

export function GameAccuracy({ gameId, analysisStatus }: { gameId: string; analysisStatus: string }) {
  const { analytics } = useServices();
  const data = useAsync(() => analytics.playerStats ? analytics.playerStats() : Promise.resolve(null), [gameId,analysisStatus]);
  const game = data.data?.games.find((g) => g.gameId === gameId);
  if (!analytics.playerStats) return null;
  if (data.error) return <><ErrorNote error={data.error} /><button type="button" className="btn btn-small" onClick={data.reload}>Retry accuracy</button></>;
  if (!game) return null;
  return <p className="small muted">{game.accuracy === null ? 'Accuracy appears after your moves have been analysed.' : `Game accuracy: ${Math.round(game.accuracy)}% · based on ${game.analysedMoves} of your ${game.totalOwnMoves} moves.`}</p>;
}
