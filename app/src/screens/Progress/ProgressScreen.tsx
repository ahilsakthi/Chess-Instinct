// Progress: where you stand (rating, puzzles, readiness), the way into game history, detailed stats, schedule and level
// check, then how you are improving, what keeps costing you points, and what is working or needs work. The Profile tab is
// gone: everything it held lives here now. Settings sit behind the small gear icon.
import { useState } from 'react';
import { useAsync } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import { Card, ErrorNote, Loading, RowLink, Screen, SettingsButton, Stat } from '../../components/common/ui';
import { PRACTICE_THEMES, type PracticeTheme } from '../../domain/practice';
import { Day30Card } from '../WarRoom/WarRoomScreen';
import { PersonalBlocks } from './personalBlocks';
import { PlayerResults } from '../../components/charts/PlayerResults';
import { TrainingProgress } from './TrainingProgress';

export function ProgressScreen() {
  const s = useServices();
  return s.practice ? <BeginnerProgress /> : <LegacyProgress />;
}

function BeginnerProgress() {
  const s = useServices();
  const go = useNav((n) => n.go);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const d = useAsync(async () => ({ rating: await s.practice!.rating(), weaknesses: await s.practice!.weaknesses() }), []);
  return <Screen title="Progress" actions={<SettingsButton />}>
    <PlayerResults />
    {d.loading && <Loading />}
    <ErrorNote error={d.error} />
    {d.error && <button type="button" className="btn" onClick={d.reload}>Try again</button>}
    {d.data && <>
      <Stat label="Puzzle rating" value={d.data.rating} />
      <h2 className="section-title">What to practise next</h2>
      {d.data.weaknesses.length === 0 && <p className="muted">Solve a few puzzles. After five tries in an area, we can show what needs practice.</p>}
      {d.data.weaknesses.slice(0, 2).map((w) => <Card key={w.area} title={PRACTICE_THEMES[w.area as PracticeTheme] ?? ({ OPENING: 'Opening — bringing pieces into the game', MIDDLEGAME: 'Middle game — finding a plan', ENDGAME: 'Ending — playing with fewer pieces' }[w.area] ?? w.area)}>
        <p>{Math.round(w.successRate * 100)}% right in {w.attempts} recent tries</p>
        <button type="button" className="btn btn-primary" onClick={() => go('tactics', { area: w.area })}>Practise this</button>
      </Card>)}
    </>}
    <div className="row-list"><RowLink title="Game history" note="Review games and import your own" onClick={() => go('review')} /><RowLink title="Learn" note="Your lessons and levels" onClick={() => go('learn')} /></div>
    <details className="options" onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
      <summary>More details</summary>
      {detailsOpen && <TrainingProgress />}
      <PlayingEstimate />
      <div className="row-list"><RowLink title="Your chess library" note="Saved analysis, game collections and research" onClick={() => go('research')} /><RowLink title="Detailed stats" onClick={() => go('warroom')} /><RowLink title="Training plan" onClick={() => go('plan')} /><RowLink title="Check my level" onClick={() => go('calibration')} /></div>
    </details>
  </Screen>;
}

function PlayingEstimate() {
  const s = useServices(), data = useAsync(() => s.training.calibration.status(), []);
  return <Card title="Playing strength estimate">
    {data.loading && <Loading />}<ErrorNote error={data.error} />{data.error && <button type="button" className="btn" onClick={data.reload}>Try again</button>}
    {data.data && <><p>{data.data.calibratedRating === null ? `Starting estimate: about ${Math.round(data.data.rating / 50) * 50}.` : `About ${Math.round(data.data.rating / 50) * 50}.`}</p>
      <p className="small muted">{data.data.provisional ? `${data.data.assessmentGamesPlayed} of ${data.data.assessmentGamesRequired} practice games measured. It becomes clearer as you play.` : 'Estimated from your practice games. It is separate from your puzzle rating.'}</p></>}
  </Card>;
}

function LegacyProgress() {
  const s = useServices();
  const go = useNav((n) => n.go);
  const d = useAsync(async () => {
    const [cal, puzzle, stats] = await Promise.all([s.training.calibration.status(), s.training.tactics.rating().catch(() => null), s.analytics.warRoom(90).catch(() => null)]);
    return { cal, puzzle, stats };
  }, []);
  const gear = <SettingsButton />;
  return (
    <Screen title="Progress" actions={gear}>
      <PlayerResults />
      {d.loading && !d.data && <Loading />}
      <ErrorNote error={d.error} />
      {d.error && <button type="button" className="btn" onClick={d.reload}>Retry progress</button>}
      {d.data && (
        <>
          <div className="stats stats-3">
            <Stat label="Rating" value={d.data.cal.rating} {...(d.data.cal.provisional ? { hint: 'not settled yet' } : {})} />
            <Stat label="Puzzles" value={d.data.puzzle ?? '—'} />
            <Stat label="Ready for a game" value={d.data.stats ? d.data.stats.readiness === null ? '—' : Math.round(d.data.stats.readiness) : '—'} hint="out of 100" />
          </div>
          {d.data.stats && <Day30Card kpis={d.data.stats.kpis} onDecided={d.reload} />}
        </>
      )}
      <div className="row-list">
        {s.study && <RowLink title="Your chess library" note="Saved analysis, collections and research" onClick={() => go('research')} />}
        <RowLink title="Game history" note="Review games and import your own" onClick={() => go('review')} />
        <RowLink title="Detailed stats" onClick={() => go('warroom')} />
        <RowLink title="Schedule" note="Today’s steps, week and tournament" onClick={() => go('plan')} />
        <RowLink title="Level check" note="Optional, about 15 minutes" onClick={() => go('calibration')} />
      </div>
      {d.data?.stats && <PersonalBlocks w={d.data.stats} />}
    </Screen>
  );
}
