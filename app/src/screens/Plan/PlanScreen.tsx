// Daily session (FR-PLAN-02), weekly plan (FR-PLAN-01), Tournament Countdown (FR-PLAN-03 / FR-TOUR-04).
import type { TodayPlan, WeekPlan } from '../../ui/services';
import { useState } from 'react';
import { errorText, useAsync } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import { Card, ErrorNote, Loading, Screen } from '../../components/common/ui';
import { planStepParams } from '../../domain/todaySession';

const PHASE_TEXT = { BUILD: 'Building: normal training volume.', SHARPEN: 'Sharpening: more long games and opening prep.', TAPER: 'Tapering: less volume, keep sharp, rest well.', EVENT_WEEK: 'Event week: light review, openings, sleep.' };

export function PlanScreen() {
  const s = useServices();
  const go = useNav((n) => n.go);
  const today = useAsync<TodayPlan | undefined>(() => s.plans.today(), []);
  const week = useAsync<WeekPlan | undefined>(() => s.plans.week(), []);
  const tour = useAsync(() => s.plans.tournament(), []);
  const [name, setName] = useState('');
  const [date, setDate] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [stepError,setStepError] = useState<string | null>(null);
  const [savingStep,setSavingStep] = useState(false);
  const [savingEvent, setSavingEvent] = useState(false);
  // useAsync retains previous data after a failed refresh. Never credit an old task by kind.
  const session = savingEvent || today.loading || today.error ? undefined : today.data;
  const steps = session?.steps ?? [];
  const doneCount = steps.filter((x) => x.done).length;

  return (
    <Screen title="Schedule">
      <Card title="Tournament countdown">
        {tour.data ? (
          <>
            <p><strong>{tour.data.name}</strong> — {tour.data.daysLeft} days to go ({tour.data.date})</p>
            <p className="small">{PHASE_TEXT[tour.data.phase]}</p>
          </>
        ) : <p className="small muted">No event set.</p>}
        <form className="tour-form" onSubmit={async (e) => {
          e.preventDefault();
          if (!name || !date) { setError('Enter the event name and date.'); return; }
          setSavingEvent(true);
          try {
            tour.setData(await s.plans.setTournament(name, date));
            setError(null);
            setStepError(null);
          } catch (err) { setError(errorText(err)); }
          finally {
            // Saving may fail after the new plan has already been persisted.
            today.setData(undefined);
            week.setData(undefined);
            setSavingEvent(false);
            today.reload();
            week.reload();
          }
        }}>
          <label className="field">Event<input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. State Open" /></label>
          <div className="tour-date">
            <label className="field">Date<input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
            <button type="submit" disabled={savingEvent || savingStep || tour.loading || today.loading || week.loading} className="btn">{tour.data ? 'Change' : 'Set'}</button>
          </div>
        </form>
        <ErrorNote error={error} />
      </Card>
      <Card title="Today's session">
        {(savingEvent || today.loading) && <Loading />}
        <ErrorNote error={today.error} />
        {today.error && !savingEvent && !today.loading && <button type="button" className="btn" onClick={today.reload}>Retry session</button>}
        <ErrorNote error={stepError} />
        {session?.restDay && <p>Rest day. Light review only.</p>}
        {/* The same sentence Today shows, from the same source, so the two screens cannot disagree. */}
        {steps.length > 0 && (
          <p className="small muted">{doneCount >= steps.length ? 'Today’s training is done' : `${doneCount} of ${steps.length} done today`}</p>
        )}
        <ol className="steps">
          {steps.map((st) => (
            <li key={st.kind} className={st.done ? 'done' : ''}>
              <button type="button" className="list-item" onClick={() => go(st.target, planStepParams(st, 'plan'))}>
                <span>{st.done ? '✓ ' : ''}<strong>{st.title.replace(/ \(SRS\)/, '')}</strong></span><span className="small muted">{st.minutes} min</span>
              </button>
              {/* "Mark done" is the action. A button that said just "Done" read as a status and contradicted Today. */}
              {!st.done && <button type="button" className="btn btn-small" disabled={savingStep || savingEvent || today.loading} onClick={() => {
                setStepError(null); setSavingStep(true);
                void s.plans.completeStep(st.kind).then((data) => { today.setData(data); week.reload(); },(e: unknown) => setStepError(errorText(e))).finally(() => setSavingStep(false));
              }}>Mark done</button>}
            </li>
          ))}
        </ol>
      </Card>
      <Card title="This week">
        <ErrorNote error={week.error} />
        {week.error && !savingEvent && !week.loading && <button type="button" className="btn" onClick={week.reload}>Retry week</button>}
        {!savingEvent && !week.loading && !week.error && week.data && (
          <>
            <div className="week">
              {week.data.days.map((d) => (
                <div key={d.date} className={`day${d.done ? ' done' : ''}`}><strong>{d.label}</strong><span className="small">{d.focus}</span><span className="small muted">{d.minutes ? `${d.minutes}m` : 'rest'}</span></div>
              ))}
            </div>
          </>
        )}
      </Card>
    </Screen>
  );
}
