// Teaching drill board (SRS, puzzles, journal, middlegame). Answers are committed before feedback; there is no
// retry/take-back of a committed answer (FR-OPEN-04, FR-MID-03).
//  * single-move drills: `onAnswer(uci)`;
//  * multi-move drills (puzzles, blind trees): `onStep(line)` after each of your moves returns the opponent reply to
//    auto-play (or done), then `onComplete(line)` grades the whole line (FR-TAC-04 blind submission, §3.7).
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Color } from '../../shared/types';
import { applyUci, isGameOver, uciLineToSan } from '../../ui/chess';
import { errorText } from '../../ui/hooks';
import type { DrillReply } from '../../ui/services';
import { IronChessboard } from './IronChessboard';

/** correct: null = answer recorded without grading (e.g. calibration test). */
export interface DrillFeedback { correct: boolean | null; text: ReactNode; }

function playAll(fen: string, line: readonly string[]): string {
  let cur = fen;
  for (const u of line) cur = applyUci(cur, u)?.fen ?? cur;
  return cur;
}

/** A move list as a game score: move numbers, and whose move each one is, so the line reads like a score sheet. */
export function scoreLine(startFen: string, sans: string[]): string {
  const f = startFen.split(' ');
  const black = f[1] === 'b';
  let n = Number(f[5] ?? '1') || 1;
  const out: string[] = [];
  sans.forEach((s, i) => {
    const whiteMove = black ? i % 2 === 1 : i % 2 === 0;
    if (whiteMove) out.push(`${n}. ${s}`);
    else { out.push(i === 0 ? `${n}… ${s}` : s); n++; }
  });
  return out.join(' ');
}

export function DrillBoard({ fen, answerFen, playerColor, blind, fading, onAnswer, onStep, onComplete, onNext, nextLabel = 'Next', header, guidance }: {
  fen: string;
  /** Position the answer is played from when it differs from the shown board (blind trees with announced moves). */
  answerFen?: string;
  playerColor: Color; blind?: boolean; fading?: boolean;
  onAnswer?(uci: string): Promise<DrillFeedback>;
  onStep?(line: string[]): Promise<DrillReply>;
  onComplete?(line: string[]): Promise<DrillFeedback>;
  onNext?(): void; nextLabel?: string; header?: ReactNode; /** One plain line under the board: the rule of this drill, or what to do next. */ guidance?: ReactNode;
}) {
  const start = answerFen ?? fen;
  const hiddenTree = blind && (!!onStep || (answerFen !== undefined && answerFen !== fen));
  const [line, setLine] = useState<string[]>([]);
  const [shownFen, setShownFen] = useState(fen);
  const [feedback, setFeedback] = useState<DrillFeedback | null>(null);
  const [pendingLine, setPendingLine] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  useEffect(() => { setShownFen(fen); setLine([]); setFeedback(null); setPendingLine(null); setError(null); }, [fen, answerFen]);
  // On a phone the board fills the screen: bring the verdict and the Next button into view as soon as they exist (PM-02).
  const verdict = useRef<HTMLDivElement>(null);
  useEffect(() => { if (feedback) verdict.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); }, [feedback]);

  const logicFen = playAll(start, line);
  const multi = !!onStep;

  const gradeBuffered = async (answerLine: string[]) => {
    try {
      setFeedback(onComplete ? await onComplete(answerLine) : { correct: null, text: 'Saved.' });
      setPendingLine(null);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const retry = async () => {
    if (!pendingLine || inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setError(null);
    try { await gradeBuffered(pendingLine); }
    finally { inFlight.current = false; setBusy(false); }
  };

  const answer = async (uci: string) => {
    if (inFlight.current || pendingLine || feedback) return;
    inFlight.current = true;
    setBusy(true); setError(null);
    try {
      const after = applyUci(logicFen, uci);
      if (after && !hiddenTree) setShownFen(after.fen);
      if (!multi) {
        if (!onAnswer) throw new Error('No answer handler');
        setFeedback(await onAnswer(uci));
        return;
      }
      if (!after) throw new Error('That move is not legal here.');
      let next = [...line, uci];
      const r = await onStep!(next);
      let endFen = after.fen;
      if (r.replyUci) {
        const afterReply = applyUci(endFen, r.replyUci);
        if (!afterReply) throw new Error('The next move could not be prepared. Try again.');
        next = [...next, r.replyUci];
        endFen = afterReply.fen;
        if (!hiddenTree) setShownFen(endFen);
      }
      setLine(next);
      if (r.done || isGameOver(endFen)) {
        setPendingLine(next);
        await gradeBuffered(next);
      }
    } catch (e) {
      setError(errorText(e));
      if (!hiddenTree) setShownFen(multi ? playAll(start, line) : fen);
    } finally { inFlight.current = false; setBusy(false); }
  };

  const sans = line.length ? uciLineToSan(start, line) : [];
  return (
    <div className="drill">
      {header}
      <IronChessboard mode={blind ? 'BLIND' : 'LIVE'} fen={hiddenTree ? fen : shownFen} playerColor={playerColor} interactive={!feedback && !pendingLine && !busy}
        onMove={(u) => void answer(u)} fading={fading} {...(hiddenTree ? { inputFen: logicFen } : {})} />
      {guidance && <div className="guidance">{guidance}</div>}
      {multi && sans.length > 0 && <p className="small" aria-label="Your line">Your line: {scoreLine(start, sans)}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {pendingLine && !feedback && <button type="button" className="btn" disabled={busy} onClick={() => void retry()}>{busy ? 'Saving answer…' : 'Retry answer'}</button>}
      {feedback && (
        <div ref={verdict} className={`feedback ${feedback.correct === null ? '' : feedback.correct ? 'ok' : 'bad'}`}>
          <div role="status">
            <strong>{feedback.correct === null ? 'Saved.' : feedback.correct ? '✓ Correct' : '✗ Not this time'}</strong> <span>{feedback.text}</span>
          </div>
          {onNext && <div><button type="button" className="btn btn-primary" onClick={onNext}>{nextLabel}</button></div>}
        </div>
      )}
    </div>
  );
}
