import type { StudyBranch } from '../../services/studyService';
import { winProb } from '../../domain/complexityIndex';
import { isGameOver } from '../../ui/chess';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Color, PvLine } from '../../shared/types';
import { applyUci, boardMoveToUci, legalDests, sanToUci, turnOf, uciLineToSan } from '../../ui/chess';
import type { AppServices, ReviewAnalysisContext, ReviewView } from '../../ui/services';
import { errorText } from '../../ui/hooks';
import { BoardSurface } from './BoardSurface';
import { ThreatOverlay, useThreatOverlay } from './ThreatOverlay';
import { fullMoveNumberAtPly } from '../../domain/startPosition';
import { BlindKeypad } from './BlindKeypad';
import { COACH_COMMAND_EXAMPLES, coachDecision, coachPosition, parseCoachCommand, resolveCoachMove } from '../../domain/intelligentCoach';

interface VarMove { uci: string; san: string; fen: string; }
interface Variation { fromIdx: number; moves: VarMove[]; }

const TIER_GLYPH: Record<string, string> = { INACCURACY: '?!', MISTAKE: '?', BLUNDER: '??' };

function BalanceBar({ fen, cp, mate }: { fen: string; cp?: number | null; mate?: number | null }) {
  const end = isGameOver(fen);
  const sign = turnOf(fen) === 'WHITE' ? 1 : -1;
  let label: string, fill: number;
  if (end || mate) {
    const winner = end ? (end === 'CHECKMATE' ? -sign : 0) : Math.sign(mate!) * sign;
    fill = winner > 0 ? 100 : winner < 0 ? 0 : 50;
    label = !winner ? 'Draw' : (winner > 0 ? 'White' : 'Black') + (end ? ' wins' : ' mates in ' + Math.abs(mate!));
  } else {
    if (cp == null || !Number.isFinite(cp)) return null;
    const white = cp * sign;
    fill = winProb(white);
    label = white === 0 ? 'Even' : (white > 0 ? 'White +' : 'Black +') + (Math.abs(white) / 100).toFixed(2);
  }
  return <div className="balance small" role="meter" aria-label="Board balance" aria-valuemin={0} aria-valuemax={100}
    aria-valuenow={Math.round(fill)} aria-valuetext={label}>
    <span className="balance-track"><span style={{ width: fill + '%' }} /></span>{label}
  </div>;
}

function evalText(l: PvLine): string {
  if (l.mate !== null) return `mate in ${Math.abs(l.mate)}${l.mate < 0 ? ' (against side to move)' : ''}`;
  const cp = (l.cp ?? 0) / 100;
  return `${cp >= 0 ? '+' : ''}${cp.toFixed(2)}`;
}

/**
 * Post-game review (§6.1.3, FR-RULE-05): free navigation, side variations on a local copy and engine lines for positions
 * that come from the reviewed game. There is NO free-FEN "set up a position" box (Invariant 5, M-2): every analysis
 * request carries a ReviewAnalysisContext naming the game, the ply the variation starts from and its moves.
 * Only ever rendered for COMPLETED games — IronChessboard guards this.
 */
export function ReviewLayer({ review, orientation, onAnalyse, focusMoveId, focusNonce, focusAfter, branches, showCoach, loadThreats }: { review: ReviewView; orientation: Color; onAnalyse?(fen: string, ctx: ReviewAnalysisContext): Promise<PvLine[]>; focusMoveId?: string; focusNonce?: number; focusAfter?: boolean; branches?: { current: StudyBranch[] }; showCoach?: boolean; loadThreats?: AppServices['positionThreats']; }) {
  const moves = review.moves;
  const [idx, setIdx] = useState(moves.length);
  const [variation, setVariation] = useState<Variation | null>(null);
  const [vIdx, setVIdx] = useState(0);
  const [lines, setLines] = useState<{ key: string; lines: PvLine[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedLines, setSavedLines] = useState<Variation[]>([]);
  useEffect(() => {
    if (!branches) return;
    const all = variation ? [...savedLines, variation] : savedLines;
    branches.current = all.map(line => ({ fromPly: line.fromIdx, moves: line.moves.map(m => m.uci) }));
    return () => { branches.current = []; };
  }, [branches, savedLines, variation]);
  const [command, setCommand] = useState('');
  const [commandError, setCommandError] = useState<string | null>(null);
  const searchId = useRef(0);
  const entry = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (!focusMoveId) return;
    const i = moves.findIndex((m) => m.id === focusMoveId);
    if (i >= 0) { setIdx(focusAfter ? i + 1 : i); setVariation(null); setLines(null); }
    // The committed move sequence is fixed; refreshed analysis metadata must not reset board navigation.
  }, [focusMoveId, focusNonce, focusAfter]);

  const mainFen = (i: number) => (i === 0 ? review.startingFen : moves[i - 1]!.fenAfter);
  const baseFen = (variation ? (vIdx === 0 ? mainFen(variation.fromIdx) : variation.moves[vIdx - 1]!.fen) : mainFen(idx));
  const ctx: ReviewAnalysisContext = variation
    ? { gameId: review.game.id, fromPly: variation.fromIdx, variation: variation.moves.slice(0, vIdx).map((m) => m.uci) }
    : { gameId: review.game.id, fromPly: idx };
  const threats = useThreatOverlay(loadThreats, loadThreats ? { kind: 'REVIEW', fen: baseFen, context: ctx } : undefined);
  const analysisKey = JSON.stringify(ctx);
  const visibleLines = lines?.key === analysisKey ? lines.lines : null;
  const confirmedLines = visibleLines ?? (variation ? [] : moves[idx]?.engineLines ?? []);
  const positionCoach = showCoach ? coachPosition(baseFen, confirmedLines) : null;
  const dests = useMemo(() => legalDests(baseFen), [baseFen]);
  const lastMove = useMemo<[string, string] | undefined>(() => {
    const u = variation && vIdx > 0 ? variation.moves[vIdx - 1]!.uci : !variation && idx > 0 ? moves[idx - 1]!.uci : undefined;
    return u ? [u.slice(0, 2), u.slice(2, 4)] : undefined;
  }, [variation, vIdx, idx, moves]);

  const onUciMove = (uci: string) => {
    const r = applyUci(baseFen, uci);
    if (!r) return;
    if (!variation) { setVariation({ fromIdx: idx, moves: [{ uci, ...r }] }); setVIdx(1); return; }
    setVariation({ ...variation, moves: [...variation.moves.slice(0, vIdx), { uci, ...r }] });
    setVIdx(vIdx + 1);
  };
  const onBoardMove = (orig: string, dest: string) => onUciMove(boardMoveToUci(baseFen, orig, dest));

  const nav = (to: 'first' | 'prev' | 'next' | 'last') => {
    if (variation) {
      const max = variation.moves.length;
      setVIdx(to === 'first' ? 0 : to === 'last' ? max : to === 'prev' ? Math.max(0, vIdx - 1) : Math.min(max, vIdx + 1));
    } else {
      setIdx(to === 'first' ? 0 : to === 'last' ? moves.length : to === 'prev' ? Math.max(0, idx - 1) : Math.min(moves.length, idx + 1));
    }
  };

  const analyse = async () => {
    if (!onAnalyse) return;
    setError(null);
    const mine = ++searchId.current;
    try {
      const result = await onAnalyse(baseFen, ctx);
      if (mine === searchId.current) setLines({ key: analysisKey, lines: result });
    } catch (e) { if (mine === searchId.current) setError(errorText(e)); }
  };
  const runCommand = () => {
    setCommandError(null);
    const request = parseCoachCommand(command);
    if (!request) { setCommandError('Try one of the commands shown below.'); return; }
    if (request.kind === 'MOVE') {
      const uci = resolveCoachMove(baseFen, request.notation);
      if (!uci) { setCommandError('That move is not legal here.'); return; }
      onUciMove(uci);
    } else if (request.kind === 'PLY') {
      if (request.ply > moves.length) { setCommandError('That move is past the end of the game.'); return; }
      setVariation(null); setVIdx(0); setIdx(request.ply);
    } else if (request.kind === 'FIRST') nav('first');
    else if (request.kind === 'LAST') nav('last');
    else if (request.kind === 'NEXT') nav('next');
    else if (request.kind === 'PREVIOUS') nav('prev');
    else if (onAnalyse) void analyse();
    setCommand('');
  };

  const currentMove = !variation && idx > 0 ? moves[idx - 1] : undefined;
  // Saved scores use the mover's perspective. The last mover is opposite the side to play.
  const recordedCp = variation ? null : moves[idx]?.evalBeforeCp ??
    (currentMove?.evalAfterCp == null ? null : -currentMove.evalAfterCp);
  const autopsy = currentMove ? review.autopsies.find((a) => a.moveId === currentMove.id) : undefined;
  const focused = focusMoveId && !variation && moves[idx]?.id === focusMoveId ? review.autopsies.find((a) => a.moveId === focusMoveId) : undefined;
  const focusedMove = focusMoveId && !variation && moves[idx]?.id === focusMoveId ? moves[idx] : undefined;
  const bestUci = focusedMove?.bestMoveSan ? sanToUci(focusedMove.fenBefore, focusedMove.bestMoveSan) : null;
  const decision = showCoach && (focused || autopsy) ? coachDecision((focused ?? autopsy)!.output.factSheet, (focusedMove ?? currentMove)?.timeFlag) : null;

  return (
    <div className="review-layer">
      <div className="review-status small" role="status">
        {variation ? 'Your line' : moves.length === 0 ? 'Try a move.' : idx === 0 ? 'Starting position' : `Move ${idx} of ${moves.length}`}
      </div>
      {showCoach && <BalanceBar fen={baseFen} cp={visibleLines?.[0]?.cp ?? recordedCp ?? confirmedLines[0]?.cp} mate={confirmedLines[0]?.mate} />}
      <BoardSurface fen={baseFen} orientation={orientation} movableColor={turnOf(baseFen)} dests={dests} draggable showDests
        lastMove={lastMove} arrows={threats.active ? threats.arrows : focused?.output.factSheet.board_arrows ?? (bestUci ? [{ orig: bestUci.slice(0, 2), dest: bestUci.slice(2, 4), brush: 'green' }] : autopsy?.output.factSheet.board_arrows ?? [])} onMove={onBoardMove} label="Review board" allowDraw />
      <div className="review-nav row" aria-label="Review navigation">
        <button type="button" className="btn" aria-label="First move" onClick={() => nav('first')}>⏮</button>
        <button type="button" className="btn" aria-label="Previous move" onClick={() => nav('prev')}>◀</button>
        <button type="button" className="btn" aria-label="Next move" onClick={() => nav('next')}>▶</button>
        <button type="button" className="btn" aria-label="Last move" onClick={() => nav('last')}>⏭</button>
      </div>
      <ThreatOverlay controls={threats} />
      <details className="options move-entry" ref={entry}><summary>Type a move</summary><BlindKeypad fen={baseFen} onSubmit={(uci) => { onUciMove(uci); if (entry.current) entry.current.open = false; }} /></details>
      <div className="row">
        {variation && <button type="button" className="btn" onClick={() => { setVariation(null); setVIdx(0); }}>Back to game line</button>}
        {onAnalyse && <button type="button" className="btn" onClick={() => void analyse()}>Show engine lines</button>}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {(variation || savedLines.length > 0) && <details className="options"><summary>Your lines</summary><div className="options-body">
        {variation && <button type="button" className="btn" onClick={() => {
          const signature = JSON.stringify(variation);
          if (!savedLines.some((line) => JSON.stringify(line) === signature)) setSavedLines([...savedLines, { fromIdx: variation.fromIdx, moves: variation.moves.slice() }]);
        }}>Keep this line on the board</button>}
        <div className="choice-list">{savedLines.map((line, i) => <button type="button" className="btn" key={i} onClick={() => { setVariation({ ...line, moves: line.moves.slice() }); setVIdx(line.moves.length); setLines(null); }}>
          {i + 1}. {line.moves.map((m) => m.san).join(' ')}
        </button>)}</div>
      </div></details>}
      {visibleLines && (
        <ol className="engine-lines" aria-label="Engine lines">
          {visibleLines.map((l) => <li key={l.multipv}><strong>{evalText(l)}</strong> <code>{uciLineToSan(baseFen, l.moves).join(' ')}</code> <span className="muted small">depth {l.depth}</span></li>)}
        </ol>
      )}
      {currentMove?.tier && TIER_GLYPH[currentMove.tier] && <p className="small">This move was marked <strong>{currentMove.san}{TIER_GLYPH[currentMove.tier]}</strong> — see its explanation below.</p>}
      <div className="move-list" aria-label="Moves">
        {moves.map((m, i) => (
          <button key={m.id} type="button" className={`mv-btn${!variation && idx === i + 1 ? ' mv-current' : ''}${m.isRootCause ? ' mv-root' : ''}`}
            onClick={() => { setVariation(null); setIdx(i + 1); }}>
            {m.side === 'WHITE' ? `${fullMoveNumberAtPly(review.startingFen, m.ply)}. ` : i === 0 ? `${fullMoveNumberAtPly(review.startingFen, m.ply)}… ` : ''}{m.san}{m.tier ? TIER_GLYPH[m.tier] ?? '' : ''}
          </button>
        ))}
        {variation && <span className="variation">({variation.moves.map((m) => m.san).join(' ')})</span>}
      </div>
      {positionCoach && <details className="options"><summary>Coach this position</summary><div className="options-body">
        <p className="small"><strong>Try first.</strong> {positionCoach.plan.immediate}</p>
        <p className="small"><strong>Longer plan.</strong> {positionCoach.plan.longTerm}</p>
        {positionCoach.risk.reasons.length > 0 && <details className="options"><summary>What to watch for</summary><ul className="plain small">{positionCoach.risk.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul></details>}
        {decision && <div className="card"><p className="small"><strong>Possible missed idea.</strong> {decision.estimate}</p>
          {decision.evidence.map((evidence) => <p className="small muted" key={evidence}>{evidence}</p>)}
          {decision.skills.length > 0 && <p className="small">Practise {decision.skills.join(', ')}.</p>}
        </div>}
        {positionCoach.candidates.length > 0 && <details className="options"><summary>Compare moves</summary>
          {positionCoach.practicalReason && <p className="small">{positionCoach.practicalReason}</p>}
          {positionCoach.candidates.map((candidate) => <div className="card" key={candidate.uci}>
            <button type="button" className="btn" onClick={() => onUciMove(candidate.uci)}>Try {candidate.san}</button>
            <p className="small muted">{candidate.pvSan.join(' ')}</p>
            {[...candidate.pros, ...candidate.cons].map((point) => <p className="small" key={point}>{point}</p>)}
          </div>)}
        </details>}
        <form onSubmit={(e) => { e.preventDefault(); runCommand(); }}>
          <label className="field">Board command<input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="Go to the start" maxLength={100} /></label>
          <p className="small muted">{COACH_COMMAND_EXAMPLES.join(' · ')}</p>
          <button type="submit" className="btn" disabled={!command.trim()}>Run command</button>
          {commandError && <p className="error" role="alert">{commandError}</p>}
        </form>
      </div></details>}
    </div>
  );
}
