import { useState } from 'react';
import { sanToUci } from '../../ui/chess';

const PIECES = ['K', 'Q', 'R', 'B', 'N'];
const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const RANKS = ['1', '2', '3', '4', '5', '6', '7', '8'];

/** Algebraic move entry for Blind mode (FR-MID-03). Works with an external keyboard too (NFR-A11Y). */
export function BlindKeypad({ fen, disabled, requiredOrigin, onSubmit }: { fen: string; disabled?: boolean; requiredOrigin?: string | null; onSubmit(uci: string, san: string): void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = (s: string) => { setText((t) => t + s); setError(null); };
  const submit = () => {
    const uci = sanToUci(fen, text);
    if (!uci) { setError(`"${text}" is not a legal move here. Try again.`); return; }
    if (requiredOrigin && uci.slice(0, 2) !== requiredOrigin) {
      setError(`You touched the piece on ${requiredOrigin}. Type a move for that piece.`);
      return;
    }
    onSubmit(uci, text);
    setText('');
  };
  return (
    <div className="keypad" aria-label="Move keypad">
      <form className="keypad-entry" onSubmit={(e) => { e.preventDefault(); if (!disabled) submit(); }}>
        <input aria-label="Move in algebraic notation" placeholder="e.g. Nf3, exd5, O-O" value={text} disabled={disabled}
          onChange={(e) => { setText(e.target.value); setError(null); }} autoComplete="off" autoCapitalize="off" spellCheck={false} />
        <button type="submit" className="btn btn-primary" disabled={disabled || !text}>Submit move</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="keypad-grid">
        {PIECES.map((k) => <button key={k} type="button" className="key" disabled={disabled} onClick={() => add(k)}>{k}</button>)}
        <button type="button" className="key" disabled={disabled} onClick={() => add('x')}>x</button>
        <button type="button" className="key" disabled={disabled} onClick={() => add('=')}>=</button>
        <button type="button" className="key" disabled={disabled} onClick={() => add('O-O')}>O-O</button>
        <button type="button" className="key" disabled={disabled} onClick={() => add('O-O-O')}>O-O-O</button>
        {FILES.map((k) => <button key={k} type="button" className="key" disabled={disabled} onClick={() => add(k)}>{k}</button>)}
        {RANKS.map((k) => <button key={k} type="button" className="key" disabled={disabled} onClick={() => add(k)}>{k}</button>)}
        <button type="button" className="key" disabled={disabled || !text} onClick={() => { setText((t) => t.slice(0, -1)); setError(null); }} aria-label="Backspace">⌫</button>
        <button type="button" className="key key-wide" disabled={disabled || !text} onClick={() => { setText(''); setError(null); }} aria-label="Clear typed text">Clear</button>
      </div>
    </div>
  );
}
