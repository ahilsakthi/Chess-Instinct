import { useState } from 'react';
import type { AutopsyOutput } from '../../shared/ports';
import type { ExplanationReport } from '../../ui/services';
import { errorText } from '../../ui/hooks';
import { moveLabelAtPly, STANDARD_START_FEN } from '../../domain/startPosition';

const TIER_LABEL: Record<string, string> = { BEST: 'Best move', GOOD: 'Good move', INACCURACY: 'Inaccuracy', MISTAKE: 'Mistake', BLUNDER: 'Blunder' };

/** 4-layer explanation from templates (§3.4). Every card can be reported. */
export function AutopsyCard({ output, san, ply, startingFen, moveId, onReport, hideHeader }: {
  output: AutopsyOutput; san?: string; ply?: number; /** the game's own starting FEN (labels move numbers correctly for FEN starts) */ startingFen?: string; moveId?: string; onReport?(r: ExplanationReport): Promise<void>; /** the caller already shows the move and the tier, so the card starts at the layers */ hideHeader?: boolean;
}) {
  const fs = output.factSheet;
  const r = output.rendered;
  const tier = fs.error_tier;
  const moveLabel = san ?? fs.played_move_san;
  const moveNo = ply ? `${moveLabelAtPly(startingFen ?? STANDARD_START_FEN, ply)} ` : '';
  if (fs.is_near_equal) return (
    <article className="autopsy judgment" aria-label={`Explanation for ${moveNo}${moveLabel}`}>
      <p>{r.layer1_tactical_refutation}</p>
      <p>{r.layer2_positional_cause}</p>
      {onReport && <ReportExplanation templateIds={r.template_ids} moveId={moveId} onReport={onReport} />}
    </article>
  );
  return (
    <article className={`autopsy tier-${tier.toLowerCase()}`} aria-label={`Explanation for ${moveNo}${moveLabel}`}>
      {!hideHeader && <header className="autopsy-head">
        <span className="tier-badge">{TIER_LABEL[tier]}</span>
        <strong>{moveNo}{moveLabel}</strong>
        <span className="muted small">Winning chances fell {fs.win_prob_drop.toFixed(0)} percentage points</span>
      </header>}
      <ol className="layers">
        <li><span className="layer-name">What it allows</span> {r.layer1_tactical_refutation}</li>
        <li><span className="layer-name">Why it's wrong</span> {r.layer2_positional_cause}</li>
        <li><span className="layer-name">What to ask first</span> {r.layer3_missed_prophylaxis}</li>
        <li><span className="layer-name">Better plan</span> {r.layer4_superior_plan}</li>
      </ol>
      {fs.best_line_san.length > 0 && <p className="small">Best line: <code>{fs.best_line_san.join(' ')}</code></p>}
      {onReport && <ReportExplanation templateIds={r.template_ids} moveId={moveId} onReport={onReport} />}
    </article>
  );
}

const REASONS = ['The move or claim looks wrong', 'Hard to understand', 'Other'];

export function ReportExplanation({ templateIds, moveId, onReport }: { templateIds: string[]; moveId?: string; onReport(r: ExplanationReport): Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState(REASONS[0]!);
  const [note, setNote] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [error, setError] = useState<string | null>(null);
  if (state === 'sent') return <p className="ok small" role="status">Thanks — report saved.</p>;
  if (!open) return <button type="button" className="btn btn-small" onClick={() => setOpen(true)}>Report this explanation</button>;
  return (
    <form className="report-form" onSubmit={async (e) => {
      e.preventDefault();
      setState('sending');
      try { await onReport({ moveId, templateIds, note: note ? `${reason}: ${note}` : reason }); setState('sent'); }
      catch (err) { setError(errorText(err)); setState('idle'); }
    }}>
      <fieldset>
        <legend>What's wrong with this explanation?</legend>
        {REASONS.map((r) => (
          <label key={r} className="radio"><input type="radio" name="reason" checked={reason === r} onChange={() => setReason(r)} /> {r}</label>
        ))}
      </fieldset>
      <label className="field">Details (optional)<textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row">
        <button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={state === 'sending'}>Send report</button>
      </div>
    </form>
  );
}
