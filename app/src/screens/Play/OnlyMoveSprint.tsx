// Round-7 Fatigue Gauntlet, part 2 (FR-TOUR-02): right after the full classical game comes a 20-minute Only-move sprint
// (FR-MID-05 exercises, engine-verified: one move holds the position). It measures how well you still find the only move
// when tired. The sprint is a stamina measure, so a miss does NOT end it (the sudden-death Gauntlet in the Middlegame tab
// does); the score is solved / attempted when the 20 minutes run out. The timer is wall-clock and starts when this opens.
import { useEffect,useRef,useState } from 'react';
import { useAsync, useNow } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { DrillBoard } from '../../components/board/DrillBoard';
import { Card, ErrorNote, Loading } from '../../components/common/ui';
import { moveLabelAtPly } from '../../domain/startPosition';
import type { MiddlegameExercise } from '../../ui/services';

export const SPRINT_MS = 20 * 60_000;

export const mmss = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`;

type SprintPosition = Pick<MiddlegameExercise, 'id' | 'fen' | 'solveFen' | 'playerColor' | 'title' | 'prompt'>;
type SprintDeck = { source: 'GAME' | 'PUBLISHED'; items: SprintPosition[]; noGamePositions?: boolean };

export function OnlyMoveSprint({ onDone, durationMs = SPRINT_MS, decisionLimit, gameId }: {
  onDone(): void; durationMs?: number; decisionLimit?: number; gameId?: string;
}) {
  const s = useServices();
  const pressure = decisionLimit !== undefined;
  const practice = s.training.middlegame.clockPressure;
  const list = useAsync<SprintDeck>(async () => {
    if (gameId && pressure && practice) {
      const positions = await practice.positions(gameId);
      if (positions.length) return { source: 'GAME', items: positions.map((position) => ({ ...position,
        title: `Move ${moveLabelAtPly(position.fen, 1)}`,
        prompt: `Find the move from the game's analysis. Your clock showed ${mmss(position.clockRemainingMs)} after the original move.`,
      })) };
    }
    if (!pressure) return { source: 'PUBLISHED', items: await s.training.middlegame.list('ONLY_MOVE') };
    const published = await practice?.published() ?? [];
    const distinct = new Map<string, SprintPosition>();
    for (const ex of published) if (ex.kind === 'ONLY_MOVE' && ex.onlyMove === true && !distinct.has(ex.id)) distinct.set(ex.id, ex);
    return { source: 'PUBLISHED', items: [...distinct.values()],
      noGamePositions: !!(gameId && pressure && practice) };
  }, [gameId, pressure, practice]);
  const items = list.data?.items;
  const personal = list.data?.source === 'GAME';
  const limit = decisionLimit === undefined ? undefined : Math.min(decisionLimit, items?.length ?? 0);
  const decisionLabel = limit === 1 ? 'decision' : 'decisions';
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [expired, setExpired] = useState(false);
  const [i, setI] = useState(0);
  const [tally, setTally] = useState({ attempted: 0, correct: 0 });
  const halves = useRef([new Map<string, boolean>(), new Map<string, boolean>()] as const);
  const [lastReviewedMove, setLastReviewedMove] = useState<string | null>(null);
  const [lastFeedback, setLastFeedback] = useState('');
  const [t0, setT0] = useState(() => Date.now());
  const capReached=limit!==undefined && tally.attempted>=limit;
  const stopped=expired || capReached;
  const now = useNow(startedAt !== null && !stopped, 1000);
  const left = stopped ? 0 : startedAt === null ? durationMs : Math.max(0, durationMs - Math.max(0, now - startedAt));
  const over = stopped || left===0;
  const mounted=useRef(true),inFlight=useRef(false),deadline=useRef<number | null>(null),progress=useRef({attempted:0,correct:0});
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  // The clock starts when the exercises are on screen, not while they load.
  useEffect(() => { if (items?.length) { const start=Date.now();deadline.current=start+durationMs;setStartedAt(start);setT0(start); } }, [items,durationMs]);
  // A separate deadline stops input exactly at the cap, between display-clock ticks too.
  useEffect(()=>{if(startedAt===null || stopped)return;const timer=setTimeout(()=>setExpired(true),Math.max(0,startedAt+durationMs-Date.now()));return()=>clearTimeout(timer);},[startedAt,durationMs,stopped]);

  if (list.loading) return <><Loading what="Preparing the sprint" /><button type="button" className="btn" onClick={onDone}>Done</button></>;
  if (!items) return <><ErrorNote error={list.error} /><button type="button" className="btn" onClick={list.reload}>Retry sprint positions</button><button type="button" className="btn" onClick={onDone}>Done</button></>;
  if (items.length === 0) return <Card title={pressure?'Clock practice':'Only-move sprint'}><p className="muted">{pressure?'No verified sharp positions are ready.':'No only-move exercises are installed, so the sprint cannot run.'}</p><button type="button" className="btn" onClick={onDone}>Done</button></Card>;
  if (over) {
    const [early, late] = halves.current;
    const shared = [...early.keys()].filter(key => late.has(key));
    return (
      <Card title={pressure?'Pressure drill finished':'Sprint finished'} tone="ok">
        <p role="status">You found {personal ? 'the reviewed move' : 'the only move'} {pressure ? 'in' : 'on'} <strong>{tally.correct} of {tally.attempted}</strong> {pressure ? 'positions' : 'attempts'}.</p>
        {pressure ? <p className="small muted">{capReached ? `${limit}${personal ? ' recorded' : ''} ${decisionLabel} answered.` : 'Time is up. Only answers finished before the limit count.'}</p>
          : shared.length ? <>
            <p>Same boards · First half {shared.filter(key => early.get(key)).length}/{shared.length} · Second half {shared.filter(key => late.get(key)).length}/{shared.length}</p>
            <p className="small muted">Only your first try per board counts in each half.</p>
          </> : <p className="small muted">Play the same board in both halves to compare your scores.</p>}
        {personal && lastReviewedMove && <p className="small">Last reviewed move: {lastReviewedMove}.</p>}
        {pressure && lastFeedback && <p className="small">{lastFeedback}</p>}
        <button type="button" className="btn btn-primary" onClick={onDone}>Done</button>
      </Card>
    );
  }
  const ex = items[pressure ? i : i % items.length]!;
  return (
    <DrillBoard key={`${ex.id}-${i}`} fen={ex.solveFen ?? ex.fen} playerColor={ex.playerColor}
      header={(
        <div>
          <p className="banner" role="timer" aria-label="Sprint time left">{pressure?'Clock practice':'Only-move sprint'} · {mmss(left)} left · solved {tally.correct} of {tally.attempted}{pressure?` · ${limit} ${decisionLabel}`:''}</p>
          {pressure && <p className="small"><strong>{personal ? 'From your game' : 'Published practice'}</strong></p>}
          {list.data?.noGamePositions && <p className="small muted">No verified clock mistakes are ready for this game.</p>}
          {!personal && limit !== undefined && decisionLimit !== undefined && limit < decisionLimit &&
            <p className="small muted">{limit === 1 ? '1 verified published position is' : `${limit} verified published positions are`} available.</p>}
          <h3>{ex.title}</h3>
          <p className="small">{ex.prompt}</p>
        </div>
      )}
      onAnswer={async (uci) => {
        if (!mounted.current || inFlight.current || deadline.current===null || Date.now()>=deadline.current ||
            (limit!==undefined && (progress.current.attempted>=limit || i!==progress.current.attempted))) return {correct:null,text:'This run has finished.'};
        inFlight.current=true;
        try {
          if (pressure && !practice) throw new Error('Clock practice is unavailable.');
          const answeredAt = Date.now();
          const r = pressure ? (personal && gameId ? await practice!.check(gameId, ex.id, uci) : await practice!.checkPublished(ex.id, uci))
            : await s.training.middlegame.submit(ex.id, { uciLine: [uci], timeMs: Date.now() - t0 });
          if (!mounted.current || Date.now()>=deadline.current) return {correct:null,text:'Time is up. This answer did not count in the run.'};
          if (!pressure && typeof r.correct === 'boolean') {
            // Use the player's answer time and ignore FEN move counters when matching boards.
            const half = halves.current[answeredAt < deadline.current - durationMs / 2 ? 0 : 1];
            const key = (ex.solveFen ?? ex.fen).split(' ').slice(0, 4).join(' ');
            if (!half.has(key)) half.set(key, r.correct);
          }
          progress.current={attempted:progress.current.attempted+1,correct:progress.current.correct+(r.correct?1:0)};setTally(progress.current);
          const sol = r.solutionSan?.length ? r.solutionSan.join(' ') : r.expectedSan;
          if (personal) setLastReviewedMove(sol);
          // The last answer replaces the board immediately, so keep its teaching point on the scorecard.
          if (pressure) setLastFeedback(!personal && !r.correct ? `Answer: ${sol}. ${r.explanation}` : r.explanation);
          return { correct: r.correct, text: `${r.correct ? '' : `${personal ? 'Reviewed move' : 'Answer'}: ${sol}. `}${r.explanation}` };
        } finally {inFlight.current=false;}
      }}
      onNext={() => { setI(i + 1); setT0(Date.now()); }} nextLabel={left > 0 ? 'Next position' : 'Finish'} />
  );
}
