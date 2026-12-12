import { useState } from 'react';
import { Card, ErrorNote, Loading } from '../../components/common/ui';
import type { WoodpeckerCycleSummary } from '../../shared/types';
import type { AsyncState } from '../../ui/hooks';

function duration(ms: number | null): string {
  if (ms === null) return 'Unavailable';
  if (ms > 0 && ms < 1000) return '<1 s';
  const seconds = Math.round(ms / 1000);
  const days = Math.floor(seconds / 86_400), hours = Math.floor(seconds / 3600) % 24, minutes = Math.floor(seconds / 60) % 60;
  if (days) return `${days} d ${hours} h`;
  if (hours) return `${hours} h ${minutes} min`;
  if (minutes) return `${minutes} min ${seconds % 60} s`;
  return `${seconds} s`;
}

export function WoodpeckerHistory({ history }: { history: AsyncState<WoodpeckerCycleSummary[]> }) {
  const [visible, setVisible] = useState(3);
  const rounds = history.data ?? [];
  return <Card title="Round history">
    {history.loading && !history.data && <Loading what="Loading round history" />}
    {history.error && <><ErrorNote error={history.error} /><button className="btn" type="button" onClick={history.reload}>Retry history</button></>}
    {!history.loading && !history.error && !rounds.length && <p className="small muted">Completed rounds will appear here.</p>}
    {rounds.length > 0 && <p className="small muted">Puzzle time can include loading and pauses.</p>}
    {rounds.slice(0, visible).map((round) => {
      const date = new Date(round.completedAt);
      const average = round.puzzleTimeMs !== null && round.timedAttempts ? round.puzzleTimeMs / round.timedAttempts : null;
      return <section key={round.cycleId} className="small">
        <h3>{round.title} · Round {round.cycle}</h3>
        {round.final && <p className="ok">Set complete</p>}
        {Number.isFinite(date.getTime()) && <p className="muted">Completed {date.toLocaleDateString()} · {round.cycleDays}-day target</p>}
        <p>{round.attempted} of {round.totalPuzzles} tried · <span>{round.correct} of {round.attempted} correct</span></p>
        <p>Recorded puzzle time {duration(round.puzzleTimeMs)} · Average per timed puzzle {duration(average)}</p>
        <p>Elapsed across the round {duration(round.elapsedMs)}</p>
        {(round.attempted !== round.totalPuzzles || round.timedAttempts !== round.attempted || round.puzzleTimeMs === null || round.elapsedMs === null) &&
          <p className="muted">Some attempt or timing records are missing.</p>}
        {round.cooldownOverridden && <p className="muted">From an early start</p>}
      </section>;
    })}
    {rounds.length > visible && <button type="button" className="btn" onClick={() => setVisible((count) => count + 3)}>Show earlier rounds</button>}
  </Card>;
}
