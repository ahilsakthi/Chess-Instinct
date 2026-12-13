import { useLayoutEffect,useState } from 'react';
import type { AppSettings } from '../../ui/services';
import { useServices } from '../../ui/ServicesContext';
import { errorText } from '../../ui/hooks';
import { Card,ErrorNote } from '../../components/common/ui';

export function DailyPracticeSettings({ settings,onSaved }: { settings: AppSettings; onSaved(next: AppSettings): void }) {
  const s = useServices(), minutes = settings.dailyMinutes ?? 75;
  const [draft,setDraft] = useState(String(minutes)), [busy,setBusy] = useState(false);
  const [error,setError] = useState<string | null>(null), [saved,setSaved] = useState(false);
  // Apply loaded or restored minutes before the first edit can be overwritten.
  useLayoutEffect(() => { setDraft(String(minutes)); }, [minutes]);
  return <Card title="Daily plan"><form noValidate onSubmit={(e) => {
    e.preventDefault(); setError(null); setSaved(false);
    const value = Number(draft);
    if (!draft.trim() || !Number.isSafeInteger(value) || value < 15 || value > 120) { setError('Choose a whole number from 15 to 120 minutes.'); return; }
    setBusy(true);
    void s.settings.update({ dailyMinutes: value }).then((next) => {
      if (next.dailyMinutes !== value) throw new Error('The plan time could not be confirmed. Try again.');
      onSaved(next); setSaved(true);
    }).catch((e: unknown) => setError(errorText(e))).finally(() => setBusy(false));
  }}>
    <label className="field">Daily plan minutes<input type="number" min={15} max={120} step={1} value={draft} disabled={busy} onChange={(e) => { setDraft(e.target.value); setSaved(false); }} /></label>
    <button type="submit" className="btn" disabled={busy}>{busy ? 'Saving…' : 'Save plan time'}</button>
    <ErrorNote error={error} />{saved && <p role="status">Plan time saved.</p>}
  </form></Card>;
}
