import { sanLineToUci } from '../../ui/chess';
import { puzzleReply, correctPuzzleAnswer } from '../../domain/practice';
import { useEffect, useState } from 'react';
import { DrillBoard, scoreLine } from '../../components/board/DrillBoard';
import { Card, EmptyState, ErrorNote, Loading, Screen } from '../../components/common/ui';
import { errorText, useAsync } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import type { AppServices } from '../../ui/services';
import type { PracticeOptions, PracticeTheme, PracticeSession, SurvivalState,PracticeRushSession } from '../../domain/practice';
import { RushSetup,RushSession } from './PuzzleRush';
import { MissedPuzzlePractice } from './MissedPuzzlePractice';

type Practice = NonNullable<AppServices['practice']>;
type Choice = PracticeOptions & { daily?: boolean };

export function PracticeScreen({ onAdvanced }: { onAdvanced?(): void } = {}) {
  const services=useServices(), { practice } = services;
  const go=useNav((n)=>n.go);
  const params = useNav((n) => n.params);
  const [choice, setChoice] = useState<Choice | null>(params.tab === 'daily' ? { daily: true } : params.tab === 'mistakes' ? { mistakesOnly: true, sourceGameId: params.gameId } : params.tab === 'review' ? { dueOnly: true } : params.theme ? { theme: params.theme as PracticeTheme } : params.area ? { area: params.area } : null);
  const [session, setSession] = useState<PracticeSession | null>(null);
  const [survival, setSurvival] = useState<SurvivalState | null>(null);
  const [rush,setRush] = useState<PracticeRushSession | null>(null);
  const [missed,setMissed]=useState(false);
  const [lastFilters,setLastFilters] = useState<Choice>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = useAsync(async () => practice ? { themes: await practice.themes(), due: await practice.due(), mistakes: await practice.mistakes(), customs: await practice.customs(), mates: await practice.checkmates() } : null, [practice, choice]);
  if (!practice) return <Screen title="Puzzles"><ErrorNote error="Practice could not open. Try opening the app again." /></Screen>;
  const start = async (minutes: 5 | 10 | 20) => {
    setBusy(true); setError(null);
    try { const created = await practice.startTimed(minutes); setSession(created); setChoice({ sessionId: created.id }); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const leave = () => { setChoice(null); setSession(null); setSurvival(null); };
  if (rush) return <RushSession practice={practice} initial={rush} onExit={() => setRush(null)} />;
  if (missed && services.training.tactics.failedReview) return <Screen title="Missed puzzles" actions={<button type="button" className="btn btn-small" onClick={()=>setMissed(false)}>All puzzles</button>}><MissedPuzzlePractice review={services.training.tactics.failedReview} onGoSolve={()=>setMissed(false)} /></Screen>;
  if (choice) return <PuzzleSession practice={practice} choice={choice} session={session} survival={survival} onBack={leave} />;
  // Review cards and themes can move a pressed control under the player's finger.
  // Wait for the initial layout, keeping the previous choices during refresh.
  if (!data.data && data.loading) return <Screen title="Puzzles"><Loading /></Screen>;
  return <Screen title="Puzzles">
    <ErrorNote error={data.error ?? error} />
    {data.error && <button type="button" className="btn" onClick={data.reload}>Try again</button>}
    {!!data.data?.due.length && <Card title={`Review these: ${data.data.due.length}`}><button type="button" className="btn btn-primary" onClick={() => setChoice({ dueOnly: true })}>Review puzzles</button></Card>}
    {!!data.data?.mistakes.length && <Card title={`Your game mistakes: ${data.data.mistakes.length}`}><button type="button" className="btn" onClick={() => setChoice({ mistakesOnly: true })}>Practise your mistakes</button></Card>}
    <Card title="Missed puzzles"><p className="small muted">Come back to any puzzle you missed, whenever you like.</p><button type="button" className="btn" onClick={()=>{if(services.training.tactics.failedReview)setMissed(true);else go('tactics',{tab:'failed'});}}>Practise missed puzzles</button></Card>
    <h2>Choose a theme</h2>
    <div className="choice-list">{data.data?.themes.map((theme) => <button type="button" className="big-card" key={theme.theme} onClick={() => setChoice({ theme: theme.theme })}>
      <span className="big-card-text"><strong>{theme.name}</strong><span className="small muted">{theme.done} of {theme.total} done</span>
        {theme.ratedAttempts > 0 && typeof theme.rating === 'number' && Number.isFinite(theme.rating) && <span className="small muted">Theme rating: {theme.rating}</span>}
      </span>
    </button>)}</div>
    {data.data?.themes.length === 0 && <EmptyState title="No puzzles ready"><p>Try reopening the app to load the bundled puzzles.</p></EmptyState>}
    {data.data && <PracticeFilters themes={data.data.themes} initial={lastFilters} onStart={(filters) => { setLastFilters(filters); setChoice(filters); }} />}
    <RushSetup practice={practice} onStart={setRush} />
    <Card title="Timed practice"><p>A short burst of puzzles. Choose how long.</p><div className="row">{([5, 10, 20] as const).map((minutes) => <button type="button" className="btn" key={minutes} disabled={busy} onClick={() => void start(minutes)}>{minutes} minutes</button>)}</div></Card>
    <details className="options"><summary>More practice</summary><div className="options-body">
      <Card title="Puzzle survival"><p>Harder each round. One miss ends the run.</p><button type="button" className="btn" disabled={busy} onClick={() => {
        setBusy(true); setError(null); void practice.startSurvival().then((r) => { setSurvival(r); setChoice({ survivalId: r.id }); }, (e: unknown) => setError(errorText(e))).finally(() => setBusy(false));
      }}>Start survival</button></Card>
      <Card title="Finish with mate"><div className="choice-list">{data.data?.mates.map((m) => <button type="button" className="btn" key={m.moves} disabled={m.total === 0} onClick={() => setChoice({ mateIn: m.moves as 1 | 2 | 3 | 4 | 5 })}>Mate in {m.moves} · {m.done} of {m.total} done</button>)}</div></Card>
      <Card title="Your own exercises"><p className="small muted">Make an exercise from a saved analysis position.</p><button type="button" className="btn" disabled={!data.data?.customs.length} onClick={() => setChoice({ customOnly: true })}>Practise custom puzzles ({data.data?.customs.length ?? 0})</button></Card>
      {onAdvanced && <button type="button" className="btn" onClick={onAdvanced}>Repeat rounds and other drills</button>}
    </div></details>
  </Screen>;
}

function PracticeFilters({ themes,onStart,initial }: { themes: { theme: PracticeTheme; name: string }[]; onStart(choice: Choice): void; initial: Choice }) {
  const [theme,setTheme] = useState(initial.theme ?? ''), [minimum,setMinimum] = useState(initial.minRating === undefined ? '' : String(initial.minRating)), [maximum,setMaximum] = useState(initial.maxRating === undefined ? '' : String(initial.maxRating));
  const [shortest,setShortest] = useState(initial.minMoves === undefined ? '' : String(initial.minMoves)), [longest,setLongest] = useState(initial.maxMoves === undefined ? '' : String(initial.maxMoves)), [error,setError] = useState<string | null>(null);
  return <details className="options"><summary>Choose puzzle filters</summary><form noValidate onSubmit={(e) => {
    e.preventDefault(); setError(null);
    try {
      const number = (text: string,min: number,label: string) => {
        if (!text.trim()) return undefined;
        const value = Number(text);
        if (!Number.isSafeInteger(value) || value < min) throw new Error(`${label} must be a whole number of ${min} or more.`);
        return value;
      };
      const minRating = number(minimum,0,'Rating'), maxRating = number(maximum,0,'Rating');
      const minMoves = number(shortest,1,'Solution length'), maxMoves = number(longest,1,'Solution length');
      if (minRating !== undefined && maxRating !== undefined && minRating > maxRating) throw new Error('The rating from must be no higher than the rating to.');
      if (minMoves !== undefined && maxMoves !== undefined && minMoves > maxMoves) throw new Error('The moves from must be no higher than the moves to.');
      onStart({ ...(theme ? { theme: theme as PracticeTheme } : {}),...(minRating === undefined ? {} : { minRating }),...(maxRating === undefined ? {} : { maxRating }),...(minMoves === undefined ? {} : { minMoves }),...(maxMoves === undefined ? {} : { maxMoves }) });
    } catch (e) { setError(errorText(e)); }
  }}>
    <label className="field">Puzzle theme<select value={theme} onChange={(e) => setTheme(e.target.value)}><option value="">Any theme</option>{themes.map((t) => <option key={t.theme} value={t.theme}>{t.name}</option>)}</select></label>
    <p className="small muted">Blank rating uses your level. Length counts only your moves.</p>
    <div className="row"><label className="field">Rating from<input type="number" min={0} step={1} value={minimum} onChange={(e) => setMinimum(e.target.value)} /></label><label className="field">Rating to<input type="number" min={0} step={1} value={maximum} onChange={(e) => setMaximum(e.target.value)} /></label></div>
    <div className="row"><label className="field">Your moves from<input type="number" min={1} step={1} value={shortest} onChange={(e) => setShortest(e.target.value)} /></label><label className="field">Your moves to<input type="number" min={1} step={1} value={longest} onChange={(e) => setLongest(e.target.value)} /></label></div>
    <ErrorNote error={error} /><button type="submit" className="btn btn-primary">Practise with these filters</button>
  </form></details>;
}

function PuzzleSession({ practice, choice, session, survival, onBack }: { practice: Practice; choice: Choice; session: PracticeSession | null; survival: SurvivalState | null; onBack(): void }) {
  const [n, setN] = useState(0);
  const [timed, setTimed] = useState(session);
  const [timerError, setTimerError] = useState<string | null>(null);
  const [run, setRun] = useState(survival);
  const puzzle = useAsync(() => choice.daily ? practice.daily() : practice.next(choice), [choice, n]);
  useEffect(() => {
    if (!choice.sessionId || timed?.ended) return;
    let alive = true;
    const refresh = () => { void practice.timed(choice.sessionId!).then((s) => { if (alive) { setTimed(s); setTimerError(null); } }, (e: unknown) => { if (alive) setTimerError(errorText(e)); }); };
    refresh();
    const t = setInterval(refresh, 500);
    return () => { alive = false; clearInterval(t); };
  }, [practice, choice.sessionId, timed?.ended]);
  useEffect(() => {
    if (!choice.survivalId || run?.active === false) return;
    let alive = true;
    const refresh = () => { void practice.survival(choice.survivalId!).then((r) => { if (alive) { setRun(r); setTimerError(null); } }, (e: unknown) => { if (alive) setTimerError(errorText(e)); }); };
    refresh(); const t = setInterval(refresh, 500);
    return () => { alive = false; clearInterval(t); };
  }, [practice, choice.survivalId, run?.active]);
  const back = <button type="button" className="btn" onClick={onBack}>All puzzles</button>;
  const filtered = choice.minRating !== undefined || choice.maxRating !== undefined || choice.minMoves !== undefined || choice.maxMoves !== undefined;
  if (run && !run.active) return <Screen title="Survival finished" actions={back}><Card><p>{run.solved} solved · {run.score} points</p><p>{run.endReason ?? 'Well done. Try another run when you are ready.'}</p><button type="button" className="btn btn-primary" onClick={onBack}>Done</button></Card></Screen>;
  if (timed?.ended) return <Screen title="Practice finished" actions={back}><Card>
    <p>{timed.attempted} tried · {timed.solved} solved · {timed.score} points</p>
    <p>Rating change: {timed.ratingChange > 0 ? '+' : ''}{timed.ratingChange}</p>
    <button type="button" className="btn btn-primary" onClick={onBack}>Done</button>
  </Card></Screen>;
  const secondsLeft = Math.ceil((timed?.remainingMs ?? 0) / 1000);
  return <Screen title={choice.daily ? 'Daily puzzle' : choice.dueOnly ? 'Review puzzles' : 'Solve a puzzle'} actions={back}>
    {timed && <p role="timer">{Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')} left · {timed.score} points · {timed.solved} solved</p>}
    {run?.active && <p className="small muted">{run.solved} solved · {run.score} points · next puzzle about {run.targetRating}</p>}
    <ErrorNote error={timerError} />
    {puzzle.loading && <Loading />}
    <ErrorNote error={puzzle.error} />
    {puzzle.error && <button type="button" className="btn" onClick={puzzle.reload}>Try again</button>}
    {!puzzle.loading && !puzzle.error && !puzzle.data && <EmptyState title={filtered ? 'Nothing matches these filters' : 'All done for now'}><p>{filtered ? 'Try a wider rating range or a different solution length.' : 'No puzzle is due here right now.'}</p><button type="button" className="btn btn-primary" onClick={onBack}>{filtered ? 'Change filters' : 'All puzzles'}</button></EmptyState>}
    {!puzzle.loading && puzzle.data && <Puzzle key={`${puzzle.data.id}:${n}`} puzzle={puzzle.data} practice={practice} onNext={choice.daily ? onBack : () => setN((i) => i + 1)} daily={choice.daily} allowRetry={!choice.sessionId && !choice.survivalId} />}
  </Screen>;
}

function Puzzle({ puzzle: p, practice, onNext, daily, allowRetry }: { allowRetry: boolean; puzzle: Awaited<ReturnType<Practice['daily']>>; practice: Practice; onNext(): void; daily?: boolean }) {
  const [hint, setHint] = useState<{ level: number; text: string; costPct: number } | null>(null);
  const [hintBusy, setHintBusy] = useState(false);
  const [hintError, setHintError] = useState<string | null>(null);
  const [answered, setAnswered] = useState(false);
  const getHint = async () => {
    setHintBusy(true); setHintError(null);
    try { setHint(await practice.hint(p.id)); } catch (e) { setHintError(errorText(e)); } finally { setHintBusy(false); }
  };
  const [retry, setRetry] = useState<{ solutionUci: string[]; attempt: number } | null>(null);
  const retryAction = (solutionUci: string[]) => <button type="button" className="btn btn-small"
    onClick={() => setRetry({ solutionUci, attempt: (retry?.attempt ?? 0) + 1 })}>Try again</button>;
  // After grading, replay the revealed line locally. Never submit a second result.
  if (retry) {
    const target = { fen: p.fen, solutionUci: retry.solutionUci };
    return <DrillBoard key={retry.attempt} fen={p.fen} playerColor={p.playerColor}
      header={<p className="small muted">Unrated retry</p>}
      onStep={async line => puzzleReply(target, line)}
      onComplete={async line => {
        const correct = correctPuzzleAnswer(target, line);
        return { correct, text: correct ? null : retryAction(target.solutionUci) };
      }} onNext={onNext} nextLabel={daily ? 'Done' : 'Next puzzle'} />;
  }
  if (daily && p.dailyResult) return <Card>
    <p>{p.dailyResult.correct ? 'Solved today' : 'Tried today'} · {p.dailyResult.points} points</p>
    <p>Answer: {scoreLine(p.fen, p.dailyResult.solutionSan)}</p>
    <p className="small muted">New puzzle tomorrow.</p>
  </Card>;
  return <DrillBoard fen={p.fen} playerColor={p.playerColor}
    header={<><p className="puzzle-task">{p.playerColor === 'WHITE' ? 'You are White.' : 'You are Black.'} Find {p.moveCount === 1 ? 'the best move' : `${p.moveCount} moves`}.</p>
      <p className="small muted">Puzzle rating {p.rating}</p>
      {!answered && <button type="button" className="btn btn-small" disabled={hintBusy || hint?.level === 3} onClick={() => void getHint()}>{hint?.level === 3 ? 'All hints shown' : hintBusy ? 'Opening hint…' : `Hint${hint ? ` ${hint.level + 1}` : ''}`}</button>}
      {hint && <div role="status"><p>{hint.text}</p><p className="small muted">{hint.costPct}% of the puzzle points used.</p></div>}<ErrorNote error={hintError} /></>}
    onStep={(line) => practice.reply(p.id, line)}
    onComplete={async (line) => {
      const result = await practice.submit(p.id, line);
      setAnswered(true);
      const moves = !result.correct && allowRetry ? sanLineToUci(p.fen, result.solutionSan) : [];
      return { correct: result.correct, text: <>{result.correct ? 'Well done.' : `The answer is ${scoreLine(p.fen, result.solutionSan)}.`} {result.points} points · rating {result.ratingAfter}{result.graduated ? ' · This review is finished.' : ''}
        {moves.length > 0 && moves.length === result.solutionSan.length && retryAction(moves)}
        {p.playedSan && <span className="small block">You played <strong>{p.playedSan}</strong> in the game.</span>}
        {p.reflection && <span className="small block"><strong>Your note</strong> {p.reflection}</span>}</> };
    }} onNext={onNext} nextLabel={daily ? 'Done' : 'Next puzzle'} />;
}
