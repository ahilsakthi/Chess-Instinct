// Today: one big button that picks what to practise (domain/todaySession.ts) and at most three quiet status lines.
import { planStepParams } from '../../domain/todaySession';
import { errorText, useAsync } from '../../ui/hooks';
import { useState } from 'react';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import { ErrorNote, Loading, Screen } from '../../components/common/ui';
import { Icon } from '../../components/common/icons';
import { LEARNING_LESSONS, type LearningService } from '../../domain/learning';
import { PuzzlePackBanner } from '../../components/common/PuzzlePackBanner';

export function TodayScreen() {
  const s = useServices();
  return s.learning && s.practice ? <BeginnerToday /> : <LegacyToday />;
}

function BeginnerToday() {
  const s = useServices();
  const [initial] = useState(() => s.learning!.startupNext?.());
  return initial ? <Recommendation next={initial} /> : <LoadRecommendation />;
}

function LoadRecommendation() {
  const s = useServices();
  const data = useAsync(() => s.learning!.next(), []);
  if (data.data) return <Recommendation next={data.data} />;
  return <Screen title="Today">
    {data.loading && <Loading />}
    <ErrorNote error={data.error} />
    {data.error && <button type="button" className="btn" onClick={data.reload}>Try again</button>}
  </Screen>;
}

function Recommendation({ next }: { next: Awaited<ReturnType<LearningService['next']>> }) {
  const s = useServices();
  const go = useNav(n => n.go);
  const lesson = next.kind === 'LESSON' ? LEARNING_LESSONS.find(item => item.id === next.lessonId) : undefined;
  const summary = useAsync(async () => {
    // Let the primary lesson and shortcuts commit before queueing summary reads.
    const practice = s.practice!;
    if (practice.todaySummary) return practice.todaySummary();
    const [streak, due] = await Promise.all([practice.streak(), practice.due()]);
    return { streak, due: due.length };
  }, []);
  const streak = summary.data?.streak, due = summary.data?.due ?? 0;
  return <Screen title="Today">
      <div className="lesson-feature">
        <svg viewBox="0 0 120 152" className="lesson-art" aria-hidden="true">
          <circle cx="65" cy="70" r="52" fill="var(--midnight-soft)"/>
          <path fill="var(--ai-teal)" d="M17 15l3 8 8 3-8 3-3 8-3-8-8-3 8-3zM100 4l2 6 6 2-6 2-2 6-2-6-6-2 6-2z"/>
          <path fill="var(--cream)" d="M27 114c0-27 32-27 35-53L40 73l-9 13-16-9 6-19 22-23-1-19 16 12 9-12 5 14c32 13 37 50 27 84z"/>
          <path fill="var(--orange-light)" d="M74 38c26 20 21 49 12 76H63c20-29 26-48 11-76z"/>
          <path fill="var(--midnight)" d="M40 53l14-8-5 10zM22 72l5-5 2 5z"/>
          <path fill="var(--smile-orange)" d="M24 117h77l6 10H18zm-7 14h92l4 9H13z"/>
        </svg>
        <p className="lesson-kicker">{lesson ? `Level ${lesson.level} · ${lesson.minutes} min` : next.kind === 'LESSON' ? 'Next lesson' : 'All lessons complete!'}</p>
        <h2>{next.title}</h2>
        <button type="button" className="btn btn-primary" onClick={() => {
          if (next.kind === 'LESSON') go('learn', { lessonId: next.lessonId }); else go('tactics', { tab: 'daily' });
        }}>{next.kind === 'LESSON' ? 'Continue' : 'Play daily puzzle'}</button>
      </div>
      {/* Late summary rows must not displace a shortcut under a player's finger. */}
      <div className="today-links">
        {next.kind === 'LESSON' && <button type="button" onClick={() => go('tactics', { tab: 'daily' })}><Icon name="train" />Daily puzzle<Icon name="chevron" /></button>}
        <button type="button" onClick={() => go('review', { from: 'today' })}><Icon name="progress" />Game history<Icon name="chevron" /></button>
        {due > 0 && <button type="button" onClick={() => go('tactics', { tab: 'review' })}><Icon name="back" />Review {due} {due === 1 ? 'puzzle' : 'puzzles'}<Icon name="chevron" /></button>}
      </div>
      {streak && <p className="streak-line small"><Icon name="today" />{streak.count > 0
        ? <strong>{streak.count} {streak.count === 1 ? 'day' : 'days'} in a row</strong>
        : streak.missed ? 'Start a new streak with one puzzle.' : 'Play a puzzle to start your streak.'}</p>}
      <ErrorNote error={summary.error} />
      {summary.error && <button type="button" className="btn" onClick={summary.reload}>Try again</button>}
  </Screen>;
}

function LegacyToday() {
  const s = useServices();
  const go = useNav((n) => n.go);
  const [skipError,setSkipError] = useState<string | null>(null);
  const [skipping,setSkipping] = useState(false);
  const d = useAsync(async () => {
    const [cal, plan, journal, srs, tour] = await Promise.all([
      s.training.calibration.status(), s.plans.today(), s.training.journal.due(),
      s.training.srs.buildSession().catch(() => ({ cards: [] as unknown[] })), s.plans.tournament().catch(() => null),
    ]);
    return { cal, plan, journalDue: journal.length, openingsDue: srs.cards.length, tour };
  }, []);

  if (d.loading && !d.data) return <Screen title="Today"><Loading /></Screen>;
  if (!d.data) return <Screen title="Today"><ErrorNote error={d.error} /></Screen>;
  const { cal, plan, journalDue, openingsDue, tour } = d.data;

  // The four steps are the guided path, so they are the screen: each one says how long it takes and starts itself.
  const stepGo = (st: (typeof plan.steps)[number]) => go(st.target, planStepParams(st, 'today'));
  const nextKind = plan.steps.find((x) => !x.done)?.kind;

  const lines: string[] = [];
  if (plan.restDay) lines.push('Rest day. Take it easy, or practise a little.');
  const due = journalDue + openingsDue;
  if (due > 0) lines.push(`${due === 1 ? 'One thing is' : `${due} things are`} waiting for you.`);
  if (tour) lines.push(`${tour.name} in ${tour.daysLeft} ${tour.daysLeft === 1 ? 'day' : 'days'}`);
  const shown = cal.provisional ? [...lines.slice(0, 2), `Your rating is ${cal.rating}. It is not settled yet.`] : lines.slice(0, 3);

  return (
    <Screen title="Today">
      <PuzzlePackBanner />
      {plan.steps.length > 0 && (
        <>
          <p className="muted small">Do these in order. You can stop after any step.</p>
          <ul className="step-list" aria-label="Today's steps">
            {plan.steps.map((st) => (
              <li key={st.kind} className={st.done ? 'step done' : 'step'}>
                <div className="step-text">
                  <strong>{st.title}</strong>
                  <span className="small muted">{st.minutes} min{st.done ? ' · done' : st.kind === nextKind ? ' · next' : ''}</span>
                </div>
                {st.done
                  ? <span className="step-done" aria-label={`${st.title} done`}>✓</span>
                  : <button type="button" className="btn btn-small" onClick={() => stepGo(st)}>Start</button>}
              </li>
            ))}
          </ul>
        </>
      )}
      {plan.restDay && (
        <button type="button" className="btn btn-primary" onClick={() => go('tactics', { tab: 'ladder', from: 'today' })}>Practise a little</button>
      )}
      {shown.length > 0 && <ul className="quiet-lines" aria-label="Status">{shown.map((l) => <li key={l}>{l}</li>)}</ul>}
      {!cal.levelCheckDone && !cal.levelCheckSkipped && (
        <p className="quiet-offer muted small">
          New here? A 15-minute check finds your level.{' '}
          <button type="button" className="link-btn" onClick={() => go('calibration', { from: 'today' })}>Start check</button>{' · '}
          <button type="button" className="link-btn" disabled={skipping} onClick={() => {
            setSkipError(null); setSkipping(true);
            void s.training.calibration.skip().then(d.reload,(e: unknown) => setSkipError(errorText(e))).finally(() => setSkipping(false));
          }}>Not now</button>
        </p>
      )}
      <ErrorNote error={skipError} />
    </Screen>
  );
}
