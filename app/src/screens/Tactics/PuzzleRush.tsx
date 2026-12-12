import { useEffect,useState } from 'react';
import type { AppServices } from '../../ui/services';
import type { PracticeRushSession } from '../../domain/practice';
import { useAsync,errorText } from '../../ui/hooks';
import { Card,EmptyState,ErrorNote,Loading,Screen } from '../../components/common/ui';
import { DrillBoard,scoreLine } from '../../components/board/DrillBoard';

type Practice = NonNullable<AppServices['practice']>;
export function hasRush(p: Practice): boolean { return !!(p.startRush && p.rush && p.rushStats && p.nextRush && p.replyRush && p.submitRush); }

export function RushSetup({ practice,onStart }: { practice: Practice; onStart(run: PracticeRushSession): void }) {
  const data = useAsync(() => practice.rushStats ? practice.rushStats() : Promise.resolve([]),[practice]);
  const [busy,setBusy] = useState(false), [error,setError] = useState<string | null>(null);
  if (!hasRush(practice)) return null;
  return <Card title="Puzzle Rush"><p className="small">Solve as many as you can: one point each.</p>
    {data.loading && <Loading />}<ErrorNote error={error ?? data.error} />
    {data.error && <button type="button" className="btn" onClick={data.reload}>Retry rush records</button>}
    {data.data?.filter((s) => s.runs > 0).map((s) => <p className="small muted" key={s.minutes}>{s.minutes}-minute best: {s.bestSolved} solved</p>)}
    <div className="row">{([3,5] as const).map((minutes) => <button type="button" className="btn" disabled={busy} key={minutes} onClick={() => {
      setBusy(true); setError(null); void practice.startRush!(minutes).then(onStart).catch((e: unknown) => setError(errorText(e))).finally(() => setBusy(false));
    }}>{minutes}-minute rush</button>)}</div>
  </Card>;
}

export function RushSession({ practice,initial,onExit }: { practice: Practice; initial: PracticeRushSession; onExit(): void }) {
  const [run,setRun] = useState(initial), [sequence,setSequence] = useState(0), [statusError,setStatusError] = useState<string | null>(null);
  const puzzle = useAsync(() => practice.nextRush!(initial.id),[initial.id,sequence]);
  useEffect(() => {
    if (run.ended) return;
    let alive = true, busy = false;
    const poll = () => {
      if (busy) return; busy = true;
      void practice.rush!(initial.id).then((next) => { if (alive) { setRun(next); setStatusError(null); } },(e: unknown) => { if (alive) setStatusError(errorText(e)); }).finally(() => { busy = false; });
    };
    poll(); const timer = setInterval(poll,500);
    return () => { alive = false; clearInterval(timer); };
  }, [initial.id,practice,run.ended]);
  const refresh = async () => {
    try { setRun(await practice.rush!(initial.id)); setStatusError(null); } catch (e) { setStatusError(errorText(e)); }
  };
  const back = <button type="button" className="btn btn-small" onClick={onExit}>All puzzles</button>;
  if (run.ended) return <Screen title="Puzzle Rush" actions={back}><Card title="Rush finished">
    <p>{run.solved} {run.solved === 1 ? 'puzzle' : 'puzzles'} solved</p><p className="small muted">Score: {run.score} · {run.attempted} tried · {run.minutes} minutes</p>
    <button type="button" className="btn btn-primary" onClick={onExit}>Done</button>
  </Card></Screen>;
  const seconds = Math.max(0,Math.ceil(run.remainingMs / 1000));
  return <Screen title="Puzzle Rush" actions={back}>
    {statusError ? <><p className="small">Score needs a refresh.</p><ErrorNote error={statusError} /><button type="button" className="btn" onClick={() => void refresh()}>Retry rush status</button></>
      : <div className="row"><p role="timer">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2,'0')} left</p><p>Score: {run.score}</p></div>}
    {puzzle.loading && <Loading />}<ErrorNote error={puzzle.error} />
    {puzzle.error && <button type="button" className="btn" onClick={puzzle.reload}>Retry puzzle</button>}
    {!puzzle.loading && !puzzle.error && !puzzle.data && <EmptyState title="No more puzzles in this run"><button type="button" className="btn" onClick={() => void refresh()}>Show my result</button></EmptyState>}
    {!puzzle.loading && !puzzle.error && puzzle.data && <DrillBoard key={`${puzzle.data.id}:${sequence}`} fen={puzzle.data.fen} playerColor={puzzle.data.playerColor}
      header={<p className="puzzle-task">{puzzle.data.playerColor === 'WHITE' ? 'White' : 'Black'} to play. Find {puzzle.data.moveCount === 1 ? 'the move' : `${puzzle.data.moveCount} moves`}.</p>}
      onStep={(line) => practice.replyRush!(run.id,puzzle.data!.id,line)} onComplete={async (line) => {
        const answer = await practice.submitRush!(run.id,puzzle.data!.id,line);
        await refresh();
        return { correct: answer.correct,text: answer.correct ? 'Well done.' : `The answer is ${scoreLine(puzzle.data!.fen,answer.solutionSan)}.` };
      }} onNext={() => setSequence((n) => n + 1)} nextLabel="Next puzzle" />}
  </Screen>;
}
