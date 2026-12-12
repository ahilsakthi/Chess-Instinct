import { useEffect, useState } from 'react';
import { IronChessboard } from '../../components/board/IronChessboard';
import { ThreatOverlay, useThreatOverlay } from '../../components/board/ThreatOverlay';
import { Card, EmptyState, ErrorNote, Loading, Screen, Tabs } from '../../components/common/ui';
import { errorText, exportNotice, useAsync } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import type { AppServices } from '../../ui/services';
import type { GameFilter, ResearchQuery, ResearchResult, StudyEvaluation, StudyNode, StudyTree } from '../../services/studyService';
import { RESEARCH_THEMES, type StrategicTheme } from '../../domain/chessResearch';
import { ANALYSIS_LAB_LIMITS, DEFAULT_ANALYSIS_LAB_SETTINGS, type AnalysisLabSettings } from '../../domain/analysisLab';
import { uciLineToSan } from '../../ui/chess';
import { exportFile } from '../../platform/backupShare';
import { SavedStudyBoard } from './SavedStudyBoard';

type Study = NonNullable<AppServices['study']>;
type Section = 'saved' | 'collections' | 'explore';

export function ResearchScreen() {
  const { study } = useServices();
  const params = useNav((n) => n.params);
  const go = useNav((n) => n.go);
  const [tab, setTab] = useState<Section>('saved');
  const [selected, setSelected] = useState<string | null>(params.studyId ?? null);
  const [guess, setGuess] = useState<string | null>(params.guessGameId ?? null);
  const [fen, setFen] = useState('');
  if (!study) return <Screen title="Saved analysis"><p>Saved analysis could not open.</p><button type="button" className="btn" onClick={() => go('progress')}>Back to Progress</button></Screen>;
  if (guess) return <GuessGame gameId={guess} study={study} onBack={() => setGuess(null)} />;
  if (selected) return <SavedBoard id={selected} study={study} onBack={() => setSelected(null)} onExplore={(position) => { setFen(position); setSelected(null); setTab('explore'); }} />;
  return <Screen title="Your chess library">
    <Tabs<Section> label="Library sections" value={tab} onChange={setTab} tabs={[{ id: 'saved', label: 'Saved analysis' }, { id: 'collections', label: 'Collections' }, { id: 'explore', label: 'Explore games' }]} />
    {tab === 'saved' && <SavedList study={study} onOpen={setSelected} />}
    {tab === 'collections' && <Collections study={study} onGuess={setGuess} />}
    {tab === 'explore' && <Explore study={study} initialFen={fen} onOpen={setSelected} />}
  </Screen>;
}

function SavedList({ study, onOpen }: { study: Study; onOpen(id: string): void }) {
  const list = useAsync(() => study.studies(), [study]);
  const [title, setTitle] = useState('');
  const [fen, setFen] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return <>
    {list.loading && <Loading />}<ErrorNote error={list.error ?? error} />
    {list.error && <button type="button" className="btn" onClick={list.reload}>Try again</button>}
    {list.data?.length === 0 && <EmptyState title="No saved analysis yet"><p>Create one to try moves and save notes.</p></EmptyState>}
    <ul className="list">{list.data?.map((s) => <li key={s.id}><button type="button" className="list-item" onClick={() => onOpen(s.id)}><strong>{s.title}</strong><span className="small muted">{new Date(s.updatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}</span></button></li>)}</ul>
    <details className="options"><summary>New saved analysis</summary><form onSubmit={(e) => {
      e.preventDefault(); setBusy(true); setError(null);
      void study.createStudy({ title, ...(fen.trim() ? { fen: fen.trim() } : {}) }).then((s) => onOpen(s.id), (err: unknown) => setError(errorText(err))).finally(() => setBusy(false));
    }}>
      <label className="field">Analysis name<input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} /></label>
      <details className="options"><summary>Start from a position</summary><label className="field">Position text (FEN)<textarea rows={3} value={fen} onChange={(e) => setFen(e.target.value)} placeholder="Leave blank for the starting board" /></label></details>
      <button type="submit" className="btn btn-primary" disabled={busy || !title.trim()}>Create analysis</button>
    </form></details>
  </>;
}

function SavedBoard({ id, study, onBack, onExplore }: { id: string; study: Study; onBack(): void; onExplore(fen: string): void }) {
  const { positionThreats } = useServices();
  const data = useAsync(() => study.tree(id), [id]);
  const preferences = useAsync(() => study.analysisSettings(), [study]);
  const [nodeId, setNodeId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [source, setSource] = useState('STOCKFISH');
  const [settingsDraft, setSettingsDraft] = useState<AnalysisLabSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [resync, setResync] = useState(0);
  const [orientation,setOrientation] = useState<'WHITE' | 'BLACK'>('WHITE');
  const node = data.data?.nodes.find((n) => n.id === nodeId) ?? data.data?.nodes.find((n) => n.parentId === null);
  const threats = useThreatOverlay(positionThreats, node ? { kind: 'STUDY', studyId: id, nodeId: node.id } : undefined);
  useEffect(() => { setNote(node?.comment ?? ''); }, [node?.id, node?.comment]);
  const act = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null); setMessage(null);
    try { await fn(); } catch (e) { setError(errorText(e)); setResync((n) => n + 1); } finally { setBusy(false); }
  };
  const saveText = async (text: string, extension: 'pgn' | 'fen') => {
    const fileName = `chess-analysis.${extension}`;
    const r = await exportFile(new TextEncoder().encode(text), fileName, { via: 'saveAs', mimeType: 'text/plain' });
    const notice = exportNotice({ ...r, fileName }, `Saved ${fileName}`);
    if (notice.tone === 'error') setError(notice.text); else setMessage(notice.text);
  };
  const back = <button type="button" className="btn btn-small" aria-label="Your library" onClick={onBack}>Back</button>;
  if (data.loading && !data.data) return <Screen title="Saved analysis" actions={back}><Loading /></Screen>;
  if (!data.data || !node) return <Screen title="Saved analysis" actions={back}><ErrorNote error={data.error ?? 'This analysis has no starting board.'} /><button type="button" className="btn" onClick={data.reload}>Try again</button></Screen>;
  const tree = data.data;
  const settings = settingsDraft ?? preferences.data ?? DEFAULT_ANALYSIS_LAB_SETTINGS;
  const changeSettings = (patch: Partial<AnalysisLabSettings>) => setSettingsDraft({ ...settings, ...patch });
  const sources = study.sources().filter((entry) => entry.available);
  const canCompare = sources.some(({ id }) => id === 'LICHESS_CLOUD');
  const comparing = node.evaluations.some((evaluation) => evaluation.source === 'STOCKFISH')
    && node.evaluations.some((evaluation) => evaluation.source === 'LICHESS_CLOUD');
  const limits = ANALYSIS_LAB_LIMITS;
  return <Screen title={tree.study.title} actions={back}>
    {study.saveMarks?<SavedStudyBoard node={node} orientation={orientation} interactive={!busy} resyncKey={resync} arrows={threats.arrows}
      saveMarks={async marks=>{setBusy(true);try{await study.saveMarks!(id,node.id,marks);data.setData({...tree,nodes:tree.nodes.map(n=>n.id===node.id?{...n,marks}:n)});}finally{setBusy(false);}}}
      onMove={uci=>void act(async()=>{const child=await study.addMove(id,node.id,uci);data.setData({...tree,nodes:tree.nodes.some(n=>n.id===child.id)?tree.nodes:[...tree.nodes,child]});setNodeId(child.id);})}/>
      :<IronChessboard mode="STUDY" fen={node.fen} orientation={orientation} playerColor={node.fen.split(' ')[1] === 'b' ? 'BLACK' : 'WHITE'} interactive={!busy} resyncKey={resync} arrows={threats.arrows}
        onMove={(uci) => void act(async () => { const child = await study.addMove(id, node.id, uci); data.setData({ ...tree, nodes: tree.nodes.some((n) => n.id === child.id) ? tree.nodes : [...tree.nodes, child] }); setNodeId(child.id); })} />}
    <div className="row"><button type="button" className="btn" disabled={!node.parentId || busy} onClick={() => setNodeId(node.parentId)}>Previous position</button>
      <button type="button" className="btn btn-small" onClick={() => setOrientation((side) => side === 'WHITE' ? 'BLACK' : 'WHITE')}>Flip board</button>
      {tree.nodes.filter((n) => n.parentId === node.id).map((child) => <button type="button" className="btn" disabled={busy} key={child.id} onClick={() => setNodeId(child.id)}>{child.san}</button>)}</div>
    <ThreatOverlay controls={threats} />
    <div className="row">
      <button type="button" className="btn btn-primary" disabled={busy || !preferences.data} onClick={() => void act(async () => {
        await study.evaluate(id, node.id, { ...settings, source });
        data.reload();
      })}>{busy ? 'Checking…' : 'Analyse position'}</button>
      {canCompare && <button type="button" className="btn" disabled={busy || !preferences.data} onClick={() => void act(async () => {
        await study.evaluate(id, node.id, { ...settings, source: 'STOCKFISH' });
        try { await study.evaluate(id, node.id, { ...settings, source: 'LICHESS_CLOUD' }); }
        finally { data.reload(); }
      })}>Compare Stockfish sources</button>}
    </div>
    <ErrorNote error={error ?? data.error} />{message && <p role="status">{message}</p>}
    {node.evaluations.length > 0 && <div className="study-evaluations">
      {comparing && <p className="small muted">Both sources use Stockfish. Depth and lines can differ.</p>}
      {node.evaluations.map((evaluation) => <SavedEvaluation key={evaluation.source} evaluation={evaluation} fen={node.fen} />)}
    </div>}
    <details className="options"><summary>Notes and lines</summary><div className="options-body">
      <label className="field">Your note<textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={10000} /></label>
      <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => { await study.comment(id, node.id, note); data.reload(); setMessage('Note saved.'); })}>Save note</button>
      <div className="move-list">{tree.nodes.slice(0, 200).map((n) => <button type="button" className={`mv-btn${n.id === node.id ? ' mv-current' : ''}`} disabled={busy} key={n.id} onClick={() => setNodeId(n.id)}>{n.san ?? 'Start'}</button>)}</div>
      {tree.nodes.length > 200 && <p className="small muted">Use the board buttons to follow longer lines.</p>}
    </div></details>
    <details className="options"><summary>Analysis tools</summary><div className="options-body">
      <label className="field">Analysis source<select value={source} disabled={busy} onChange={(e) => setSource(e.target.value)}>{sources.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</select></label>
      <p className="small muted">{sources.find((entry) => entry.id === source)?.detail}</p>
      {preferences.loading && <Loading what="Loading analysis settings" />}
      {preferences.error && <><ErrorNote error={preferences.error} /><button type="button" className="btn" onClick={preferences.reload}>Reload settings</button></>}
      {preferences.data && <form onSubmit={(event) => {
        event.preventDefault();
        void act(async () => {
          const saved = await study.saveAnalysisSettings(settings);
          preferences.setData(saved); setSettingsDraft(null); setMessage('Analysis settings saved.');
        });
      }}>
        <fieldset disabled={busy} className="options-body">
          <legend>Search settings</legend>
          <div className="row">
            <label className="field">Analysis depth<input type="number" min={limits.depth.min} max={limits.depth.max} value={settings.depth} onChange={(e) => changeSettings({ depth: Number(e.target.value) })} required /></label>
            <label className="field">Search time (seconds)<input type="number" min={limits.movetimeMs.min / 1000} max={limits.movetimeMs.max / 1000} step="any" value={settings.movetimeMs / 1000} onChange={(e) => changeSettings({ movetimeMs: Math.round(Number(e.target.value) * 1000) })} required /></label>
            <label className="field">Candidate lines<select value={settings.multiPv} onChange={(e) => changeSettings({ multiPv: Number(e.target.value) })}>
              {Array.from({ length: limits.multiPv.max }, (_, i) => i + 1).map((count) => <option key={count} value={count}>{count}</option>)}
            </select></label>
          </div>
          <div className="row">
            <label className="field">Playing strength<select value={settings.strengthElo === null ? 'FULL' : 'LIMITED'} onChange={(e) => changeSettings({ strengthElo: e.target.value === 'FULL' ? null : limits.strengthElo.min })}>
              <option value="FULL">Full strength</option><option value="LIMITED">Practice rating</option>
            </select></label>
            {settings.strengthElo !== null && <label className="field">Practice Elo<input type="number" min={limits.strengthElo.min} max={limits.strengthElo.max} value={settings.strengthElo} onChange={(e) => changeSettings({ strengthElo: Number(e.target.value) })} required /></label>}
          </div>
          <p className="small muted">These settings apply to on-device analysis.</p>
          <button type="submit" className="btn" disabled={!settingsDraft}>Save analysis settings</button>
        </fieldset>
      </form>}
      <div className="row"><button type="button" className="btn" disabled={busy} onClick={() => void act(async () => saveText(await study.exportFen(id, node.id), 'fen'))}>Save position (FEN)</button>
        <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => saveText(await study.exportPgn(id), 'pgn'))}>Save moves (PGN)</button>
        <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => { const exercise = await study.createExercise(id, node.id); setMessage(`Exercise saved: ${exercise.title}. It is in Puzzles under Your own exercises.`); })}>Make an exercise</button>
        <button type="button" className="btn" onClick={() => onExplore(node.fen)}>Explore this position</button></div>
    </div></details>
  </Screen>;
}

function SavedEvaluation({ evaluation, fen }: { evaluation: StudyEvaluation; fen: string }) {
  const { label, details } = evaluation;
  const lines = details?.lines ?? [{ ...evaluation, multipv: 1 }];
  const engine = details?.engine;
  const execution = engine === 'STOCKFISH_NATIVE' ? 'Native' : engine === 'STOCKFISH_WASM' ? 'WebAssembly' : null;
  const practiceChoice = details?.chosenUci ? uciLineToSan(fen, [details.chosenUci])[0] : null;
  return <section aria-label={label}><Card title={label}>
    {execution && <p className="small muted">{execution}{details?.engineVersion ? ` · ${details.engineVersion}` : ''}</p>}
    {practiceChoice && <p className="small">Practice choice at {details?.strengthElo} Elo · <strong>{practiceChoice}</strong></p>}
    <ol className="plain">{lines.map(({ multipv, cp, mate, depth, pvUci }) => <li key={multipv} className="small">
      <strong>{mate !== null ? `Mate in ${Math.abs(mate)} for ${mate < 0 ? 'Black' : 'White'}` : cp === null ? 'No score returned' : `${cp >= 0 ? '+' : ''}${(cp / 100).toFixed(2)} for White`}</strong> · depth {depth}
      {pvUci.length > 0 && <p><code>{uciLineToSan(fen, pvUci).join(' ')}</code></p>}
    </li>)}</ol>
    {details && details.lines.length < details.requestedLines && <p className="small muted">{details.lines.length} of {details.requestedLines} requested lines available.</p>}
  </Card></section>;
}

function Collections({ study, onGuess }: { study: Study; onGuess(id: string): void }) {
  const go = useNav((n) => n.go);
  const [filter, setFilter] = useState<GameFilter>({});
  const data = useAsync(async () => ({ collections: await study.collections(), games: await study.games(filter) }), [filter]);
  const [name, setName] = useState('');
  const [target, setTarget] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [merge, setMerge] = useState<string[]>([]);
  const [limit, setLimit] = useState(50);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const act = async (fn: () => Promise<string>) => { setBusy(true); setError(null); setMessage(null); try { setMessage(await fn()); data.reload(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } };
  return <>
    <label className="field">Show collection<select value={filter.collectionId ?? ''} onChange={(e) => { setSelected([]); setFilter({ ...filter, collectionId: e.target.value || undefined }); }}><option value="">All saved games</option>{data.data?.collections.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.gameCount} games)</option>)}</select></label>
    {data.loading && <Loading />}<ErrorNote error={error ?? data.error} />{message && <p role="status">{message}</p>}
    {data.error && <button type="button" className="btn" onClick={data.reload}>Try again</button>}
    <details className="options"><summary>Filter games</summary><div className="row"><label className="field">Player name<input value={filter.player ?? ''} onChange={(e) => setFilter({ ...filter, player: e.target.value || undefined })} /></label><label className="field">Opening code (ECO)<input value={filter.eco ?? ''} maxLength={3} onChange={(e) => setFilter({ ...filter, eco: e.target.value || undefined })} /></label></div>
      <div className="row"><label className="field">From<input type="date" value={filter.fromDate ?? ''} onChange={(e) => setFilter({ ...filter, fromDate: e.target.value || undefined })} /></label><label className="field">To<input type="date" value={filter.toDate ?? ''} onChange={(e) => setFilter({ ...filter, toDate: e.target.value || undefined })} /></label></div>
      <label className="field">Result<select value={filter.result ?? ''} onChange={(e) => setFilter({ ...filter, result: e.target.value || undefined })}><option value="">Any result</option><option value="1-0">White won</option><option value="0-1">Black won</option><option value="1/2-1/2">Draw</option></select></label>
    </details>
    {data.data?.games.length === 0 && <EmptyState title="No games in this view"><p>Import a finished game or choose another filter.</p><button type="button" className="btn" onClick={() => go('review', { import: 'true' })}>Import games</button></EmptyState>}
    <ul className="list">{data.data?.games.slice(0, limit).map((g) => <li key={g.id} className="library-game"><label className="toggle"><input type="checkbox" checked={selected.includes(g.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, g.id] : selected.filter((id) => id !== g.id))} /><span>{g.white} · {g.black}<span className="small muted"> · {g.result} · {g.opening ?? g.eco ?? new Date(g.date).toLocaleDateString('en-GB')}</span></span></label>
      <div className="row"><button type="button" className="btn btn-small" onClick={() => go('review', { gameId: g.id })}>Review</button><button type="button" className="btn btn-small" onClick={() => onGuess(g.id)}>Guess the moves</button></div>
    </li>)}</ul>
    {!!data.data && data.data.games.length > limit && <button type="button" className="btn" onClick={() => setLimit((n) => n + 50)}>Show more games</button>}
    <details className="options"><summary>New collection</summary><form onSubmit={(e) => { e.preventDefault(); void act(async () => { const c = await study.createCollection(name); setName(''); setTarget(c.id); return `Created ${c.name}.`; }); }}>
      <label className="field">Collection name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} /></label><button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>Create collection</button>
    </form></details>
    <details className="options"><summary>Add or merge games</summary><label className="field">Destination collection<select value={target} onChange={(e) => setTarget(e.target.value)}><option value="">Choose a collection</option>{data.data?.collections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      <button type="button" className="btn" disabled={busy || !target || selected.length === 0} onClick={() => void act(async () => { const r = await study.addGames(target, selected); setSelected([]); return `Added ${r.added} games.`; })}>Add selected games ({selected.length})</button>
      {data.data?.collections.filter((c) => c.id !== target).map((c) => <label className="toggle" key={c.id}><input type="checkbox" checked={merge.includes(c.id)} onChange={(e) => setMerge(e.target.checked ? [...merge, c.id] : merge.filter((id) => id !== c.id))} /> Merge in {c.name}</label>)}
      <button type="button" className="btn" disabled={busy || !target || merge.length === 0} onClick={() => void act(async () => { const r = await study.mergeCollections(target, merge.filter((id) => id !== target)); setMerge([]); return `Added ${r.added} games. The source collections stay as they are.`; })}>Merge into this collection</button>
    </details>
  </>;
}

function Explore({ study, initialFen, onOpen }: { study: Study; initialFen: string; onOpen(id: string): void }) {
  const go = useNav((n) => n.go);
  const collections = useAsync(() => study.collections(), [study]);
  const [query, setQuery] = useState<ResearchQuery>({});
  const [mode, setMode] = useState<'theme' | 'pawns' | 'position' | 'endings' | 'sacrifice'>('theme');
  const [fen, setFen] = useState(initialFen);
  const [name, setName] = useState('');
  const [result, setResult] = useState<ResearchResult | null>(null);
  const [extra, setExtra] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<void>) => { setBusy(true); setError(null); try { await fn(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } };
  return <>
    <p className="small muted">Search your saved games. Lichess data is separate.</p>
    <form onSubmit={(e) => { e.preventDefault(); void act(async () => { setExtra(null); setResult(await study.research({ ...query, pawnFen: mode === 'pawns' ? fen : undefined, similarFen: mode === 'position' ? fen : undefined, endgamesOnly: mode === 'endings', sacrifice: mode === 'sacrifice' ? query.sacrifice ?? 'ANY' : undefined, theme: mode === 'theme' ? query.theme : undefined })); }); }}>
      <label className="field">Collection<select value={query.collectionId ?? ''} onChange={(e) => setQuery({ ...query, collectionId: e.target.value || undefined })}><option value="">All saved games</option>{collections.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      <label className="field">Find<select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}><option value="theme">A chess idea</option><option value="pawns">Similar pawns</option><option value="position">A similar position</option><option value="endings">Endings</option><option value="sacrifice">A piece given up</option></select></label>
      {mode === 'theme' && <label className="field">Idea<select value={query.theme ?? ''} onChange={(e) => setQuery({ ...query, theme: e.target.value as StrategicTheme || undefined })}><option value="">Any idea</option>{Object.entries(RESEARCH_THEMES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>}
      {(mode === 'pawns' || mode === 'position') && <label className="field">Position text (FEN)<textarea rows={3} value={fen} onChange={(e) => setFen(e.target.value)} /></label>}
      {mode === 'sacrifice' && <label className="field">Piece<select value={query.sacrifice ?? 'ANY'} onChange={(e) => setQuery({ ...query, sacrifice: e.target.value as ResearchQuery['sacrifice'] })}><option value="ANY">Any piece</option>{['pawn', 'knight', 'bishop', 'rook', 'queen'].map((piece) => <option key={piece} value={piece}>{piece}</option>)}</select></label>}
      <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Looking…' : 'Find games'}</button>
    </form>
    <ErrorNote error={error ?? collections.error} />
    {result && <><p className="small muted">{result.dataset} · {result.matches.length} matches from {result.totalPositions} positions{result.invalidPositions ? ` · ${result.invalidPositions} invalid positions skipped` : ''}</p>
      {result.matches.length === 0 && <p>No matches. Try another search or import games.</p>}
      {result.matches.map((hit) => <Card key={hit.moveId} title={`${hit.game.white} · ${hit.game.black}`}><p className="small">{hit.san} · {hit.game.opening ?? hit.game.eco ?? 'Saved game'}</p><ul className="plain small">{hit.evidence.map((text, i) => <li key={i}>{text}</li>)}</ul>
        <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => onOpen((await study.createStudy({ title: `${hit.game.white} · ${hit.game.black}`, fen: hit.fen })).id))}>Open this position</button>
      </Card>)}</>}
    <details className="options"><summary>Plans, openings and players</summary><div className="options-body">
      <label className="field">Position text (FEN)<textarea rows={3} value={fen} onChange={(e) => setFen(e.target.value)} /></label>
      <div className="row"><button type="button" className="btn" disabled={busy || !fen.trim()} onClick={() => void act(async () => { const r = await study.plans(fen, { collectionId: query.collectionId }); setExtra([r.dataset, ...r.plans.flatMap((p) => [p.title, p.source, ...p.ideas]), ...r.moves.map((m) => `${m.san}: ${m.games} games, White score ${m.whiteScore === null ? 'not measured' : `${Math.round(m.whiteScore * 100)}%`}`)].join('\n')); })}>Find plans</button>
        <button type="button" className="btn" disabled={busy || !fen.trim()} onClick={() => void act(async () => { const r = await study.openingExplorer(fen); setExtra([r.source, ...(r.data ? r.data.moves.map((m) => `${m.san}: ${m.white + m.draws + m.black} games`) : ['No statistics are available here. Link Lichess in Settings to try online statistics.'])].join('\n')); })}>Lichess opening statistics</button></div>
      <label className="field">Opening code (ECO)<input maxLength={3} value={query.eco ?? ''} onChange={(e) => setQuery({ ...query, eco: e.target.value || undefined })} /></label>
      <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => { const rows = await study.openingTrends({ collectionId: query.collectionId, eco: query.eco }); setExtra(rows.length ? rows.map((r) => `${r.period}: ${r.opening ?? r.eco}, ${r.games} games, ${r.sharePct.toFixed(1)}% of this collection, White score ${r.whiteScore === null ? 'not measured' : `${Math.round(r.whiteScore * 100)}%`}`).join('\n') : 'No opening trend data in this collection yet.'); })}>Opening trends</button>
      <label className="field">Player name<input value={name} onChange={(e) => setName(e.target.value)} /></label>
      <button type="button" className="btn" disabled={busy || !name.trim()} onClick={() => void act(async () => { const r = await study.playerDossier(name, { collectionId: query.collectionId }); setExtra([`${r.opponentName}: ${r.gamesAnalyzed} games in this collection`, ...r.weakestLines.map((l) => `${l.sanLine.join(' ')} · ${l.games} games · player score ${l.opponentScorePct}%`), ...r.killPrep.map((d) => d.note)].join('\n')); })}>Study this player</button>
      <button type="button" className="btn" onClick={() => go('openings', { tab: 'novelty' })}>New opening ideas</button>
      {extra && <div className="research-text" role="status">{extra.split('\n').map((line, i) => <p key={i}>{line}</p>)}</div>}
    </div></details>
  </>;
}

function GuessGame({ gameId, study, onBack }: { gameId: string; study: Study; onBack(): void }) {
  const [side, setSide] = useState<'WHITE' | 'BLACK'>('WHITE');
  const data = useAsync(() => study.startGuess(gameId, side), [gameId, side]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ correct: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resync, setResync] = useState(0);
  const state = data.data;
  return <Screen title="Guess the move" actions={<button type="button" className="btn btn-small" aria-label="Your library" onClick={onBack}>Back</button>}>
    {data.loading && <Loading />}<ErrorNote error={data.error ?? error} />
    {data.error && <button type="button" className="btn" onClick={data.reload}>Try again</button>}
    {state && <><p className="small muted">{state.sourceLabel}</p>
      {state.done ? <Card title="Game finished"><p>{state.correct} right on the first try from {state.attempted} moves.</p><button type="button" className="btn btn-primary" onClick={onBack}>Done</button></Card> : <>
        <p className="small">Move {state.moveNumber} · {side === 'WHITE' ? 'White' : 'Black'} to play</p>
        <IronChessboard mode="STUDY" fen={state.fen} playerColor={state.playerColor} interactive={!busy && !feedback} resyncKey={resync} onMove={(uci) => {
          setBusy(true); setError(null); void study.guess(state.id, uci).then((r) => { data.setData(r.state); setFeedback({ correct: r.correct, text: r.explanation }); if (!r.correct) setResync((n) => n + 1); }, (e: unknown) => { setError(errorText(e)); setResync((n) => n + 1); }).finally(() => setBusy(false));
        }} />
        {feedback && <div className="feedback" role="status"><p>{feedback.text}</p><button type="button" className="btn btn-primary" onClick={() => setFeedback(null)}>{feedback.correct ? 'Next' : 'Try again'}</button></div>}
        <details className="options"><summary>Choose a side</summary><select aria-label="Guess moves for" value={side} onChange={(e) => { setFeedback(null); setSide(e.target.value as typeof side); }}><option value="WHITE">White</option><option value="BLACK">Black</option></select></details>
      </>}
    </>}
  </Screen>;
}
