// The strip under the board: one state line, one watch line, and a Hint button that gives a little more each press.
import { useState } from 'react';

/** The hint ladder for a game: two pointers, then nothing more, because a live game never names a move. */
export const GAME_HINTS = [
  'Look at the piece doing the least. Where would it be happier?',
  'Is something of theirs guarding the square you want? Can you make it move first?',
];

export function Hint({ lines, hidden }: { lines: string[]; hidden?: boolean }) {
  const [n, setN] = useState(0);
  if (hidden) return null;
  const done = n >= lines.length;
  return (
    <div className="hint-row">
      <button type="button" className="btn btn-small" disabled={done} onClick={() => setN(n + 1)}>
        {done ? 'No more hints for this move.' : 'Hint'}
      </button>
      {n > 0 && <p className="guidance-watch hint-text">{lines[n - 1]}</p>}
    </div>
  );
}

export function Guidance({ state, watch, hint, hintHidden, positionKey }: { state: string; watch?: string | null; hint?: string[]; hintHidden?: boolean; positionKey?: string }) {
  return (
    <div className="guidance" aria-live="polite">
      <p className="guidance-state">{state}</p>
      {watch && <p className="guidance-watch">{watch}</p>}
      {hint && <Hint key={positionKey} lines={hint} hidden={hintHidden} />}
    </div>
  );
}
