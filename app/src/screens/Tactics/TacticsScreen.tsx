// Tactics: rated ladder (FR-TAC-01), Woodpecker cycles & cooldown (FR-TAC-03), Mistake Journal (FR-COACH-04/05, FR-TAC-06),
// 15-minute warm-up (FR-TAC-05), permanent failed set.
import { useEffect, useState } from 'react';
import { errorText, useAsync, useNow, usePuzzlePack } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { DrillBoard, scoreLine } from '../../components/board/DrillBoard';
import { Card, EmptyState, ErrorNote, Loading, Screen, Stat, Tabs } from '../../components/common/ui';
import { useNav } from '../../ui/stores';
import { PuzzlePackBanner } from '../../components/common/PuzzlePackBanner';
import { FINISH_RULES, useItemCounter } from '../../ui/useStepCompletion';
import { PracticeScreen } from './PracticeScreen';
import { GRADUATION_SOLVES } from '../../domain/journal';
import { MissedPuzzlePractice } from './MissedPuzzlePractice';
import { OptionalPacks } from './OptionalPacks';
import { WoodpeckerHistory } from './WoodpeckerHistory';

type Tab = 'ladder' | 'warmup' | 'woodpecker' | 'journal' | 'failed';

export function TacticsScreen() {
  const s = useServices();
  const initial = useNav((n) => n.params.tab);
  const [advanced, setAdvanced] = useState(false);
  return s.practice && !advanced && !['woodpecker', 'warmup', 'journal', 'failed'].includes(initial ?? '') ? <PracticeScreen onAdvanced={() => setAdvanced(true)} /> : <LegacyTacticsScreen />;
}

function LegacyTacticsScreen() {
  const s=useServices();
  const initial = useNav((n) => n.params.tab) as Tab | undefined;
  const [tab, setTab] = useState<Tab>(initial ?? 'ladder');
  const pack = usePuzzlePack();
  // While the first-run import runs the puzzle sections have nothing to show yet; the banner explains why (C-3).
  const needsPuzzles = tab !== 'journal' && !(tab==='failed' && s.training.tactics.failedReview);
  const preparing = pack.status === 'IMPORTING';
  return (
    <Screen title="Puzzles">
      <Tabs<Tab> label="Tactics sections" value={tab} onChange={setTab} tabs={[
        { id: 'ladder', label: 'Solve' }, { id: 'warmup', label: 'Warm-up' }, { id: 'woodpecker', label: 'Repeat rounds' },
        { id: 'journal', label: 'My mistakes' }, { id: 'failed', label: 'Missed puzzles' },
      ]} />
      {needsPuzzles && <PuzzlePackBanner />}
      {!(needsPuzzles && preparing) && (
        <>
          {tab === 'ladder' && <PuzzleRunner key={pack.status} mode="LADDER" noPack={pack.status === 'NO_PACK'} />}
          {tab === 'warmup' && <WarmUp key={pack.status} noPack={pack.status === 'NO_PACK'} />}
          {tab === 'woodpecker' && <Woodpecker />}
          {tab === 'journal' && <Journal />}
          {tab === 'failed' && (s.training.tactics.failedReview ? <MissedPuzzlePractice review={s.training.tactics.failedReview} onGoSolve={()=>setTab('ladder')} /> : <PuzzleRunner key={pack.status} mode="FAILED" noPack={pack.status === 'NO_PACK'} onGoSolve={() => setTab('ladder')} />)}
        </>
      )}
    </Screen>
  );
}

function PuzzleRunner({ mode, noPack = false, onSubmitted, onEmpty, onGoSolve, warmupLeft, onWarmupStart }: { mode: 'LADDER' | 'WARMUP' | 'FAILED' | 'ROUND'; noPack?: boolean; onSubmitted?(): void; onEmpty?(): void; onGoSolve?(): void; warmupLeft?: number; onWarmupStart?(ms: number): void }) {
  const s = useServices();
  const [n, setN] = useState(0);
  const pz = useAsync(() => mode === 'WARMUP' && n === 0
    ? s.training.tactics.nextPuzzle(mode, { startWarmup: true })
    : s.training.tactics.nextPuzzle(mode), [mode, n]);
  useEffect(() => {
    if (pz.data?.warmupElapsedMs !== undefined) onWarmupStart?.(Date.now() - pz.data.warmupElapsedMs);
  }, [pz.data, onWarmupStart]);
  const rating = useAsync(() => s.training.tactics.rating(), []);
  const [t0, setT0] = useState(() => Date.now());
  // A plan can assign Repeat rounds for its warm-up. An ordinary round still counts towards a Tactics focus step.
  const params = useNav((n) => n.params);
  const warm = mode === 'WARMUP' || mode === 'ROUND' && params.step === 'WARMUP' && params.tab === 'woodpecker';
  const step = warm ? 'WARMUP' : 'FOCUS';
  const planned = Number(params.step === step ? params.targetCount : undefined);
  const target = Number.isInteger(planned) && planned > 0 && planned <= 800 ? planned : warm ? FINISH_RULES.warmupPuzzles : FINISH_RULES.tacticsItems;
  const answered = useItemCounter(target, step, { target: 'tactics' });
  // A finished Repeat-rounds cycle has no next puzzle: tell the parent so it can show the cooldown / next round.
  useEffect(() => { if (!pz.loading && !pz.data && !pz.error && mode === 'ROUND') onEmpty?.(); }, [pz.loading, pz.data, pz.error, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  if (pz.loading) return <Loading />;
  if (mode === 'WARMUP' && !pz.data && !pz.error) return (
    <Card title={n ? 'Warm-up done' : 'No warm-up puzzles yet'}>
      <button type="button" className="btn" onClick={onEmpty}>{n ? 'Start another warm-up' : 'Retry warm-up'}</button>
    </Card>
  );
  if (!pz.data) return pz.error ? <><ErrorNote error={pz.error} /><button type="button" className="btn" onClick={pz.reload}>Retry puzzle</button></> : (
    <EmptyState title={mode === 'FAILED' ? 'Nothing to redo yet' : noPack ? 'Puzzles are not ready' : 'No puzzles yet'}>
      <p>{mode === 'FAILED' ? 'Puzzles missed in a game or a lesson land here, ready to try again.'
        : noPack ? 'No puzzles are available in this mode yet.'
        : 'Try again in a moment.'}</p>
      {onGoSolve && <button type="button" className="btn btn-primary" onClick={onGoSolve}>Solve a puzzle</button>}
    </EmptyState>
  );
  const p = pz.data;
  if (warmupLeft === 0) return <Card title="Warm-up done" tone="ok"><p>15 minutes completed.</p><button type="button" className="btn" onClick={onEmpty}>Start another warm-up</button></Card>;
  const attempt = p.attemptId ? { attemptId: p.attemptId, mode } : undefined;
  const mate = p.themes.some((t) => /mate/i.test(t));
  return (
    <DrillBoard key={p.attemptId ?? p.id + n} fen={p.fen} playerColor={p.playerColor} blind={p.blind}
      header={<>
        {warmupLeft !== undefined && <p className="small muted" role="timer">{Math.floor(warmupLeft / 60000)}:{String(Math.floor((warmupLeft % 60000) / 1000)).padStart(2, '0')} left</p>}
        <p className="puzzle-task">{p.playerColor === 'WHITE' ? 'You are White.' : 'You are Black.'}{' '}
          {p.moves && p.moves > 1 ? `Find ${p.moves} moves. The replies play themselves.` : mate ? `Mate them in ${p.moves ?? 1} move.` : 'Find the best move.'}</p>
        <p className="small muted puzzle-meta">Puzzle {p.rating} · you are {rating.data ?? '—'}</p>
        {p.blind && <p className="small muted">The starting board stays fixed. Type the whole line.</p>}
      </>}
      guidance={<p className="guidance-state">Work out the whole line. Your first answer counts.</p>}
      onStep={(line) => s.training.tactics.reply(p.id, line, { silent: !!p.blind, ...(attempt ? { attempt } : {}) })}
      onComplete={async (line) => {
        const elapsed = Date.now() - t0;
        const r = attempt ? await s.training.tactics.submit(p.id, line, elapsed, attempt) : await s.training.tactics.submit(p.id, line, elapsed);
        if (r.newRating) rating.setData(r.newRating);
        answered();
        const score = scoreLine(p.fen, r.solutionSan);
        if (r.correct && p.blind) return { correct: true, text: `A solution is ${score}.` };
        if (r.correct) return { correct: true, text: `Yes. ${r.solutionSan[0]} ${mate ? 'is mate' : 'is the move'}.` };
        return { correct: false, text: `Not that one. The answer is ${score}.` };
      }}
      onNext={() => { setN(n + 1); setT0(Date.now()); onSubmitted?.(); }} nextLabel="Next puzzle" />
  );
}

function WarmUp({ noPack = false }: { noPack?: boolean }) {
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [run, setRun] = useState(0);
  const now = useNow(startedAt !== null, 1000);
  if (startedAt === null) {
    return <Card title="15-minute warm-up"><button type="button" className="btn btn-primary" onClick={() => setStartedAt(Date.now())}>Start warm-up</button></Card>;
  }
  const left = Math.max(0, 15 * 60_000 - Math.max(0, now - startedAt));
  return <PuzzleRunner key={run} mode="WARMUP" noPack={noPack} warmupLeft={left} onWarmupStart={setStartedAt}
    onEmpty={() => { setStartedAt(Date.now()); setRun(run + 1); }} />;
}

function Woodpecker() {
  const s = useServices();
  const st = useAsync(() => s.training.woodpecker.state(), []);
  const history = useAsync(() => s.training.woodpecker.history?.() ?? Promise.resolve([]), []);
  const [size, setSize] = useState(300);
  const [error, setError] = useState<string | null>(null);
  const [busy,setBusy]=useState(false);
  const inventory=useAsync(async()=>{
    if(!s.training.woodpecker.availableCount)return null;
    const count=await s.training.woodpecker.availableCount();
    if(!Number.isSafeInteger(count) || count<0)throw new Error('The ready puzzle count could not be read.');
    return count;
  },[]);
  const capacity=inventory.data;
  const sizeCap=Math.max(300,Math.min(800,capacity ?? 800));
  useEffect(()=>{if(typeof capacity==='number')setSize((current)=>Math.max(300,Math.min(capacity,800,current)));},[capacity]);
  const now = useNow(st.data?.status === 'COOLDOWN', 1000);
  const historyView = s.training.woodpecker.history ? <WoodpeckerHistory history={history} /> : null;
  if (!st.data) return <><Card title="Repeat rounds">
    {st.loading ? <Loading what="Loading the current round" /> : <>
      <ErrorNote error={st.error} />
      <button type="button" className="btn" onClick={st.reload}>Retry repeat rounds</button>
    </>}
  </Card>{historyView}</>;
  const w = st.data;
  const cooling = w.status !== 'ACTIVE' && !!w.cooldownUntil && Date.parse(w.cooldownUntil) > now;
  const act = async (fn: () => Promise<typeof w>) => { if(busy)return;setBusy(true);setError(null); try { st.setData(await fn()); } catch (e) { setError(errorText(e)); } finally{setBusy(false);} };
  const canCreate=!busy && !(s.training.woodpecker.availableCount && (inventory.loading || inventory.error)) && (capacity===null || capacity===undefined || capacity>=300);
  const refreshRound = () => {
    void s.training.woodpecker.state().then((next) => {
      st.setData(next);
      if (next.status !== 'ACTIVE') history.reload();
    }, st.reload);
  };
  return (
    <><Card title="Repeat rounds">
      <p className="small">Solve the same puzzles in shorter rounds: 28, 14, 7, 4, 2 and 1 day.</p>
      <div role="region" aria-label="Ready puzzles">
        {s.training.woodpecker.availableCount && inventory.loading && <Loading what="Counting ready puzzles" />}<ErrorNote error={inventory.error} />
        {inventory.error && <button type="button" className="btn" onClick={inventory.reload}>Retry puzzle count</button>}
        {typeof capacity==='number' && <p className="small muted">{capacity} puzzles are ready for this set.</p>}
        {typeof capacity==='number' && capacity<300 && <p className="small">A set needs at least 300 puzzles. Add more to create one.</p>}
        {s.training.tactics.downloadablePacks && <OptionalPacks packs={s.training.tactics.downloadablePacks} onInstalled={inventory.reload} />}
      </div>
      {w.setId ? (
        <>
          <div className="stats"><Stat label="Set size" value={w.size} /><Stat label="Round" value={w.cycle || '—'} /><Stat label="Days this round" value={w.cycle ? w.cycleDays : '—'} /><Stat label="Solved" value={`${w.solved}/${w.size}`} /></div>
          {w.locked && <p className="small muted">🔒 Puzzles stay fixed once a round starts.</p>}
          {w.status === 'ACTIVE' && w.locked ? (
            <>
              <p className="small muted">Round {w.cycle}: {w.attempted ?? 0} of {w.size} puzzles tried. A puzzle you miss goes to Missed puzzles.</p>
              {w.targetToday !== undefined && <p className="small">Today: {w.targetToday} puzzles{w.daysLeft !== undefined ? ` · ${w.daysLeft} days left` : ''}.{w.behindBy ? ` You can catch up with ${w.behindBy} extra puzzles when you have time.` : ''}</p>}
              <PuzzleRunner mode="ROUND" onSubmitted={refreshRound} onEmpty={() => { st.reload(); history.reload(); }} />
            </>
          ) : cooling ? (
            <div className="banner banner-warn" role="status">
              Next round opens {new Date(w.cooldownUntil!).toLocaleString()}.
              {w.overrideAllowed && <button type="button" className="btn btn-small" onClick={() => void act(() => s.training.woodpecker.startCycle(true))}>Start anyway (it gets logged)</button>}
            </div>
          ) : (
            <button type="button" className="btn btn-primary" onClick={() => void act(() => s.training.woodpecker.startCycle())}>{w.cycle ? `Start round ${w.cycle + 1}` : 'Start round 1'}</button>
          )}
        </>
      ) : (
        <form className="row" noValidate onSubmit={(e) => {
          e.preventDefault();if(!canCreate)return;
          const maximum=Math.min(800,capacity ?? 800);
          if(!Number.isInteger(size) || size<300 || size>maximum){setError(`Choose a whole number from 300 to ${maximum} puzzles.`);return;}
          void act(() => s.training.woodpecker.createSet(size));
        }}>
          <label className="field">How many puzzles (300–800)<input type="number" min={300} max={sizeCap} disabled={!canCreate} value={size} onChange={(e) => setSize(Number(e.target.value))} onBlur={()=>setSize((current)=>Math.min(sizeCap,Math.max(300,current)))} /></label>
          <button type="submit" className="btn btn-primary" disabled={!canCreate}>Create set</button>
        </form>
      )}
      <ErrorNote error={error} />
    </Card>{historyView}</>
  );
}

function journalProgress(streak: number): string {
  return `${Math.max(0, streak)} of ${GRADUATION_SOLVES} correct in a row.`;
}

function Journal() {
  const s = useServices();
  const due = useAsync(() => s.training.journal.due(), []);
  const [i, setI] = useState(0);
  if (due.loading) return <Loading />;
  if (due.error) return <><ErrorNote error={due.error} /><button type="button" className="btn" onClick={due.reload}>Retry mistakes</button></>;
  const items = due.data ?? [];
  const item = items[i];
  if (!item) return <Card title="My mistakes" tone="ok"><p>Nothing to redo today.</p></Card>;
  // The phase and the tag are often the same word: say it once. The clearing rule lives in the strip under the board.
  const phase = item.phase.toLowerCase();
  const theme = item.theme.trim().toLowerCase();
  const origin = theme && theme !== phase ? `From your game: ${phase}, ${theme}.` : `From your game: ${phase}.`;
  const submit = async (line: string | string[]) => {
    const result = await s.training.journal.submit(item.id, line);
    const solution = result.solutionSan?.length ? scoreLine(item.fen, result.solutionSan) : result.bestSan;
    const text = result.graduated ? 'This puzzle is mastered.' : result.correct ? journalProgress(result.streak) : `The answer was ${solution}. Your streak starts again.`;
    return { correct: result.correct, text: <>{text}
      {item.playedSan && <span className="small block">You played <strong>{item.playedSan}</strong> in the game.</span>}
      {item.reflection && <span className="small block"><strong>Your note</strong> {item.reflection}</span>}</> };
  };
  const reply = s.training.journal.reply;
  return (
    <DrillBoard key={item.id + i} fen={item.fen} playerColor={item.playerColor}
      header={<p className="small muted">{origin}{item.moves && item.moves > 1 ? ` Find ${item.moves} moves.` : ''}</p>}
      guidance={<p className="guidance-state">{journalProgress(item.streak)}</p>}
      {...(reply ? { onStep: (line: string[]) => reply(item.id, line), onComplete: submit } : { onAnswer: submit })}
      onNext={() => setI(i + 1)} />
  );
}
