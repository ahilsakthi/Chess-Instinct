import { useEffect, useState } from 'react';
import { Card, ErrorNote } from '../../components/common/ui';
import { isBlindSubmissionThreshold } from '../../domain/woodpecker';
import { errorText } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import type { AppSettings } from '../../ui/services';

export function BlindTacticsSettings({ threshold, onSaved }: { threshold: number; onSaved(next: AppSettings): void }) {
  const { settings } = useServices();
  const [draft, setDraft] = useState(String(threshold));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { setDraft(String(threshold)); }, [threshold]);

  return <Card title="Blind tactics">
    <p className="small muted">At this rating and above, the board stays still. See your score after the last move.</p>
    <form noValidate onSubmit={(event) => {
      event.preventDefault(); setError(null); setSaved(false);
      const value = Number(draft);
      if (!draft.trim() || !isBlindSubmissionThreshold(value)) { setError('Choose a whole puzzle rating of zero or more.'); return; }
      setBusy(true);
      void settings.update({ blindSubmissionThreshold: value }).then((next) => {
        if (next.blindSubmissionThreshold !== value) throw new Error('The blind tactics setting could not be confirmed. Try again.');
        onSaved(next); setSaved(true);
      }).catch((e: unknown) => setError(errorText(e))).finally(() => setBusy(false));
    }}>
      <label className="field">Blind mode starts at puzzle rating<input type="number" min={0} step={1} disabled={busy} value={draft}
        onChange={(event) => { setDraft(event.target.value); setSaved(false); }} /></label>
      <button type="submit" className="btn" disabled={busy}>{busy ? 'Saving…' : 'Save blind rating'}</button>
      <ErrorNote error={error} />
      {saved && <p role="status">Blind tactics rating saved.</p>}
    </form>
  </Card>;
}
