import { useState } from 'react';
import { IronChessboard } from '../../components/board/IronChessboard';
import { Card, ErrorNote, Loading, Screen } from '../../components/common/ui';
import { errorText, useAsync } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import type { AppServices } from '../../ui/services';

type Learning = NonNullable<AppServices['learning']>;

export function LearnScreen() {
  const { learning } = useServices();
  const go = useNav((n) => n.go);
  const params = useNav((n) => n.params);
  const [lesson, setLesson] = useState<string | null>(params.lessonId ?? null);
  const [placed, setPlaced] = useState(false);
  const d = useAsync(async () => {
    if (!learning) return null;
    const status = await learning.status();
    const [levels, nextLesson] = await Promise.all([
      learning.levels(),
      !lesson && status.placementDone && status.nextLessonId ? learning.lesson(status.nextLessonId) : null,
    ]);
    return { status, levels, nextLesson };
  }, [learning, lesson, placed]);
  if (!learning) return <Screen title="Learn"><p>Lessons could not open. Try opening the app again.</p><button type="button" className="btn" onClick={() => go('train')}>Back to Train</button></Screen>;
  if (d.loading) return <Screen title="Learn"><Loading /></Screen>;
  if (!d.data) return <Screen title="Learn"><ErrorNote error={d.error} /><button type="button" className="btn" onClick={d.reload}>Try again</button></Screen>;
  if (!placed && !d.data.status.placementDone) return <Placement learning={learning} onDone={() => setPlaced(true)} />;
  if (lesson) return <Lesson key={lesson} id={lesson} learning={learning} onBack={() => setLesson(null)} />;
  return (
    <Screen title="Learn">
      <p className="small muted">3 lessons per level · Saved automatically</p>
      {d.data.levels.map((level) => <Card key={level.number} title={`Level ${level.number}: ${level.name}`}>
        <p>{level.goal}</p>
        <progress className="pack-progress" value={level.completed} max={level.lessonIds.length} aria-label={`Level ${level.number} progress`} />
        <p className="small muted">{level.completed} of {level.lessonIds.length} lessons done{!level.unlocked ? ' · Locked' : ''}</p>
        {level.current && level.unlocked && d.data?.nextLesson && <>
          <p id={`lesson-duration-${level.number}`} className="small muted">About {d.data.nextLesson.minutes} minutes</p>
          <button type="button" className="btn btn-primary" aria-describedby={`lesson-duration-${level.number}`} onClick={() => setLesson(d.data!.nextLesson!.id)}>Continue</button>
        </>}
      </Card>)}
      {d.data.status.nextLessonId === null && <Card title="All lessons finished"><button type="button" className="btn btn-primary" onClick={() => go('tactics', { tab: 'daily' })}>Daily puzzle</button></Card>}
    </Screen>
  );
}

function Placement({ learning, onDone }: { learning: Learning; onDone(): void }) {
  const [questions] = useState(() => learning.placement());
  const [answers, setAnswers] = useState<{ questionId: string; answer: string }[]>([]);
  const [result, setResult] = useState<{ level: number; score: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const q = questions[answers.length];
  const choose = async (answer: string) => {
    if (busy || !q) return;
    setBusy(true); setError(null);
    const next = [...answers, { questionId: q.id, answer }];
    try {
      if (next.length === questions.length) setResult(await learning.submitPlacement(next));
      setAnswers(next);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return <Screen title="Find your level">
    {result ? <Card title={`Start at level ${result.level}`}><p>Change your level in Settings anytime.</p><button type="button" className="btn btn-primary" onClick={onDone}>Continue</button></Card>
      : q ? <Card title={`Question ${answers.length + 1} of ${questions.length}`}>
        <p>{q.prompt}</p>
        {q.fen && <IronChessboard mode="LIVE" fen={q.fen} interactive={false} />}
        <div className="choice-list">{q.choices.map((c) => <button type="button" className="btn" key={c.id} disabled={busy} onClick={() => void choose(c.id)}>{c.label}</button>)}</div>
      </Card> : <p>No questions are ready. You can start at level one.</p>}
    {!result && <button type="button" className="btn" disabled={busy} onClick={() => { setBusy(true); setError(null); void learning.skipPlacement().then(onDone, (e: unknown) => { setError(errorText(e)); setBusy(false); }); }}>Skip — start at level 1</button>}
    <ErrorNote error={error} />
  </Screen>;
}

function Lesson({ id, learning, onBack }: { id: string; learning: Learning; onBack(): void }) {
  const data = useAsync(async () => ({ lesson: await learning.lesson(id), status: await learning.status() }), [id]);
  const [stepIndex, setStepIndex] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<{ correct: boolean; message: string } | null>(null);
  const [finished, setFinished] = useState(false);
  const [unlocked, setUnlocked] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resync, setResync] = useState(0);
  const back = <button type="button" className="btn" onClick={onBack}>All levels</button>;
  if (data.loading) return <Screen title="Lesson" actions={back}><Loading /></Screen>;
  if (!data.data) return <Screen title="Lesson" actions={back}><ErrorNote error={data.error} /><button type="button" className="btn" onClick={data.reload}>Try again</button></Screen>;
  const { lesson, status } = data.data;
  const index = stepIndex ?? status.stepProgress[id] ?? 0;
  const step = lesson.steps[index];
  const answer = async (uci: string) => {
    if (busy || feedback || !step) return;
    setBusy(true); setError(null);
    try {
      const result = await learning.submitStep(id, index, uci);
      setFeedback({ correct: result.correct, message: result.message });
      if (!result.correct) setResync((n) => n + 1);
      if (result.lessonComplete) { setFinished(true); setUnlocked(result.unlockedLevel); }
    } catch (e) { setError(errorText(e)); setResync((n) => n + 1); }
    finally { setBusy(false); }
  };
  return <Screen title={lesson.title} actions={back}>
    {finished || !step ? <Card title="Lesson finished">
      <p>{lesson.summary}</p>{unlocked !== null && <p role="status">Level {unlocked} is now open.</p>}
      <button type="button" className="btn btn-primary" onClick={onBack}>Continue</button>
    </Card> : <>
      <p className="small muted">{lesson.minutes} min · Step {index + 1} of {lesson.steps.length}</p>
      {!step.instruction.includes(lesson.purpose) && <p>{lesson.purpose}</p>}
      <p>{step.instruction}</p>
      <IronChessboard mode="LIVE" fen={step.fen} playerColor={step.playerColor} interactive={!busy && !feedback} resyncKey={resync} onMove={(uci) => void answer(uci)} />
      {feedback && <div className="feedback" role="status"><p>{feedback.message}</p><button type="button" className="btn btn-primary" onClick={() => {
        if (feedback.correct) setStepIndex(index + 1);
        setFeedback(null); setResync((n) => n + 1);
      }}>{feedback.correct ? 'Next' : 'Try again'}</button></div>}
      <ErrorNote error={error} />
    </>}
  </Screen>;
}
