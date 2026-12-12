// Opening Warfare Lab: arsenals ×4 per colour (FR-OPEN-01), SRS session (FR-OPEN-04), debrief & line-test (FR-OPEN-06),
// Novelty Lab (FR-OPEN-08, online), Scouting (FR-OPEN-09).
import { useEffect, useRef, useState } from 'react';
import type { Color } from '../../shared/types';
import { errorText, useAsync, useOnline } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { useStartGame } from '../../ui/useStartGame';
import { useNav } from '../../ui/stores';
import { FINISH_RULES, useOnceWhen, useStepCompletion } from '../../ui/useStepCompletion';
import type { ArsenalSummary, Coverage, Dossier, NoveltyJobStatus, SrsCard, StudySyncView,ScoutingDrill } from '../../ui/services';
import { DrillBoard } from '../../components/board/DrillBoard';
import { Card, EmptyState, ErrorNote, Loading, OfflineBanner, Screen, Tabs } from '../../components/common/ui';
import { BeginnerOpenings } from './BeginnerOpenings';
import { pickFile } from '../../platform/backupShare';
import { ScoutingPractice } from './ScoutingPractice';
import { FirstExposure } from './FirstExposure';
import { OpeningLineList } from './OpeningLineList';
import { RepertoireEditor } from './RepertoireEditor';
import { SaveShockLine } from './SaveShockLine';

type Tab = 'arsenals' | 'srs' | 'debrief' | 'novelty' | 'scouting';
/** One opening set the player tapped, so the drill can be scoped to it. */
interface DrillTarget { id: string; name: string; lineCount: number; lineIds?: string[] }
const ARSENAL_NAME = { CLASSICAL_PRIMARY: 'Main (Classical)', SHARP_MUST_WIN: 'Aggressive (must-win)', BULLETPROOF_SOLID: 'Safe (solid)', SURPRISE_SIDELINE: 'Surprise' } as const;
const COVERAGE_NAME: Record<Coverage, string> = { WHITE_ALL: 'all first moves', BLACK_VS_E4: 'vs 1.e4', BLACK_VS_D4_C4_NF3: 'vs 1.d4 / 1.c4 / 1.Nf3' };

export function OpeningsScreen() {
  const s = useServices();
  const [more, setMore] = useState(false);
  const target = useNav((n) => n.params.tab);
  return s.practice && !more && !target ? <BeginnerOpenings onMore={() => setMore(true)} /> : <LegacyOpeningsScreen />;
}

function LegacyOpeningsScreen() {
  const initial = useNav((n) => n.params.tab) as Tab | undefined;
  const [tab, setTab] = useState<Tab>(initial ?? 'arsenals');
  const [drill, setDrill] = useState<DrillTarget | null>(null);
  return (
    <Screen title="Openings">
      <Tabs<Tab> label="Openings sections" value={tab} onChange={(t) => { setDrill(null); setTab(t); }} tabs={[
        { id: 'arsenals', label: 'My openings' }, { id: 'srs', label: 'Practice' }, { id: 'debrief', label: 'After games' },
        { id: 'novelty', label: 'New ideas' }, { id: 'scouting', label: 'Opponent prep' },
      ]} />
      {tab === 'arsenals' && <Arsenals onDrill={(a,lineIds) => { setDrill({ id: a.id, name: a.name, lineCount: lineIds?.length ?? a.lineCount,...(lineIds ? { lineIds } : {}) }); setTab('srs'); }} />}
      {tab === 'srs' && <SrsSessionView key={`${drill?.id ?? 'all'}:${drill?.lineIds?.join(',') ?? ''}`} drill={drill} onClear={() => setDrill(null)} />}
      {tab === 'debrief' && <Debrief />}
      {tab === 'novelty' && <NoveltyLab />}
      {tab === 'scouting' && <Scouting />}
    </Screen>
  );
}

function AddLines({ arsenals, onAdded }: { arsenals: ArsenalSummary[]; onAdded(): void }) {
  const s = useServices();
  const [id, setId] = useState('');
  const [pgn, setPgn] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const target = id || arsenals[0]?.id || '';
  const add = async () => {
    setBusy(true); setError(null); setDone(null);
    try { const a = await s.training.repertoire.importPgn(target, pgn); setDone(`Added. ${a.name} now has ${a.lineCount} ${a.lineCount === 1 ? 'line' : 'lines'}.`); setPgn(''); onAdded(); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Card title="Add lines">
      {arsenals.length === 0 ? (
        <p className="muted small">Opening sets are loading. Reopen the app if they stay empty.</p>
      ) : (
      <p className="muted small">Paste PGN (chess moves as text) into a set, then open Practice.</p>
      )}
      <label className="field">Add to
        <select disabled={busy} value={target} onChange={(e) => { setId(e.target.value); setError(null); setDone(null); }}>
          {arsenals.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.color === 'WHITE' ? 'White' : 'Black'})</option>)}
        </select>
      </label>
      <label className="field">Moves (PGN text)<textarea disabled={busy} rows={4} value={pgn} onChange={(e) => { setPgn(e.target.value); setError(null); setDone(null); }} placeholder="1. e4 e5 2. Nf3 Nc6 3. Bb5" /></label>
      <button type="button" className="btn btn-primary" disabled={busy || !pgn.trim() || !target} onClick={() => void add()}>{busy ? 'Adding…' : 'Add lines'}</button>
      {done && <p className="small" role="status">{done}</p>}
      <ErrorNote error={error} />
    </Card>
  );
}

function Arsenals({ onDrill }: { onDrill(a: ArsenalSummary,lineIds?: string[]): void }) {
  const s = useServices();
  const [rev, setRev] = useState(0);
  const [editor,setEditor] = useState<ArsenalSummary | null>(null);
  const list = useAsync(() => s.training.repertoire.list(), [rev]);
  if (editor) return <RepertoireEditor arsenal={list.data?.find((a) => a.id === editor.id) ?? editor} onBack={() => setEditor(null)} onChanged={() => setRev((n) => n + 1)} />;
  if (list.loading) return <Loading />;
  const by = (c: Color) => (list.data ?? []).filter((a) => a.color === c);
  const group = (c: Color) => {
    const types = Object.keys(ARSENAL_NAME) as (keyof typeof ARSENAL_NAME)[];
    return types.map((t) => {
      const items = by(c).filter((a) => a.arsenalType === t);
      return (
        <Card key={`${c}-${t}`} title={ARSENAL_NAME[t]}>
          {items.length === 0 && <p className="muted small">No lines yet. Add moves below.</p>}
          {items.map((a) => <div key={a.id}><ArsenalRow a={a} onOpen={(a) => onDrill(a)} /><OpeningLineList arsenal={a} onPractice={(id) => onDrill(a,[id])} />
            {s.training.repertoire.tree && s.training.repertoire.addMove && s.training.repertoire.saveNote && <button type="button" className="btn btn-small" aria-label={`Edit ${a.name}`} onClick={() => setEditor(a)}>Edit opening</button>}
          </div>)}
        </Card>
      );
    });
  };
  return (
    <>
      <ErrorNote error={list.error} />
      <h2 className="section-title">White</h2>{group('WHITE')}
      <h2 className="section-title">Black</h2>{group('BLACK')}
      <AddLines arsenals={list.data ?? []} onAdded={() => setRev((n) => n + 1)} />
      <TrapAlertsCard />
      <StudySync arsenals={list.data ?? []} />
    </>
  );
}

/** FR-OPEN-11 / FR-LICH-08: two-way repertoire ↔ Lichess study sync; conflicts are shown, never overwritten silently. */
function StudySync({ arsenals }: { arsenals: ArsenalSummary[] }) {
  const s = useServices();
  const online = useOnline();
  const [arsenalId, setArsenalId] = useState('');
  const [studyId, setStudyId] = useState('');
  const [view, setView] = useState<StudySyncView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = arsenalId || arsenals[0]?.id || '';
  const run = async (fn: () => Promise<StudySyncView>) => {
    setBusy(true); setError(null);
    try { setView(await fn()); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const study = studyId.trim().replace(/^https?:\/\/lichess\.org\/study\//, '').split(/[/?#]/)[0] ?? '';
  return (
    <Card title="Copy to a Lichess study">
      <p className="small muted">Copy lines between your opening set and a Lichess study.</p>
      <OfflineBanner online={online} feature="Study sync" />
      {arsenals.length === 0 ? <p className="muted small">No openings to sync yet.</p> : (
        <>
          <label className="field">Opening set
            <select value={id} onChange={(e) => { setArsenalId(e.target.value); setView(null); }}>
              {arsenals.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.color === 'WHITE' ? 'White' : 'Black'})</option>)}
            </select>
          </label>
          <label className="field">Study link or code<input value={studyId} onChange={(e) => { setStudyId(e.target.value); setView(null); }} placeholder="https://lichess.org/study/abcd1234" /></label>
          <div className="row">
            <button type="button" className="btn" disabled={!online || !study || busy} onClick={() => void run(() => s.lichess.studies.status(id, study))}>Check</button>
            <button type="button" className="btn" disabled={!online || !study || busy || (view !== null && !view.canPush)} onClick={() => void run(() => s.lichess.studies.push(id, study, view?.state === 'CONFLICT' || view?.state === 'REMOTE_AHEAD'))}>
              {view?.state === 'CONFLICT' || view?.state === 'REMOTE_AHEAD' ? 'Send mine' : 'Send'}</button>
            <button type="button" className="btn" disabled={!online || !study || busy || (view !== null && !view.canPull)} onClick={() => void run(() => s.lichess.studies.pull(id, study, view?.state === 'CONFLICT'))}>
              {view?.state === 'CONFLICT' ? 'Bring in the Lichess lines' : 'Bring in'}</button>
          </div>
        </>
      )}
      {view && <p className={`small ${view.state === 'CONFLICT' ? 'banner banner-warn' : ''}`} role="status">{view.message}</p>}
      <ErrorNote error={error} />
    </Card>
  );
}

/** FR-OPEN-07: what your opponents threaten / which natural-looking moves are traps, for the lines in your arsenals. */
function TrapAlertsCard() {
  const s = useServices();
  const alerts = useAsync(() => s.training.openings.trapAlerts(), []);
  if (!alerts.data || alerts.data.length === 0) return <ErrorNote error={alerts.error} />;
  return (
    <Card title="Traps to know">
      <ul className="list">
        {alerts.data.map((a) => (
          <li key={a.nodeId} className="list-static">
            <strong>{a.arsenalName}</strong> · move {a.moveNumber} <code>{a.san}</code>
            <ul className="plain small">{a.alerts.map((t) => <li key={t}>⚠ {t}</li>)}</ul>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** FR-OPEN-03: model games that belong to a line (shipped GM Solitaire games), shown with the line. */
function ModelGameLinks({ nodeId }: { nodeId: string }) {
  const s = useServices();
  const go = useNav((n) => n.go);
  const games = useAsync(() => s.training.openings.modelGames(nodeId), [nodeId]);
  if(games.loading)return <p className="small muted">Loading model games…</p>;
  if(games.error)return <><ErrorNote error={games.error}/><button type="button" className="btn btn-small" onClick={games.reload}>Retry model games</button></>;
  if (!games.data || games.data.length === 0) return null;
  return (
    <p className="small" aria-label="Model games for this line">
      Model game{games.data.length === 1 ? '' : 's'}: {games.data.map((g)=><button key={`${g.exerciseId}:${g.moveNumber??0}`} type="button" className="btn btn-small" aria-label={`Open model game ${g.gameTitle??g.title}`} onClick={()=>go('middlegame',{tab:'solitaire',exerciseId:g.exerciseId})}>{g.gameTitle??g.title}{g.moveNumber?` · move ${g.moveNumber}`:''}</button>)}
    </p>
  );
}

function ArsenalRow({ a, onOpen }: { a: ArsenalSummary; onOpen(a: ArsenalSummary): void }) {
  const remembered = a.retentionPct === null ? 'You have not played this set yet.' : `You remember ${a.retentionPct}%.`;
  return (
    <button type="button" className="arsenal-row" onClick={() => onOpen(a)}
      aria-label={`Practise ${a.name}: ${a.lineCount} lines, ${a.dueCount} due today`}>
      <span className="arsenal-title"><strong>{a.name}</strong> <span className="chip-static">{COVERAGE_NAME[a.coverage]}</span></span>
      <span className="small muted">{a.lineCount} lines. {a.dueCount === 1 ? '1 is' : `${a.dueCount} are`} due today. {remembered}</span>
      <span className="meter" aria-label={remembered}><span style={{ width: `${a.retentionPct ?? 0}%` }} /></span>
      <span className="btn btn-small arsenal-go">Practise this set</span>
    </button>
  );
}

function SrsSessionView({ drill, onClear }: { drill: DrillTarget | null; onClear(): void }) {
  const s = useServices();
  const sess = useAsync(() => s.training.srs.buildSession(drill ? { repertoireId: drill.id,...(drill.lineIds ? { lineIds: drill.lineIds } : {}) } : {}), [drill?.id,drill?.lineIds?.join(',')]);
  const [queue, setQueue] = useState<SrsCard[] | null>(null);
  const [learned,setLearned] = useState(0);
  const [bridge, setBridge] = useState<{ fen: string; color: Color } | null>(null);
  const [attemptedBridge,setAttemptedBridge]=useState<string|null>(null);
  const [requeue, setRequeue] = useState(false);
  const [seq, setSeq] = useState(0);
  const { start,error:startError,busy:starting } = useStartGame();
  const reloadSession=()=>{setQueue(null);setBridge(null);setAttemptedBridge(null);sess.reload();};
  // Plan step (PM-08): the Practice session counts when it reaches "Session complete" after at least one line was drilled.
  const finish = useStepCompletion();
  const drilled = useRef(0);
  useOnceWhen(!!sess.data && (queue ?? sess.data.cards).length === 0 && drilled.current >= FINISH_RULES.openingsLines, () => void finish('FOCUS', { target: 'openings' }));
  if (sess.loading) return <Loading />;
  if (!sess.data) return <ErrorNote error={sess.error} />;
  const q = queue ?? sess.data.cards;
  const card = q[0];
  if (!card) {
    const finished = drilled.current > 0 || learned > 0;
    return (
      <Card title={!drill || finished ? 'Session complete' : `Nothing due in ${drill.name}`} tone="ok">
        <p>{learned > 0 && drilled.current === 0 ? `${learned} new ${learned === 1 ? 'move learned. It' : 'moves learned. They'} will come back for recall.` : !drill || finished
          ? 'All due lines reviewed.'
          : `${drill.name} has ${drill.lineCount} line${drill.lineCount === 1 ? '' : 's'}, and none of them are due today. They come back when they are due.`}</p>
        {bridge && <><button type="button" className="btn" disabled={starting} onClick={() => {
          if(starting)return;setAttemptedBridge(bridge.fen);void start({ mode: 'BRIDGE', engineProfile: 'LADDER_CLUB_PLUS', playerColor: bridge.color, timeControl: { initialSec: 900, incrementSec: 10, preset: '15+10' }, startingFen: bridge.fen });
        }}>Play on from the end of the line (Bridge)</button><ErrorNote error={attemptedBridge===bridge.fen?startError:null} /></>}
        {drill && <button type="button" className="btn" disabled={starting} onClick={onClear}>Practise all my sets instead</button>}
        <button type="button" className="btn" disabled={starting} onClick={reloadSession}>{!drill || finished ? 'New session' : 'Check again'}</button>
      </Card>
    );
  }
  if (card.firstTime) return <FirstExposure key={card.nodeId} card={card} onRetry={reloadSession} onLearn={async () => {
    if (!card.expectedUci) throw new Error('The opening move could not load.');
    const result = await s.training.srs.review(card.nodeId,card.expectedUci);
    if (!result.correct) throw new Error(result.explanation ?? 'The new move could not be saved. Reload the lesson.');
    if(result.offerBridgeFen)setBridge({fen:result.offerBridgeFen,color:card.playerColor});
    setLearned((n) => n + 1); setQueue(q.slice(1)); setSeq((n) => n + 1);
  }} />;
  return (
    <DrillBoard key={`${card.nodeId}-${seq}`} fen={card.fen} playerColor={card.playerColor}
      header={<>
        {drill && <p className="small muted">Practising {drill.name}.</p>}
        {card.traps && card.traps.length > 0 && (
          <div className="banner banner-warn" role="note" aria-label="Trap alert">
            <strong>Trap alert:</strong>
            <ul className="plain">{card.traps.map((t) => <li key={t}>{t}</li>)}</ul>
          </div>
        )}
        <ModelGameLinks nodeId={card.nodeId} />
        <p className="small muted">{q.length} left · surprise lines {sess.data.shockPct}% (lines you rarely see) · move {card.moveNumber}, {card.playerColor === 'WHITE' ? 'White' : 'Black'} to play</p>
      </>}
      onAnswer={async (uci) => {
        const r = await s.training.srs.review(card.nodeId, uci);
        drilled.current += 1;
        if (r.correct && r.offerBridgeFen) setBridge({ fen: r.offerBridgeFen, color: card.playerColor });
        setRequeue(r.requeued);
        return { correct: r.correct, text: <>{r.explanation ?? `Repertoire move: ${r.expectedSan}`}
          {r.shockDrillId && s.training.srs.saveShockToRepertoire && <SaveShockLine shockDrillId={r.shockDrillId} onSave={(id)=>s.training.srs.saveShockToRepertoire!(id)} />}
        </> };
      }}
      onNext={() => { setQueue(requeue ? [...q.slice(1), { ...card, firstTime: false }] : q.slice(1)); setRequeue(false); setSeq(seq + 1); }} />
  );
}

function Debrief() {
  const s = useServices();
  const d = useAsync(() => s.training.openings.debriefs(), []);
  const lt = useAsync(() => s.training.openings.lineTestOptions(), []);
  const { start, error } = useStartGame();
  return (
    <>
      <Card title="Opening debriefs">
        {d.loading && <Loading />}
        <ErrorNote error={d.error} />
        {d.error && <button type="button" className="btn" onClick={d.reload}>Retry debriefs</button>}
        <p className="small muted">Book means the moves in your opening set.</p>
        {d.data?.length === 0 && <EmptyState title="No games to go over yet"><p>Finish a game to review it here.</p></EmptyState>}
        <ul className="list">
          {d.data?.map((x) => (
            <li key={x.gameId} className="list-static">
              {x.lineTest && <span className="chip-static">Line test</span>}{' '}
              {x.lineTest?.completedLine ? 'Played the whole line correctly.' : x.deviatedBy === 'NONE' ? 'No player or opponent departure was recorded here.'
                : x.exitPly !== null ? <>Left the book at move {Math.ceil(x.exitPly / 2)}: {x.deviatedBy === 'PLAYER' ? 'you' : 'opponent'} played <strong>{x.playedSan}</strong>.</> : 'No opening departure is recorded for this game.'}
              {x.bookSan && <p className="small">{x.lineTest ? 'Move in the selected line:' : 'Current preparation:'} <strong>{x.bookSan}</strong>.</p>}
              {x.idea && <p className="small">{x.lineTest ? 'Selected-line idea:' : 'Current preparation idea:'} {x.idea}</p>}
            </li>
          ))}
        </ul>
      </Card>
      <Card title="Line test (3+2 blitz)">
        {lt.data?.length === 0 && <p className="muted small">No lines to test yet.</p>}
        <ErrorNote error={lt.error} />
        {lt.data?.map((l) => (
          <button key={l.lineId} type="button" className="btn" onClick={() => void start({ mode: 'LINE_TEST', engineProfile: 'LADDER_CLUB_PLUS', playerColor: l.playerColor, timeControl: { initialSec: 180, incrementSec: 2, preset: '3+2' }, startingFen: l.startingFen, lineTestId: l.lineId })}>
            Test: {l.name}
          </button>
        ))}
        <ErrorNote error={error} />
      </Card>
    </>
  );
}

function NoveltyLab() {
  const s = useServices();
  const online = useOnline();
  const [eco, setEco] = useState('C50');
  const [job, setJob] = useState<NoveltyJobStatus>(() => s.training.openings.noveltyStatus());
  const [error, setError] = useState<string | null>(null);
  const running = job.state === 'RUNNING';
  // M-7: the scan runs as a background job; this screen only starts it, shows progress and can cancel it.
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setJob(s.training.openings.noveltyStatus()), 1500);
    return () => clearInterval(t);
  }, [running, s]);
  const start = async () => {
    setError(null);
    try { setJob(await s.training.openings.noveltyStart(eco)); } catch (err) { setError(errorText(err)); }
  };
  const res = job.state === 'IDLE' ? null : job.lines;
  return (
    <Card title="New ideas">
      <OfflineBanner online={online} feature="The Novelty Lab" />
      <p className="small">Safe lines that win more than 60% of games at your level.</p>
      <form className="row" onSubmit={(e) => { e.preventDefault(); void start(); }}>
        <label className="field">Opening code (ECO)<input value={eco} onChange={(e) => setEco(e.target.value.toUpperCase())} /></label>
        <button type="submit" className="btn" disabled={!online || running}>{running ? 'Scanning…' : 'Scan'}</button>
        {running && <button type="button" className="btn" onClick={() => { s.training.openings.noveltyCancel(); setJob(s.training.openings.noveltyStatus()); }}>Cancel</button>}
      </form>
      {running && <p className="small muted" role="status">Looked at {job.lookups} positions · {job.found} line{job.found === 1 ? '' : 's'} found so far.</p>}
      {job.state === 'CANCELLED' && <p className="small muted" role="status">Cancelled. Lines found so far are shown below.</p>}
      {job.state === 'DONE' && !job.complete && <p className="small muted" role="status">Lookup limit reached. Showing the most promising lines checked.</p>}
      <ErrorNote error={error ?? (job.state === 'FAILED' ? job.message : null)} />
      {res && !running && (res.length === 0 ? <p className="muted">No lines passed the filters.</p> : (
        <ul className="list">{res.map((l, i) => <li key={i} className="list-static"><code>{l.sanLine.join(' ')}</code> <span className="small">eval {(l.evalCp / 100).toFixed(2)} · scores {l.scorePct}% · {l.games} games</span></li>)}</ul>
      ))}
    </Card>
  );
}

function Scouting() {
  const s = useServices();
  const online = useOnline();
  const [name, setName] = useState('');
  const [user, setUser] = useState('');
  const [pgn, setPgn] = useState('');
  const [dossier, setDossier] = useState<Dossier | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fileName,setFileName] = useState<string | null>(null);
  const [busy,setBusy] = useState(false);
  const [drills,setDrills] = useState<ScoutingDrill[] | null>(null);
  if (drills) return <ScoutingPractice drills={drills} onBack={() => setDrills(null)} />;
  return (
    <Card title="Opponent prep">
      <p className="small">Use an opponent's Lichess username, or choose their game file.</p>
      <form onSubmit={async (e) => {
        e.preventDefault(); setError(null); setDossier(null); setBusy(true);
        try { setDossier(await s.training.scouting.buildDossier({ opponentName: name || user || 'Opponent', lichessUsername: user || undefined, pgnText: pgn || undefined })); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
      }}>
        <label className="field">Opponent name<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field">Lichess username (online)<input value={user} onChange={(e) => setUser(e.target.value)} disabled={!online} /></label>
        {!online && <OfflineBanner online={online} feature="Username lookup" />}
        <label className="field">…or paste their games (PGN)<textarea rows={3} value={pgn} onChange={(e) => { setPgn(e.target.value); setFileName(null); }} /></label>
        <button type="button" className="btn" disabled={busy} onClick={() => {
          setBusy(true); setError(null);
          void pickFile(['application/x-chess-pgn','text/plain','.pgn']).then((file) => {
            if (!file) return;
            setPgn(new TextDecoder().decode(file.bytes)); setFileName(file.name ?? 'Selected PGN file'); setUser(''); setDossier(null);
          }).catch((e: unknown) => setError(errorText(e))).finally(() => setBusy(false));
        }}>Choose opponent PGN file</button>
        {fileName && <p className="small" role="status">{fileName}</p>}
        <p className="small muted">Use the opponent's exact name from the file.</p>
        <button type="submit" className="btn btn-primary" disabled={busy || !user.trim() && (!pgn.trim() || !name.trim())}>{busy ? 'Preparing…' : 'Build prep'}</button>
      </form>
      <ErrorNote error={error} />
      {dossier && (
        <div className="card card-ok">
          <h3>{dossier.opponentName}</h3>
          <ul>{dossier.summary.map((l) => <li key={l}>{l}</li>)}</ul>
          <p className="small">{dossier.drillCount} drills · about {dossier.minutes} minutes</p>
          {s.training.scouting.startDrills && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => {
            setBusy(true); setError(null);
            void s.training.scouting.startDrills!(dossier.id).then((items) => {
              if (!items.length) throw new Error('No replayable drills were found. Build the prep again.');
              setDrills(items);
            }).catch((e: unknown) => setError(errorText(e))).finally(() => setBusy(false));
          }}>{busy ? 'Starting…' : 'Start prep drills'}</button>}
        </div>
      )}
    </Card>
  );
}
