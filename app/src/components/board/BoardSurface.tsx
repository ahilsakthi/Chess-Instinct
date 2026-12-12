import { useContext, useEffect, useMemo, useRef } from 'react';
import type { Key } from '@lichess-org/chessground/types';
import type { BoardArrow, Color } from '../../shared/types';
import { isCheck, toCg, turnOf } from '../../ui/chess';
import { BOARD_DRAW_BRUSHES, BoardAdapterContext, type BoardAdapter, type BoardConfig } from './boardAdapter';
import { playChessFeedback, soundForPosition } from './moveSound';
import type { StudyMark } from '../../domain/studyMarks';

export interface BoardSurfaceProps {
  fen: string;
  orientation: Color;
  /** Side allowed to move pieces, or null for a view-only board. */
  movableColor: Color | null;
  dests: Map<string, string[]>;
  draggable: boolean;
  showDests: boolean;
  lastMove?: [string, string];
  arrows?: BoardArrow[];
  hidePieces?: boolean;
  onMove?(orig: string, dest: string): void;
  /** Return a required origin to restore after an invalid selection. */
  onSelect?(key: string): string | void;
  /** Bump to force the board back to `fen` (e.g. after a rejected move). */
  resyncKey?: number;
  label?: string;
  allowDraw?: boolean;
  marks?: StudyMark[];
  marking?: boolean;
  /** Live game's status transition owns its single end cue, including resignation/flag. */
  endFeedback?: boolean;
  forwardFeedbackOnly?: boolean;
  premoveColor?:Color;
  premoveToken?:number;
  onPremove?(orig:string,dest:string,token:number):void;
  onCancelPremove?(token:number):void;
}

export function BoardSurface(p: BoardSurfaceProps) {
  const el = useRef<HTMLDivElement>(null);
  const adapter = useRef<BoardAdapter | null>(null);
  const factory = useContext(BoardAdapterContext);
  const onMove = useRef(p.onMove);
  const onSelect = useRef(p.onSelect);
  const onPremove=useRef(p.onPremove),onCancelPremove=useRef(p.onCancelPremove);
  onPremove.current=p.onPremove;onCancelPremove.current=p.onCancelPremove;
  onMove.current = p.onMove;
  onSelect.current = p.onSelect;
  const previousFen = useRef(p.fen);
  useEffect(() => {
    if (previousFen.current !== p.fen) {
      try {
        const ply=(fen:string)=>{const fields=fen.split(' ');return (Number(fields[5])-1)*2+(fields[1]==='b'?1:0);};
        // Live optimistic rollback and authoritative same-ply resync are display corrections, not new moves.
        if (!p.forwardFeedbackOnly || ply(p.fen)>ply(previousFen.current)) {
          const cue=soundForPosition(previousFen.current,p.fen);if(cue!=='end' || p.endFeedback!==false)playChessFeedback(cue);
        }
      } catch { /* An invalid display position has no feedback. */ }
      previousFen.current = p.fen;
    }
  }, [p.fen,p.endFeedback,p.forwardFeedbackOnly]);

  const arrowsKey = JSON.stringify(p.arrows ?? []);
  const marksKey = JSON.stringify(p.marks ?? []);
  const config = useMemo<BoardConfig>(() => ({
    fen: p.fen,
    orientation: toCg(p.orientation),
    turnColor: toCg(turnOf(p.fen)),
    check: isCheck(p.fen),
    lastMove: p.lastMove as Key[] | undefined,
    coordinates: true,
    coordinatesOnSquares: false,
    viewOnly: false,
    disableContextMenu: true,
    autoCastle: true,
    highlight: { lastMove: true, check: true },
    animation: { enabled: true, duration: 150 },
    movable: {
      free: false,
      color: p.marking ? undefined : p.movableColor ? toCg(p.movableColor) : p.premoveColor?toCg(p.premoveColor):undefined,
      dests: (p.movableColor ? p.dests : new Map()) as Map<Key, Key[]>,
      showDests: p.showDests,
      events: { after: (orig, dest) => { if (!p.marking) onMove.current?.(orig, dest); } },
    },
    premovable: { enabled: !!p.premoveColor,showDests:false,events:{set:(orig,dest)=>onPremove.current?.(orig,dest,p.premoveToken??0),unset:()=>onCancelPremove.current?.(p.premoveToken??0)} },
    predroppable: { enabled: false },
    draggable: { enabled: p.draggable && !p.marking, showGhost: true },
    selectable: { enabled: true },
    events: { select: (key) => {
      const required = onSelect.current?.(key);
      if (required) adapter.current?.set({ selected: required as Key });
    } },
    drawable: {
      enabled: p.allowDraw ?? false, visible: true,
      brushes: BOARD_DRAW_BRUSHES,
      ...(p.marks===undefined?{}:{shapes: p.marks.map(mark => ({...mark,orig:mark.orig as Key,dest:mark.dest as Key|undefined}))}),
      autoShapes: (p.arrows ?? []).map((a) => ({ orig: a.orig as Key, dest: a.dest as Key, brush: a.brush })),
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [p.fen, p.orientation, p.movableColor,p.premoveColor,p.premoveToken, p.dests, p.draggable, p.showDests, p.lastMove?.[0], p.lastMove?.[1], arrowsKey, marksKey, p.marking, p.resyncKey, p.allowDraw]);

  useEffect(() => {
    if (!el.current) return;
    adapter.current = factory(el.current, config);
    return () => { adapter.current?.destroy(); adapter.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [factory]);

  const first = useRef(true);
  const configuredFen = useRef(p.fen);
  // Cancel against the old callback generation before installing the next config. Chessground defers unset events.
  useEffect(()=>{adapter.current?.cancelPremove?.();},[p.premoveToken,p.premoveColor]);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    // Typed moves bypass Chessground's own unselect. Keep taps across same-position
    // updates (including strict destination filtering), never across a new position.
    adapter.current?.set(configuredFen.current === p.fen ? config : { ...config, selected: undefined });
    configuredFen.current = p.fen;
  }, [config, p.fen]);

  return (
    <div className={`board-frame${p.hidePieces ? ' pieces-hidden' : ''}`} data-pieces-hidden={p.hidePieces ? 'true' : 'false'}
      data-draggable={p.draggable ? 'true' : 'false'} aria-label={p.label ?? 'Chess board'} role="img">
      <div ref={el} className="board cg-board-host" data-testid="board" />
    </div>
  );
}
