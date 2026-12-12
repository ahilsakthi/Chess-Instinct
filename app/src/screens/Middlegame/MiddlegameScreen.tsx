// Middlegame Crucible: 5 Pillars (FR-MID-04), Blind Gym (FR-MID-03), GM Solitaire (FR-MID-02), Only-Move (FR-MID-05),
// Pawn-structure playbooks (FR-MID-01), Chaos Arena (FR-MID-06), weekly check (FR-MID-07).
import { useState } from 'react';
import { useAsync } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { useStartGame } from '../../ui/useStartGame';
import type { MiddlegameKind } from '../../ui/services';
import { DrillBoard, scoreLine } from '../../components/board/DrillBoard';
import { Card, EmptyState, ErrorNote, Loading, Screen, Tabs } from '../../components/common/ui';
import { useNav } from '../../ui/stores';
import { FINISH_RULES, useItemCounter } from '../../ui/useStepCompletion';
import { ClockPressureScreen } from './ClockPressureScreen';
import { ModelGameReplay } from './ModelGameReplay';

type Tab = 'pillars' | 'blind' | 'solitaire' | 'onlymove' | 'structures' | 'chaos' | 'weekly';

export function MiddlegameScreen() {
  const initial = useNav((n) => n.params.tab) as Tab | undefined;
  const selectedExercise=useNav((n)=>n.params.exerciseId);
  const [tab, setTab] = useState<Tab>(initial ?? 'pillars');
  if ((initial as string)==='pressure') return <ClockPressureScreen />;
  return (
    <Screen title="Middlegames">
      <Tabs<Tab> label="Middlegame sections" value={tab} onChange={setTab} tabs={[
        { id: 'pillars', label: 'Key skills' }, { id: 'blind', label: 'Without a board' }, { id: 'solitaire', label: 'Model games' },
        { id: 'onlymove', label: 'Only move' }, { id: 'structures', label: 'Pawn structures' }, { id: 'chaos', label: 'Unusual games' }, { id: 'weekly', label: 'Weekly test' },
      ]} />
      {tab === 'pillars' && <Pillars />}
      {tab === 'blind' && <BlindGym />}
      {tab === 'solitaire' && <ExerciseRunner key={`solitaire:${selectedExercise??''}`} kind="SOLITAIRE" exerciseId={selectedExercise} withPlan />}
      {tab === 'onlymove' && <ExerciseRunner kind="ONLY_MOVE" />}
      {tab === 'structures' && <Structures />}
      {tab === 'chaos' && <Chaos />}
      {tab === 'weekly' && <Weekly />}
    </Screen>
  );
}

function Pillars() {
  const s = useServices();
  const p = useAsync(() => s.training.middlegame.pillars(), []);
  const [pillar, setPillar] = useState<string | null>(null);
  if (pillar) return <><button type="button" className="btn" onClick={() => setPillar(null)}>All skills</button><ExerciseRunner kind="PILLAR" pillar={pillar} withPlan={pillar === 'prophylaxis'} /></>;
  return (
    <>
      {p.loading && <Loading />}
      <ErrorNote error={p.error} />
      {p.data?.map((x) => (
        <Card key={x.id} title={x.name}>
          <p className="small">{x.plain}</p>
          <div className="meter"><span style={{ width: `${(100 * x.done) / Math.max(1, x.total)}%` }} /></div>
          <p className="small muted">{x.done}/{x.total} done</p>
          <button type="button" className="btn" onClick={() => setPillar(x.id)}>Start</button>
        </Card>
      ))}
    </>
  );
}

function BlindGym() {
  const s = useServices();
  const prefs = useAsync(() => s.settings.get(), []);
  const [fading, setFading] = useState<boolean | null>(null);
  const fade = fading ?? prefs.data?.fadingBoardDefault ?? false;
  return (
    <>
      <Card>
        <label className="toggle"><input type="checkbox" checked={fade} onChange={(e) => setFading(e.target.checked)} /> Fading board (the pieces vanish after 60 seconds, so you have to remember them)</label>
      </Card>
      <ExerciseRunner kind="BLIND" blind fading={fade} />
    </>
  );
}

function ExerciseRunner({ kind, pillar, blind, fading, withPlan, structure, assessment, onDone,exerciseId }: {
  kind: MiddlegameKind; pillar?: string; blind?: boolean; fading?: boolean; withPlan?: boolean; structure?: string; assessment?: boolean; onDone?(): void;exerciseId?:string;
}) {
  const s = useServices();
  const [selectedId,setSelectedId]=useState(exerciseId);
  const list = useAsync(() => s.training.middlegame.list(kind, pillar, selectedId && kind==='SOLITAIRE' ? {exerciseId:selectedId} : structure ? { structure } : undefined), [kind, pillar, structure,selectedId]);
  const [i, setI] = useState(0);
  const [plan, setPlan] = useState('');
  const [streak, setStreak] = useState(0);
  const [over, setOver] = useState(false);
  const [lost, setLost] = useState(false);
  const [t0, setT0] = useState(() => Date.now());
  // Plan step (PM-08): five answered exercises finish a Middlegame focus step.
  const answered = useItemCounter(FINISH_RULES.middlegameItems, 'FOCUS', { target: 'middlegame' });
  if (list.loading) return <Loading />;
  if (list.error || !list.data) return <><ErrorNote error={list.error}/><button type="button" className="btn" onClick={list.reload}>{selectedId?'Retry selected model game':'Retry exercises'}</button></>;
  if (assessment && i >= list.data.length && list.data.length > 0) return <Card title="Weekly test done" tone="ok"><p>All exercises finished.</p><button type="button" className="btn" onClick={onDone}>Back to weekly test</button></Card>;
  const modelStarts = kind === 'SOLITAIRE' && !selectedId ? list.data.filter((item) => item.model?.checkpoint === 1) : [];
  const browse = modelStarts.length ? modelStarts : list.data;
  const ex = selectedId ? list.data.find((item)=>item.id===selectedId) : browse[i % Math.max(1, browse.length)];
  if(selectedId && !ex)return <EmptyState title="This model game is unavailable"><p>Try loading it again, or open the available model games.</p><div className="row"><button type="button" className="btn" onClick={list.reload}>Retry selected model game</button><button type="button" className="btn" onClick={()=>{setSelectedId(undefined);setI(0);}}>Browse model games</button></div></EmptyState>;
  if (!ex) return <EmptyState title="Nothing here yet"><p>{kind === 'SOLITAIRE' ? 'The model games come with the app\'s lesson pack.' : 'The exercises come with the app\'s lesson pack.'}</p></EmptyState>;
  if (over) return <Card title="Run over" tone="warn"><p>You found the only move {streak} times in a row.</p><button type="button" className="btn" onClick={() => { setOver(false); setStreak(0); }}>Try again</button></Card>;
  if (kind === 'SOLITAIRE' && ex.model) return <>
    {modelStarts.length > 1 && <label className="field">Model game<select value={ex.id} onChange={(e) => setI(modelStarts.findIndex((item) => item.id === e.target.value))}>
      {modelStarts.map((item) => <option key={item.id} value={item.id}>{item.model!.gameTitle}</option>)}
    </select></label>}
    <ModelGameReplay key={`${ex.id}:${selectedId ?? 'browse'}:${i}`} exercise={ex} model={ex.model} onScored={answered}
      onNext={(id) => { setSelectedId(id ?? undefined); if (!id) setI((current) => current + 1); }} />
  </>;
  const multi = (ex.requiredMoves ?? 1) > 1;
  const announced = ex.announcedSan ?? [];
  const solveFen = ex.solveFen ?? ex.fen;
  const grade = async (line: string[]) => {
    const r = await s.training.middlegame.submit(ex.id, { uciLine: line, plan: withPlan && plan.trim() ? plan : undefined, blind: !!blind, fading: !!fading, timeMs: Date.now() - t0, assessment: !!assessment });
    answered();
    if (kind === 'ONLY_MOVE') { if (r.correct) setStreak((n) => n + 1); else setLost(true); }
    const sol = r.solutionSan?.length ? r.solutionSan.join(' ') : r.expectedSan;
    return { correct: r.correct, text: `${r.correct ? '' : `Answer: ${sol}. `}${r.explanation}` };
  };
  const view = blind && announced.length ? { fen: ex.fen, answerFen: solveFen } : { fen: solveFen };
  return (
    <DrillBoard key={`${ex.id}-${i}`} {...view} playerColor={ex.playerColor} blind={blind} fading={fading}
      header={(
        <div>
          <h3>{ex.title}</h3>
          <p className="small">{ex.prompt}</p>
          {blind && announced.length > 0 && <p className="small" aria-label="Announced moves">Moves to imagine: {scoreLine(ex.fen, announced)}</p>}
          {ex.difficulty && <p className="small muted">Level {ex.difficulty}{ex.structure ? ` · ${ex.structure.replace(/_/g, ' ').toLowerCase()}` : ''}{multi ? ` · give ${ex.requiredMoves} moves` : ''}</p>}
          {kind === 'ONLY_MOVE' && <p className="small muted">{streak === 0 ? 'No right answers yet' : `${streak} right in a row`} · only one move keeps the game alive</p>}
          {withPlan && <label className="field">Your plan, in one sentence<input value={plan} onChange={(e) => setPlan(e.target.value)} placeholder="e.g. Pressure e5, then castle" /></label>}
        </div>
      )}
      guidance={<>
        <p className="guidance-state">{kind === 'ONLY_MOVE' ? 'Find the one move that keeps the game alive.'
          : kind === 'BLIND' ? 'Work it out in your head, then type the moves.'
          : 'Play the move you would play in a game.'}</p>
        <p className="guidance-watch">{blind ? 'The pieces fade after a minute. Say the moves to yourself.' : 'Take your time. Nothing here is timed.'}</p>
      </>}
      {...(multi
        ? { onStep: (line: string[]) => s.training.middlegame.reply(ex.id, line), onComplete: grade }
        : { onAnswer: (uci: string) => grade([uci]) })}
      onNext={() => { setPlan('');if(selectedId){setSelectedId(undefined);setI(0);}else setI(i+1);setT0(Date.now()); if (lost) { setLost(false); setOver(true); } }} nextLabel={kind==='SOLITAIRE'?'Next model position':'Next'} />
  );
}

function Structures() {
  const s = useServices();
  const books = useAsync(() => s.training.middlegame.playbooks(), []);
  const [open, setOpen] = useState<string | null>(null);
  const [drill, setDrill] = useState<string | null>(null);
  if (drill !== null) return <><button type="button" className="btn" onClick={() => setDrill(null)}>All structures</button><ExerciseRunner kind="STRUCTURE" structure={drill || undefined} /></>;
  return (
    <>
      <Card title="12 core pawn structures">
        <p className="small muted">A structure is the shape your pawns make. It decides where your pieces belong.</p>
        <button type="button" className="btn" onClick={() => setDrill('')}>Practise all structures</button>
      </Card>
      {books.loading && <Loading />}
      <ErrorNote error={books.error} />
      {books.data?.map((b) => (
        <Card key={b.id} title={b.title}>
          <p className="small">{b.summary}</p>
          {open === b.id && (
            <div className="small">
              <strong>White&apos;s plans</strong><ul>{b.plansWhite.map((x) => <li key={x}>{x}</li>)}</ul>
              <strong>Black&apos;s plans</strong><ul>{b.plansBlack.map((x) => <li key={x}>{x}</li>)}</ul>
            </div>
          )}
          <div className="row">
            <button type="button" className="btn btn-small" onClick={() => setOpen(open === b.id ? null : b.id)}>{open === b.id ? 'Hide plans' : 'Show plans'}</button>
            <button type="button" className="btn btn-small" onClick={() => setDrill(b.structure)}>Practise</button>
          </div>
        </Card>
      ))}
    </>
  );
}

function Chaos() {
  const s = useServices();
  const list = useAsync(() => s.training.middlegame.list('CHAOS'), []);
  const { start, error, busy } = useStartGame();
  const go = useNav((n) => n.go);
  return (
    <Card title="Unusual material">
      {list.loading && <Loading />}
      <ErrorNote error={list.error} />
      {list.data?.length === 0 && (
        <EmptyState title="No games like that yet">
          <p>Games with an unusual opening show up here as you play.</p>
          <button type="button" className="btn" onClick={() => go('train')}>Back to Train</button>
        </EmptyState>
      )}
      {list.data?.map((p) => (
        <button key={p.id} type="button" className="btn btn-block" disabled={busy}
          onClick={() => void start({ mode: 'CHAOS', engineProfile: 'LADDER_CLUB_PLUS', playerColor: p.playerColor, timeControl: { initialSec: 900, incrementSec: 10, preset: '15+10' }, startingFen: p.solveFen ?? p.fen })}>
          {p.title}
        </button>
      ))}
      <ErrorNote error={error} />
    </Card>
  );
}

function Weekly() {
  const s = useServices();
  const a = useAsync(() => s.training.middlegame.weeklyAssessment(), []);
  const [running, setRunning] = useState(false);
  if (running) return <ExerciseRunner kind="ASSESSMENT" assessment onDone={() => { setRunning(false); a.reload(); }} />;
  return (
    <Card title="Weekly test">
      {a.data && (
        <p className="small">Last 7 days: {a.data.attempts} exercises · pass rate {a.data.passRate === null ? '—' : `${Math.round(a.data.passRate * 100)}%`}
          {a.data.weakestPillar && <> · weakest: {a.data.weakestPillar.replace(/_/g, ' ').toLowerCase()}</>}{a.data.needsWork && <> · <strong>extra middlegame work planned</strong></>}</p>
      )}
      <ErrorNote error={a.error} />
      <button type="button" className="btn btn-primary" onClick={() => setRunning(true)}>Start this week&apos;s test</button>
    </Card>
  );
}
