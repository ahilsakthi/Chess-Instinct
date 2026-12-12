import type { ClockState, Color } from '../../shared/types';
import { useEffect,useRef } from 'react';
import { playChessFeedback } from './moveSound';
import { useNow } from '../../ui/hooks';
import type { GameStatus } from '../../ui/services';
import { displayOpponent } from '../common/names';

export function formatClock(ms: number): string {
  const t = Math.max(0, ms);
  const totalSec = Math.floor(t / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  if (t < 10_000) return `${m}:${String(s).padStart(2, '0')}.${Math.floor((t % 1000) / 100)}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function displayedMs(clock: ClockState, side: Color, turn: Color, now: number, status: GameStatus): number {
  const base = side === 'WHITE' ? clock.whiteMs : clock.blackMs;
  if (status !== 'ACTIVE' || !clock.runningSince || side !== turn) return base;
  return Math.max(0, base - Math.max(0, now - Date.parse(clock.runningSince)));
}

/** Both clocks; "frozen" when runningSince is null during an active game (D-17). */
export function Clocks({ clock, turn, playerColor, status, opponentName, playerName = 'You',notifyBoth=false,gameId }: {
  clock: ClockState; turn: Color; playerColor: Color; status: GameStatus; opponentName?: string; playerName?: string; notifyBoth?: boolean; gameId?: string;
}) {
  const running = status === 'ACTIVE' && !!clock.runningSince;
  const now = useNow(running);
  const warned=useRef(new Set<Color>());
  useEffect(()=>{warned.current.clear();},[gameId]);
  useEffect(()=>{
    // Match the existing30-second visual warning, once per side/game; increments cannot nag repeatedly.
    const ms=displayedMs(clock,turn,turn,now,status);
    if (running && (notifyBoth || turn===playerColor) && ms>0 && ms<=30_000 && document.visibilityState!=='hidden' && !warned.current.has(turn)) {
      warned.current.add(turn);playChessFeedback('low-clock');
    }
  },[clock,turn,playerColor,status,now,running,notifyBoth]);
  const frozen = status === 'ACTIVE' && !clock.runningSince;
  const opp: Color = playerColor === 'WHITE' ? 'BLACK' : 'WHITE';
  const face = (side: Color, label: string) => {
    const active = status === 'ACTIVE' && side === turn;
    const ms = displayedMs(clock, side, turn, now, status);
    return (
      <div className={`clock${active ? ' clock-active' : ''}${ms < 30_000 ? ' clock-low' : ''}`} aria-label={`${label} clock`}>
        <span className="clock-label">{label}</span>
        <span className="clock-time" data-testid={`clock-${side.toLowerCase()}`}>{formatClock(ms)}</span>
      </div>
    );
  };
  return (
    <div className="clocks">
      {face(opp, displayOpponent(opponentName))}
      {frozen && <span className="clock-frozen" role="status" aria-label="Clocks frozen">❄ Frozen</span>}
      {face(playerColor, playerName)}
    </div>
  );
}
