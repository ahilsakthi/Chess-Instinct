import type { StudyBranch } from '../../services/studyService';
import { useRef, useState } from 'react';
import { IronChessboard } from '../../components/board/IronChessboard';
import { formatClock } from '../../components/board/Clocks';
import { LineChart } from '../../components/charts/Charts';
import { Card, ErrorNote, Loading, Screen } from '../../components/common/ui';
import { errorText } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import { moveLabelAtPly } from '../../domain/startPosition';
import { criticalMoments } from '../../components/coaching/criticalMoments';
import { useReviewData } from '../../components/coaching/useReviewData';
import { GameAnalysisNotice } from '../../components/coaching/GameAnalysisNotice';
import { coachGame } from '../../domain/intelligentCoach';
import { isClockMistake, isUnderClockMinute } from '../../domain/clockPressure';

export function AnalysisScreen() {
  const s = useServices();
  const go = useNav((n) => n.go);
  const gameId = useNav((n) => n.params.gameId);
  const data = useReviewData(s.gameService,gameId);
  const branches = useRef<StudyBranch[]>([]);
  const board = useRef<HTMLDivElement>(null);
  const [focusAfter, setFocusAfter] = useState(false);
  const [focus, setFocus] = useState<string | undefined>();
  const [focusNonce, setFocusNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const back = <button type="button" className="btn btn-small" aria-label="Back to review" onClick={() => go('review', gameId ? { gameId } : {})}>Back</button>;
  if (data.loading) return <Screen title="Your analysis" actions={back}><Loading /></Screen>;
  if (!data.data) return <Screen title="Your analysis" actions={back}><ErrorNote error={data.error} /><button type="button" className="btn" onClick={data.reload}>Try again</button></Screen>;
  const review = data.data;
  const swings = criticalMoments(review);
  const story = coachGame(review.moves, review.game.playerColor, review.game.result, review.terminationReason);
  const focusMove = (id: string, after = false) => {
    setFocusAfter(after);
    setFocus(id);
    setFocusNonce((n) => n + 1);
    board.current?.focus({ preventScroll: true });
    board.current?.scrollIntoView?.({ block: 'start' });
  };
  const playerTimed = review.moves.filter((m) => m.side === review.game.playerColor && m.timeSpentMs !== undefined);
  const longest = [...playerTimed].sort((a, b) => b.timeSpentMs! - a.timeSpentMs!).slice(0, 3);
  const clockMoves = review.moves.filter((m) => m.timeSpentMs !== undefined || m.clockRemainingMs !== undefined);
  const underMinute = review.moves.filter((m) => m.side === review.game.playerColor && isUnderClockMinute(m.clockRemainingMs));
  const timeMistakes = underMinute.filter((m) => isClockMistake(m.clockRemainingMs, m.tier));
  const points = review.moves.flatMap((m) => {
    const cp = m.evalAfterCp ?? m.evalBeforeCp ?? m.engineLines?.[0]?.cp;
    return cp === null || cp === undefined ? [] : [{ moveId: m.id, after: m.evalAfterCp != null, san: m.san, label: moveLabelAtPly(review.startingFen, m.ply), value: Number(((m.fenBefore.split(' ')[1] === 'b' ? -cp : cp) / 100).toFixed(2)) }];
  });
  return <Screen title="Your analysis" actions={back}>
    <ErrorNote error={data.pollError} />
    <div ref={board} tabIndex={-1}><IronChessboard mode="REVIEW" fen={review.startingFen} orientation={review.game.playerColor} gameStatus={review.game.status} review={review}
      reviewCoach reviewBranches={branches} reviewThreats={s.positionThreats} reviewFocusMoveId={focus} reviewFocusNonce={focusNonce} reviewFocusAfter={focusAfter} onAnalyse={(fen, context) => s.gameService.analysePosition(fen, context)} /></div>
    <GameAnalysisNotice review={review} action={data.action} stop={s.gameService.cancelAnalysis ? data.stop : undefined} retry={s.gameService.retryAnalysis ? data.retry : undefined} />
    <details className="options"><summary>Game story</summary><div className="options-body">
      {review.game.openingName && <p className="small"><strong>{review.game.openingName}</strong></p>}
      <p className="small">{story.opening}</p>
      <p className="small">{story.strategy}</p>
      {story.turningPoints.map((point) => <button key={point.moveId} type="button" className="btn btn-small" onClick={() => focusMove(point.moveId)}>{moveLabelAtPly(review.startingFen, point.ply)} {point.san}</button>)}
      <p className="small">{story.ending}</p>
      {story.coverage.analysed < story.coverage.total && <p className="small muted">Analysed {story.coverage.analysed} of {story.coverage.total} moves.</p>}
    </div></details>
    <details className="options"><summary>Key moments</summary><div className="options-body">
      {swings.length === 0 ? <p className="small muted">No large mistake was found.</p> : swings.map((a) => <Card key={a.moveId}>
        <button type="button" className="btn" onClick={() => focusMove(a.moveId)}>{moveLabelAtPly(review.startingFen, a.ply)} {a.san}</button>
        <p className="small">{a.bestSan && <>Better was {a.bestSan}. </>}{a.reason}</p>
      </Card>)}
    </div></details>
    <details className="options"><summary>Position balance</summary><div className="options-body">
      {points.length > 0 && <p className="small muted">Above zero favours White. Below zero favours Black. One point is about a pawn. Tap the graph to see the board.</p>}
      {points.length ? <LineChart title="Position balance" points={points} onSelectPoint={(index) => {
        const point = points[index]!;
        focusMove(point.moveId, point.after);
      }} pointLabel={(i) => {
        const p = points[i]!;
        return `${p.after ? "After" : "Before"} ${p.label} ${p.san}, ${p.value}`;
      }} /> : <p className="small muted">The graph appears after analysis.</p>}
    </div></details>
    <details className="options"><summary>Clock details</summary><div className="options-body">
      {longest.length > 0 && <><p className="small"><strong>Your longest turns</strong></p><ul className="plain small">
        {longest.map((move) => <li key={move.id}><button type="button" className="btn btn-small" onClick={() => focusMove(move.id)}>{moveLabelAtPly(review.startingFen, move.ply)} {move.san}</button> · {Math.round(move.timeSpentMs! / 1000)} seconds</li>)}
      </ul></>}
      {underMinute.length > 0 && <p className="small">{underMinute.length} of your moves ended with under a minute left. {timeMistakes.length} {timeMistakes.length === 1 ? 'was a mistake' : 'were marked as mistakes'}.</p>}
      {clockMoves.length > 0 ? <ul className="plain small">
        {clockMoves.map((m) => <li key={m.id}>
          {moveLabelAtPly(review.startingFen, m.ply)} {m.san} · {m.side === 'WHITE' ? 'White' : 'Black'}
          {m.timeSpentMs !== undefined && ` took ${formatClock(m.timeSpentMs)}`}
          {m.clockRemainingMs !== undefined && `${m.timeSpentMs === undefined ? ' had ' : ' · '}${formatClock(m.clockRemainingMs)} left`}
          {m.timeFlag === 'TIME_SINKHOLE' ? ' · a long think' : m.timeFlag === 'IMPULSIVE_BLITZ' ? ' · played quickly in a difficult position' : ''}
        </li>)}
      </ul> : <p className="small muted">No clock times recorded.</p>}
    {review.game.status==='COMPLETED' && <button type="button" className="btn" onClick={()=>go('middlegame',{tab:'pressure',gameId:review.game.id})}>Practise against the clock</button>}
    </div></details>
    {s.study && <details className="options"><summary>Save and compare</summary><p className="small muted">Saves the game, your kept lines and the line on the board.</p><button type="button" className="btn" disabled={busy} onClick={() => {
      setBusy(true); setError(null); void s.study!.createStudy({ title: `${review.game.opponentName} · ${new Date(review.game.startedAt).toLocaleDateString('en-GB')}`, gameId: review.game.id, branches: branches.current }).then((saved) => go('research', { studyId: saved.id }), (e: unknown) => setError(errorText(e))).finally(() => setBusy(false));
    }}>Save this analysis</button><ErrorNote error={error} /></details>}
    {(review.mistakesReady ?? swings.length > 0) && <button type="button" className="btn btn-primary" onClick={() => go('tactics', s.practice ? { tab: 'mistakes', gameId: review.game.id } : { tab: 'journal' })}>Practise your mistakes</button>}
  </Screen>;
}
