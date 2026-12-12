import { useEffect,useRef } from 'react';
import type { GameStatus } from '../../ui/services';
import { playChessFeedback } from './moveSound';
import type { Color } from '../../shared/types';

/** A result is signalled once when this displayed game ends, never when opening its history. */
export function useGameEndFeedback(gameId: string,status: GameStatus): void {
  const previous=useRef({gameId,status});
  useEffect(()=>{
    if (previous.current.gameId===gameId && previous.current.status==='ACTIVE' && status==='COMPLETED') playChessFeedback('end');
    previous.current={gameId,status};
  },[gameId,status]);
}

/** Only the cue deadline is projected from a stream sample; shown clocks/results stay authoritative. */
export function useLowClockFeedback(gameId: string,side: Color | null,remainingMs: number,active: boolean,sample?: object): void {
  const warned=useRef({gameId,sides:new Set<Color>()});
  useEffect(()=>{
    if (warned.current.gameId!==gameId) warned.current={gameId,sides:new Set<Color>()};
    if (!active || !side || remainingMs<=0 || warned.current.sides.has(side)) return;
    const warn=()=>{
      if (document.visibilityState==='hidden' || warned.current.sides.has(side)) return;
      warned.current.sides.add(side);playChessFeedback('low-clock');
    };
    if (remainingMs<=30_000) {warn();return;}
    const timer=setTimeout(warn,remainingMs-30_000);
    return ()=>clearTimeout(timer);
  },[gameId,side,remainingMs,active,sample]);
}
