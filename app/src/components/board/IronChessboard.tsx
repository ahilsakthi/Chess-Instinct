import type { StudyBranch } from '../../services/studyService';
// IronChessboard (BRD §6.1). Modes:
//  LIVE     — tournament modes: no take-back / hint / eval / lines; optional touch-move lock; draw claim only when legal.
//  COACHING — live play plus the coaching pause (autopsy sheet, read-only sandbox, resume to the committed FEN).
//  REVIEW   — only for COMPLETED games: free navigation, local side variations, position setup, engine lines.
//  BLIND    — dragging disabled; algebraic keypad / silent taps; optional fading board (pieces hidden after 60 s).
// Invariant 2: this file deliberately contains no move-reversal control or code path.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ClaimableDraw } from '../../shared/ports';
import type { BoardArrow, Color, PvLine } from '../../shared/types';
import { boardMoveToUci, isPromotion, legalDests, turnOf } from '../../ui/chess';
import type { AppServices, CoachingPause, ExplanationReport, GameStatus, ReviewAnalysisContext, ReviewView, SandboxLine } from '../../ui/services';
import { BlindKeypad } from './BlindKeypad';
import { BoardSurface } from './BoardSurface';
import { CoachingLayer } from './CoachingLayer';
import { ReviewLayer } from './ReviewLayer';
import {useQueuedPremove,type PremoveSession} from './queuedPremove';
import type { StudyMark } from '../../domain/studyMarks';

export type BoardMode = 'LIVE' | 'COACHING' | 'REVIEW' | 'BLIND' | 'STUDY';
export const FADE_AFTER_MS = 60_000;

export interface IronChessboardProps {
  mode: BoardMode;
  fen: string;
  orientation?: Color;
  /** Side the player moves (defaults to orientation). */
  playerColor?: Color;
  /** False while waiting for the engine, paused, or game over. */
  interactive?: boolean;
  lastMove?: [string, string];
  onMove?(uci: string): void;
  resyncKey?: number;
  endFeedback?: boolean;
  premoves?:PremoveSession;
  arrows?: BoardArrow[];
  marks?: StudyMark[];
  allowDraw?: boolean;
  // LIVE / COACHING
  touchMoveStrict?: boolean;
  claimable?: ClaimableDraw[];
  onClaimDraw?(rule: ClaimableDraw): void;
  // COACHING
  coaching?: CoachingPause | null;
  onLoadSandbox?(moveId: string): Promise<SandboxLine>;
  onResumeLive?(): void;
  onReport?(r: ExplanationReport): Promise<void>;
  // REVIEW
  gameStatus?: GameStatus;
  review?: ReviewView | null;
  reviewFocusMoveId?: string;
  reviewFocusNonce?: number;
  reviewFocusAfter?: boolean;
  reviewBranches?: { current: StudyBranch[] };
  reviewCoach?: boolean;
  reviewThreats?: AppServices['positionThreats'];
  onAnalyse?(fen: string, ctx: ReviewAnalysisContext): Promise<PvLine[]>;
  // BLIND
  fading?: boolean;
  fadeAfterMs?: number;
  /** BLIND: position the typed move is played from when it differs from the shown board (announced moves). */
  inputFen?: string;
  children?: ReactNode;
}

const DRAW_LABEL: Record<ClaimableDraw, string> = { THREEFOLD: 'threefold repetition', FIFTY_MOVE: '50-move rule' };

export function IronChessboard(props: IronChessboardProps) {
  const { mode } = props;
  const orientation = props.orientation ?? props.playerColor ?? 'WHITE';

  if (mode === 'REVIEW') {
    if (props.gameStatus !== 'COMPLETED' || !props.review) {
      return (
        <div className="iron-board mode-review-locked" data-mode="REVIEW">
          <BoardSurface fen={props.fen} orientation={orientation} movableColor={null} dests={EMPTY} draggable={false} showDests={false} label="Locked board" />
          <p className="banner" role="status">Review opens when the game ends.</p>
        </div>
      );
    }
    return (
      <div className="iron-board" data-mode="REVIEW">
        <ReviewLayer key={props.review.game.id} branches={props.reviewBranches} review={props.review} orientation={orientation} onAnalyse={props.onAnalyse} focusMoveId={props.reviewFocusMoveId} focusNonce={props.reviewFocusNonce} focusAfter={props.reviewFocusAfter} showCoach={props.reviewCoach} loadThreats={props.reviewThreats} />
      </div>
    );
  }

  if (mode === 'COACHING' && props.coaching) {
    return (
      <div className="iron-board" data-mode="COACHING">
        <CoachingLayer pause={props.coaching} orientation={orientation} onLoadSandbox={props.onLoadSandbox}
          onResumeLive={props.onResumeLive} onReport={props.onReport} />
      </div>
    );
  }

  return <PlayBoard {...props} orientation={orientation} />;
}

const EMPTY = new Map<string, string[]>();

/** LIVE, COACHING (between pauses) and BLIND play surface. */
function PlayBoard(props: IronChessboardProps & { orientation: Color }) {
  const { mode, fen, orientation } = props;
  const playerColor = props.playerColor ?? orientation;
  const blind = mode === 'BLIND';
  const logicFen = blind && props.inputFen ? props.inputFen : fen;
  const keypadOnly = logicFen !== fen;
  const canMove = (props.interactive ?? true) && turnOf(logicFen) === playerColor;
  const premove=useQueuedPremove({session:props.premoves,allowed:mode==='COACHING' && !props.touchMoveStrict && !keypadOnly,fen,playerColor,ready:canMove,onMove:props.onMove});
  const fullDests = useMemo(() => legalDests(fen), [fen]);

  // Touch-move (FR-RULE-02): first touched piece with a legal move becomes the only movable piece.
  const [touched, setTouched] = useState<string | null>(null);
  const [promo, setPromo] = useState<{ orig: string; dest: string;premoveToken?:number } | null>(null);
  const [promotionResync, setPromotionResync] = useState(0);
  const moveEntry = useRef<HTMLDetailsElement>(null);
  useEffect(() => { setPromo(null); }, [fen]);
  useEffect(()=>{setPromo((current)=>current?.premoveToken!==undefined && current.premoveToken!==premove.token?null:current);},[premove.token]);
  useEffect(() => { setTouched(null); }, [fen]);
  const dests = useMemo(() => {
    if (!touched) return fullDests;
    const d = fullDests.get(touched);
    return d ? new Map([[touched, d]]) : fullDests;
  }, [fullDests, touched]);

  // Fading board (FR-MID-03): pieces hidden after fadeAfterMs.
  const [hidden, setHidden] = useState(false);
  const fadeMs = props.fadeAfterMs ?? FADE_AFTER_MS;
  useEffect(() => {
    setHidden(false);
    if (!blind || !props.fading) return;
    const t = setTimeout(() => setHidden(true), fadeMs);
    return () => clearTimeout(t);
  }, [blind, props.fading, fadeMs, fen]);

  const onSelect = (key: string) => {
    if (!props.touchMoveStrict || blind || !canMove) return;
    // Chessground allows selection even for pieces excluded from its destination map.
    if (touched) return fullDests.get(touched)?.includes(key) ? undefined : touched;
    if (fullDests.has(key)) setTouched(key);
  };
  // A pawn reaching the last rank is not an automatic queen: the player picks the piece (FR-RULE-03). The board waits on
  // that choice, so the move is not committed until they pick.
  const onBoardMove = (orig: string, dest: string) => {
    if (isPromotion(fen, orig, dest)) { setPromo({ orig, dest }); return; }
    props.onMove?.(boardMoveToUci(fen, orig, dest));
  };
  const claimable = mode === 'LIVE' || mode === 'COACHING' ? props.claimable ?? [] : [];

  return (
    <div className="iron-board" data-mode={mode}>
      <BoardSurface fen={fen} orientation={orientation} movableColor={canMove && !keypadOnly ? playerColor : null} dests={dests}
        premoveColor={premove.canQueue?playerColor:undefined} premoveToken={premove.token}
        onPremove={(orig,dest,token)=>{if(!premove.canQueue || !premove.isCurrent(token))return;if(isPromotion(fen,orig,dest)){const nextToken=premove.cancel();setPromo({orig,dest,premoveToken:nextToken});}else{setPromo(null);premove.queue(orig+dest,token);}}}
        onCancelPremove={(token)=>{if(premove.isCurrent(token)){premove.clearCandidate();setPromo(null);}}}
        draggable={!blind} showDests={!blind} lastMove={blind ? undefined : props.lastMove} arrows={props.arrows}
        hidePieces={blind && hidden} onMove={onBoardMove} onSelect={onSelect} resyncKey={(props.resyncKey ?? 0) + promotionResync}
        marks={mode==='STUDY'?props.marks:undefined}
        allowDraw={mode === 'STUDY' && (props.allowDraw ?? true)}
        endFeedback={props.endFeedback}
        forwardFeedbackOnly={mode!=='STUDY'}
        label={blind ? 'Blind board' : 'Game board'} />
      {premove.queued && <div className="row"><p className="small" role="status">Move queued.</p><button type="button" className="btn btn-small" onClick={()=>premove.cancel()}>Cancel queued move</button></div>}
      {premove.notice && <p className="small" role="status">{premove.notice}</p>}
      {props.touchMoveStrict && !blind && (
        <p className="small muted" role="status">
          Touch-move is on{touched ? `: you must move the piece on ${touched}.` : '.'}
        </p>
      )}
      {blind && hidden && <p className="small muted" role="status">Pieces hidden.</p>}
      {blind && <BlindKeypad fen={logicFen} disabled={!canMove} onSubmit={(uci) => props.onMove?.(uci)} />}
      {!blind && props.onMove && <details className="options move-entry" ref={moveEntry}><summary>Type a move</summary>
        <BlindKeypad key={logicFen} fen={logicFen} disabled={!canMove} requiredOrigin={props.touchMoveStrict ? touched : null}
          onSubmit={(uci) => { props.onMove?.(uci); if (moveEntry.current) moveEntry.current.open = false; }} />
      </details>}
      {claimable.length > 0 && (
        <div className="draw-claim row">
          {claimable.map((rule) => (
            <span key={rule} className="draw-claim-item">
              <button type="button" className="btn btn-big" onClick={() => props.onClaimDraw?.(rule)}>Claim draw ({DRAW_LABEL[rule]})</button>
            </span>
          ))}
        </div>
      )}
      {promo && (
        <div className="promotion-choice" role="group" aria-label="Choose the piece to promote to">
          <p className="small">Your pawn reached the last rank. Which piece should it become?</p>
          <div className="row">
            {([['q', 'Queen'], ['r', 'Rook'], ['b', 'Bishop'], ['n', 'Knight']] as const).map(([piece, label]) => (
              <button key={piece} type="button" className="btn btn-big" disabled={promo.premoveToken!==undefined?(!premove.canQueue || !premove.isCurrent(promo.premoveToken)):!canMove}
                onClick={() => { const chosen = promo.orig + promo.dest + piece;if(promo.premoveToken!==undefined)premove.queue(chosen,promo.premoveToken);else props.onMove?.(chosen);setPromo(null); }}>{label}</button>
            ))}
          </div>
          <button type="button" className="btn small" onClick={() => {if(promo.premoveToken!==undefined)premove.cancel();setPromo(null);setPromotionResync((n) => n + 1); }}>Cancel the move</button>
        </div>
      )}
      {props.children}
    </div>
  );
}
