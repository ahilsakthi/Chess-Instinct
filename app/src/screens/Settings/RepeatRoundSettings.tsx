import { useLayoutEffect, useState } from 'react';
import { Card, ErrorNote } from '../../components/common/ui';
import { isWoodpeckerCooldownHours } from '../../domain/calibration';
import { errorText } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import type { AppSettings } from '../../ui/services';

export function RepeatRoundSettings({ hours, onSaved }: { hours: number; onSaved(next: AppSettings): void }) {
  const { settings } = useServices();
  const [draft, setDraft] = useState(String(hours));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // Sync before the first edit so a delayed mount cannot overwrite typed hours.
  useLayoutEffect(() => { setDraft(String(hours)); }, [hours]);

  return <Card title="Repeat rounds">
    <p className="small muted">Choose how long to wait after a future round finishes.</p>
    <form noValidate onSubmit={(event) => {
      event.preventDefault(); setError(null); setSaved(false);
      const value = Number(draft);
      if (!isWoodpeckerCooldownHours(value)) { setError('Choose a whole number from 48 to 72 hours.'); return; }
      setBusy(true);
      void settings.update({ woodpeckerCooldownHours: value }).then((next) => {
        if (next.woodpeckerCooldownHours !== value) throw new Error('The cooldown could not be confirmed. Try again.');
        onSaved(next); setSaved(true);
      }).catch((e: unknown) => setError(errorText(e))).finally(() => setBusy(false));
    }}>
      <label className="field">Cooldown hours<input type="number" min={48} max={72} step={1} disabled={busy} value={draft}
        onChange={(event) => { setDraft(event.target.value); setSaved(false); }} /></label>
      <button type="submit" className="btn" disabled={busy}>{busy ? 'Saving…' : 'Save cooldown'}</button>
      <ErrorNote error={error} />
      {saved && <p role="status">Cooldown saved.</p>}
    </form>
  </Card>;
}
