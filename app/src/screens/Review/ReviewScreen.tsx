// Post-game review: game list → REVIEW board, autopsy cards (each reportable), Root-Cause chain, opening debrief.
import { useState } from 'react';
import { errorText, exportNotice, useAsync, useOnline, type ExportNotice } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { useNav, useUi } from '../../ui/stores';
import type { GameSummary, ReviewView } from '../../ui/services';
import { IronChessboard } from '../../components/board/IronChessboard';
import { AutopsyCard } from '../../components/coaching/AutopsyCard';
import { criticalMoments } from '../../components/coaching/criticalMoments';
import type { AutopsyOutput } from '../../shared/ports';
import { Card, EmptyState, ErrorNote, Loading, OfflineBanner, Screen } from '../../components/common/ui';
import { OtbImportCard } from './OtbImport';
import { displayOpponent } from '../../components/common/names';
import { useStepCompletion } from '../../ui/useStepCompletion';
import { fullMoveNumberAtPly, moveLabelAtPly } from '../../domain/startPosition';
import { useReviewData } from '../../components/coaching/useReviewData';
import { GameAnalysisNotice } from '../../components/coaching/GameAnalysisNotice';
import { GameAccuracy } from '../../components/charts/PlayerResults';
import { shouldJournal } from '../../domain/journal';

const RESULT_FOR = (g: GameSummary) => g.result === '*' ? (g.status === 'COMPLETED' ? 'no result' : 'in progress') : g.result === '1/2-1/2' ? 'draw' : (g.result === '1-0') === (g.playerColor === 'WHITE') ? 'win' : 'loss';
const HISTORY_PAGE_SIZE = 50;
const historyDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
function formatHistoryDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown date' : historyDate.format(date);
}
type HistoryResult = 'all' | 'win' | 'draw' | 'loss';

export function ReviewScreen() {
  const s = useServices();
  const params = useNav((n) => n.params);
  const go = useNav((n) => n.go);
  const [selected, setSelected] = useState<string | null>(params.gameId ?? null);
  const [limit, setLimit] = useState(HISTORY_PAGE_SIZE);
  const [search, setSearch] = useState('');
  const [result, setResult] = useState<HistoryResult>('all');
  const list = useAsync(async () => {
    // A direct review opens without querying an invisible page of 51 games.
    if (params.gameId) return undefined;
    const games = await s.gameService.listGames(limit + 1);
    return { games: games.slice(0, limit), hasOlder: games.length > limit };
  }, [limit, params.gameId, s.gameService]);
  const shared = useUi((u) => u.sharedPgn);
  const query = search.trim().toLocaleLowerCase();
  const games = list.data?.games.filter((g) => (result === 'all' || RESULT_FOR(g) === result)
    && (!query || [displayOpponent(g.opponentName), g.openingName].some((text) => text?.toLocaleLowerCase().includes(query))));

  if (selected) return <GameReview key={selected} gameId={selected} onBack={() => {
    // Keep the previous page interactive while the refresh waits behind a backup.
    // Direct links load their first page when the gameId route parameter clears.
    setSelected(null);
    if (!params.gameId) list.reload();
    go('review', params.from ? { from: params.from } : {});
  }} />;
  return (
    <Screen title="Game history">
      <details className="options hist-import" open={!!shared || params.import === 'true' || undefined}>
        <summary>Import a game</summary>
        <div className="options-body"><OtbImportCard onImported={list.reload} /></div>
      </details>
      {list.loading && !list.data && <Loading />}
      <ErrorNote error={list.error} />
      {list.error && <button type="button" className="btn" disabled={list.loading} onClick={list.reload}>Retry loading games</button>}
      {list.data?.games.length === 0 && <EmptyState title="No games yet"><p>Play or import a game to review it here.</p></EmptyState>}
      {!!list.data?.games.length && <div className="row">
        <label className="field">Search loaded games<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Opponent or opening" /></label>
        <label className="field">Result<select value={result} onChange={(event) => setResult(event.target.value as HistoryResult)}>
          <option value="all">All results</option><option value="win">Wins</option><option value="draw">Draws</option><option value="loss">Losses</option>
        </select></label>
      </div>}
      {!!list.data?.games.length && games?.length === 0 && <p className="small muted">No matches in loaded games.</p>}
      <ul className="list">
        {games?.map((g) => (
          <li key={g.id}>
            <button type="button" className="list-item" disabled={g.status !== 'COMPLETED'} onClick={() => setSelected(g.id)}>
              <span><strong>{displayOpponent(g.opponentName)}</strong> · {g.playerColor === 'WHITE' ? 'White' : 'Black'} · {RESULT_FOR(g)}</span>
              <span className="small muted">{g.openingName ?? (g.mode ? g.mode.replace(/_/g, ' ').toLowerCase() : g.source === 'OTB_PGN_UPLOAD' ? 'played away from the app' : 'Lichess game')} · {formatHistoryDate(g.startedAt)}{g.status !== 'COMPLETED' ? ' · in progress' : g.analysisStatus === 'CANCELLED' ? ' · analysis stopped' : g.analysisStatus === 'FAILED' ? ' · analysis needs another try' : g.analysisStatus !== 'DONE' ? ' · analysing…' : ''}</span>
            </button>
          </li>
        ))}
      </ul>
      {list.data?.hasOlder && <button type="button" className="btn" disabled={list.loading || !!list.error} onClick={() => setLimit((current) => current + HISTORY_PAGE_SIZE)}>Load older games</button>}
    </Screen>
  );
}

function GameReview({ gameId, onBack }: { gameId: string; onBack(): void }) {
  const s = useServices();
  const r = useReviewData(s.gameService,gameId);
  const go = useNav((n) => n.go);
  const [focus, setFocus] = useState<string | undefined>();
  const [focusNonce, setFocusNonce] = useState(0);
  const [thoughts, setThoughts] = useState<Record<string, string>>({});
  const [savedNotes, setSavedNotes] = useState<Record<string, string>>({});
  const [noteStatus, setNoteStatus] = useState<{ id: string; saving: boolean; error?: string } | null>(null);
  const back = <button type="button" className="btn" onClick={onBack}>All games</button>;
  // Plan step "Review your game and mistakes" (PM-08): there is no way to see that someone has read a review, so the
  // player says so. The button shows only while that step is still open today.
  const finish = useStepCompletion();
  const plan = useAsync(() => s.plans.today(), []);
  const reviewOpen = !!plan.data && !plan.data.restDay && plan.data.steps.some((x) => x.kind === 'REVIEW' && !x.done);
  if (r.loading) return <Screen title="Review" actions={back}><Loading /></Screen>;
  if (!r.data) return <Screen title="Review" actions={back}><ErrorNote error={r.error ?? 'Review not available.'} /><button type="button" className="btn" onClick={r.reload}>Try again</button></Screen>;
  const rv = r.data;
  const practiceAvailable = rv.mistakesReady ?? (rv.moves.some((move) => move.side === rv.game.playerColor && move.tier &&
    shouldJournal({ tier: move.tier, winProbDrop: move.winProbDrop })) || rv.autopsies.some(({ output }) => output.factSheet.error_tier === 'BLUNDER'));
  const lastFen = rv.moves[rv.moves.length - 1]?.fenAfter ?? rv.startingFen;
  const critical = criticalMoments(rv);
  const focused = critical.find((a) => a.moveId === focus);
  const focusedMove = rv.moves.find((move) => move.id === focused?.moveId);
  const showNote = focusedMove && focusedMove.side === rv.game.playerColor && s.gameService.saveReflection;
  const savedNote = focusedMove ? savedNotes[focusedMove.id] ?? focusedMove.reflection ?? '' : '';
  const draft = focusedMove ? thoughts[focusedMove.id] ?? savedNote : '';
  const saveNote = async (id: string) => {
    if (!s.gameService.saveReflection) return;
    setNoteStatus({ id, saving: true });
    try {
      const saved = await s.gameService.saveReflection(gameId, id, draft) ?? '';
      setSavedNotes((previous) => ({ ...previous, [id]: saved }));
      setThoughts((previous) => ({ ...previous, [id]: saved }));
      setNoteStatus({ id, saving: false });
    } catch (error) {
      setNoteStatus({ id, saving: false, error: errorText(error) });
    }
  };
  return (
    <Screen title="Review" subtitle={`${displayOpponent(rv.game.opponentName)} · ${RESULT_FOR(rv.game)} (${rv.game.result})`} actions={back}>
      <ErrorNote error={r.pollError} />
      <GameAnalysisNotice review={rv} action={r.action} stop={s.gameService.cancelAnalysis ? r.stop : undefined} retry={s.gameService.retryAnalysis ? r.retry : undefined} />
      <WhatCostTheGame review={rv} />
      <GameAccuracy gameId={gameId} analysisStatus={rv.game.analysisStatus} />
      {critical.length > 0 && <Card title="Key moments">
        <div className="row">{critical.map((a) => <button type="button" className="btn" key={a.moveId} aria-label={`Critical move ${moveLabelAtPly(rv.startingFen, a.ply)} ${a.san}`} onClick={() => { setFocus(a.moveId); setFocusNonce((n) => n + 1); }}>{moveLabelAtPly(rv.startingFen, a.ply)} {a.san}</button>)}</div>
        {focused && <>{showNote && <>
          <label className="field">What was your plan here?<textarea rows={2} maxLength={500} value={draft} disabled={noteStatus?.saving} onChange={(event) => {
            const text = event.target.value;
            setThoughts((previous) => ({ ...previous, [focused.moveId]: text }));
            setNoteStatus(null);
          }} /></label>
          <button type="button" className="btn btn-small" disabled={noteStatus?.saving || draft.trim() === savedNote} onClick={() => void saveNote(focused.moveId)}>
            {noteStatus?.saving && noteStatus.id === focused.moveId ? 'Saving…' : 'Save note'}
          </button>
          {noteStatus?.id === focused.moveId && !noteStatus.saving && (noteStatus.error ? <ErrorNote error={noteStatus.error} /> : <p className="small" role="status">Note saved.</p>)}
        </>}
          <p>{focused.bestSan && <>Better was <strong>{focused.bestSan}</strong>. </>}{focused.reason}</p></>}
      </Card>}
      <IronChessboard mode="REVIEW" fen={lastFen} orientation={rv.game.playerColor} gameStatus={rv.game.status} review={rv}
        reviewFocusMoveId={focus} reviewFocusNonce={focusNonce}
        onAnalyse={(fen, ctx) => s.gameService.analysePosition(fen, ctx)} />
      <button type="button" className="btn" onClick={() => go('analysis', { gameId })}>Analyse yourself</button>
      {practiceAvailable && <Card><button type="button" className="btn btn-primary" onClick={() => go('tactics', s.practice ? { tab: 'mistakes', gameId } : { tab: 'journal' })}>Practise your mistakes</button></Card>}
      <ShareGame gameId={gameId} />
      {rv.openingDebrief && (
        <Card title="Opening debrief">
          {rv.openingDebrief.lineTest && <p className="small muted">Line test</p>}
          {rv.openingDebrief.lineTest?.completedLine ? <p>Played the whole line correctly.</p> : rv.openingDebrief.deviatedBy === 'NONE' ? <p>No player or opponent departure was recorded here.</p>
            : rv.openingDebrief.exitPly !== null ? <p>
            The game left {rv.openingDebrief.lineTest ? 'the selected line' : 'your opening set'} at move {fullMoveNumberAtPly(rv.startingFen, rv.openingDebrief.exitPly)}:{' '}
            {rv.openingDebrief.deviatedBy === 'PLAYER' ? 'you' : 'your opponent'} played <strong>{rv.openingDebrief.playedSan}</strong>.
          </p> : <p>No opening departure recorded.</p>}
          {rv.openingDebrief.bookSan && <p className="small">{rv.openingDebrief.lineTest ? 'Move in the selected line:' : 'Current preparation:'} <strong>{rv.openingDebrief.bookSan}</strong>.</p>}
          {rv.openingDebrief.idea && <p className="small">{rv.openingDebrief.lineTest ? 'Selected-line idea:' : 'Current preparation idea:'} {rv.openingDebrief.idea}</p>}
        </Card>
      )}
      {rv.rootCauseChains.map((c) => (
        <Card key={c.terminalMoveId} title="Root cause">
          <ol className="chain">
            {c.chain.map((l) => (
              <li key={l.moveId} className={l.isRoot ? 'chain-root' : ''}>
                <strong>{moveLabelAtPly(rv.startingFen, l.ply)} {l.san}</strong> — {l.note}
              </li>
            ))}
          </ol>
        </Card>
      ))}
      <h2 className="section-title">Move by move</h2>
      {rv.game.analysisStatus === 'DONE' && !rv.moves.some((m) => m.tier === 'BLUNDER' || m.tier === 'MISTAKE' || m.tier === 'INACCURACY') && <p className="muted">No large mistake was found.</p>}
      <ul className="review-moves" aria-label="Every move of the game">
        {rv.moves.map((m) => {
          const autopsy = rv.autopsies.find((a) => a.moveId === m.id);
          const wrong = m.tier === 'INACCURACY' || m.tier === 'MISTAKE' || m.tier === 'BLUNDER';
          return (
            <li key={m.id} className={wrong ? 'rv-move bad' : 'rv-move'}>
              <div className="rv-move-head">
                <button type="button" className="link-btn" onClick={() => setFocus(m.id)}><strong>{moveLabelAtPly(rv.startingFen, m.ply)} {m.san}</strong></button>
                <span className={wrong ? 'rv-verdict bad' : 'rv-verdict'}>{m.tier ? TIER_WORD[m.tier] : 'Not analysed yet'}</span>
              </div>
              {autopsy?.output.factSheet.is_near_equal ? <AutopsyCard output={autopsy.output} hideHeader moveId={m.id} ply={m.ply} startingFen={rv.startingFen} onReport={(rep) => s.coach.reportExplanation(rep)} /> : m.reason && <p className="small">{m.reason}</p>}
              {wrong && autopsy && (
                <>
                  <p className="small rv-better">Better was <strong>{autopsy.output.factSheet.best_move_san}</strong>. Your winning chances fell {Math.round(autopsy.output.factSheet.win_prob_drop)} percentage points.</p>
                  <AutopsyCard output={autopsy.output} san={autopsy.san} ply={autopsy.ply} startingFen={rv.startingFen} moveId={autopsy.moveId} onReport={(rep) => s.coach.reportExplanation(rep)} hideHeader />
                </>
              )}
            </li>
          );
        })}
      </ul>
      {reviewOpen && rv.game.status === 'COMPLETED' && (
        <Card title="Today's review">
          <button type="button" className="btn btn-primary" onClick={() => void finish('REVIEW').then(() => plan.reload())}>I have reviewed this game</button>
        </Card>
      )}
    </Screen>
  );
}

/** The template opens with the move's own name ("g6 keeps everything protected"); after "Better was g6." that repeats it. */
function tipWithoutRepeating(o: AutopsyOutput): string {
  const best = o.factSheet.best_move_san;
  const tip = o.rendered.layer4_superior_plan.trim();
  if (best && tip.startsWith(best + ' ')) return 'It ' + tip.slice(best.length + 1);
  return tip;
}

const TIER_WORD: Record<string, string> = { BEST: 'Best move', GOOD: 'Good move', INACCURACY: 'Inaccuracy', MISTAKE: 'Mistake', BLUNDER: 'Blunder' };

/**
 * After a loss, the one move that cost the game and what to play instead. It reads the worst flagged move by the
 * player (biggest drop in winning chances) and stays silent for a win, a draw, or a game with nothing flagged: the card
 * is a claim about this game, so it only shows when the analysis supports it.
 */
function WhatCostTheGame({ review }: { review: ReviewView }) {
  const won = review.game.result === '*' ? null : (review.game.result === '1-0') === (review.game.playerColor === 'WHITE');
  if (won !== false) return null;
  const playerMoves = review.autopsies.filter((a) => !a.output.factSheet.is_near_equal && review.moves.find((x) => x.id === a.moveId)?.side === review.game.playerColor);
  const worstSide = review.game.playerColor;
  let worst: (typeof playerMoves)[number] | null = null;
  for (const a of playerMoves) if (!worst || a.output.factSheet.win_prob_drop > worst.output.factSheet.win_prob_drop) worst = a;
  if (!worst) return null;
  return (
    <Card title="Biggest mistake">
      <p>You played <strong>{worst.san}</strong> as {worstSide === 'WHITE' ? 'White' : 'Black'} on move {fullMoveNumberAtPly(review.startingFen, worst.ply)}. Your winning chances fell {Math.round(worst.output.factSheet.win_prob_drop)} percentage points.</p>
      <p><strong>Better was {worst.output.factSheet.best_move_san}.</strong> {tipWithoutRepeating(worst.output)}</p>
    </Card>
  );
}

/** FR-LICH-10: export the annotated PGN ([%eval], [%clk], arrows, root-cause notes) or send it to one of your Lichess studies. */
function ShareGame({ gameId }: { gameId: string }) {
  const s = useServices();
  const online = useOnline();
  const [note, setNote] = useState<ExportNotice | null>(null);
  const [study, setStudy] = useState('');
  const [busy, setBusy] = useState(false);
  const studyId = study.trim().replace(/^https?:\/\/lichess\.org\/study\//, '').split(/[/?#]/)[0] ?? '';
  const exportPgn = async () => {
    setBusy(true);
    try { const r = await s.files.exportGamePgn(gameId); setNote(exportNotice(r, `Shared ${r.fileName}`)); } catch (e) { setNote({ tone: 'error', text: errorText(e) }); } finally { setBusy(false); }
  };
  const push = async () => {
    setBusy(true);
    try { await s.lichess.studies.pushGame(gameId, studyId); setNote({ tone: 'ok', text: 'Sent to your Lichess study as a new chapter.' }); } catch (e) { setNote({ tone: 'error', text: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <Card title="Share this game">
      <div className="row">
        <button type="button" className="btn" disabled={busy} onClick={() => void exportPgn()}>Save the game as a file</button>
      </div>
      <OfflineBanner online={online} feature="Sending the game to Lichess" />
      <div className="row">
        <label className="field">Lichess study link or code<input value={study} onChange={(e) => setStudy(e.target.value)} placeholder="https://lichess.org/study/…" /></label>
        <button type="button" className="btn" disabled={busy || !online || !studyId} onClick={() => void push()}>Send to Lichess</button>
      </div>
      {note && <p role="status" className={note.tone === 'ok' ? 'ok' : note.tone === 'error' ? 'error' : 'muted'}>{note.text}</p>}
    </Card>
  );
}
