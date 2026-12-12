import { positionFromFen } from '../../domain/drawRules';
import { playBoardHaptic,type BoardCue } from '../../platform/boardFeedback';

export type ChessSound = BoardCue;
export function soundForPosition(before: string, after: string): ChessSound {
  const position = positionFromFen(after);
  if (position.isEnd()) return 'end';
  if (position.isCheck()) return 'check';
  const pieces = (fen: string) => fen.split(' ')[0]!.replace(/[^a-z]/gi,'').length;
  return pieces(after) < pieces(before) ? 'capture' : 'move';
}

/** Short bundled tones; optional audio never delays a move, and nothing is downloaded. */
export function playMoveSound(kind: ChessSound = 'move'): void {
  if (document.visibilityState === 'hidden' || document.documentElement.dataset.sound === 'off' || typeof AudioContext === 'undefined') return;
  try {
    const context = new AudioContext();
    const close = () => { void context.close().catch(() => undefined); };
    void context.resume().then(() => {
      // Audio resume may resolve after backgrounding or after the switch was turned off.
      if (document.visibilityState === 'hidden' || document.documentElement.dataset.sound === 'off') { close(); return; }
      const notes = { move: [660],capture: [440,330],check: [784,988],end: [523,659,784],'low-clock': [330,330] }[kind];
      notes.forEach((frequency,i) => {
        const tone = context.createOscillator(), volume = context.createGain(), start = context.currentTime + i * 0.085;
        tone.type = 'sine'; tone.frequency.value = frequency;
        volume.gain.setValueAtTime(0.035,start);
        volume.gain.exponentialRampToValueAtTime(0.001,start + 0.07);
        tone.connect(volume); volume.connect(context.destination);
        if (i === notes.length - 1) tone.onended = close;
        tone.start(start); tone.stop(start + 0.08);
      });
    }).catch(close);
  } catch { /* Audio may be unavailable or disabled by the phone; play continues. */ }
}

export function playChessFeedback(kind: ChessSound): void {
  playMoveSound(kind);
  playBoardHaptic(kind);
}
