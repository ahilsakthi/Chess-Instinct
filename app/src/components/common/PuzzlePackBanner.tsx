// First-run puzzle import (C-3, FR-TAC-01): the bundled rating-sliced pack is copied into the database in the background.
// NO_PACK only describes the optional manifest. The compact bank and saved puzzles can still be playable.
import { usePuzzlePack } from '../../ui/hooks';

export function puzzlePackMessage(p: { status: string; imported: number; total: number; error?: string | undefined }): { tone: 'busy' | 'error'; text: string } | null {
  switch (p.status) {
    case 'IMPORTING': {
      const pct = p.total > 0 ? ` ${Math.min(100, Math.floor((p.imported / p.total) * 100))}%` : '';
      return { tone: 'busy', text: `Preparing puzzles…${pct}` };
    }
    case 'FAILED':
      return { tone: 'error', text: `Puzzles could not be prepared${p.error ? ` (${p.error})` : ''}. Reopen the app to retry.` };
    default:
      return null;
  }
}

export function PuzzlePackBanner() {
  const p = usePuzzlePack();
  const m = puzzlePackMessage(p);
  if (!m) return null;
  return (
    <div className={`banner${m.tone === 'busy' ? '' : ' banner-warn'}`} role={m.tone === 'error' ? 'alert' : 'status'} aria-label="Puzzle pack">
      {m.text}
      {m.tone === 'busy' && p.total > 0 && <progress className="pack-progress" max={p.total} value={p.imported} aria-label="Puzzle import progress" />}
    </div>
  );
}
