import { useRef, useState } from 'react';
import { IronChessboard } from '../../components/board/IronChessboard';
import { Card, ErrorNote } from '../../components/common/ui';
import type { ModelCheckpoint, ModelAssessment } from '../../domain/modelReplay';
import { errorText, newClientId } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import type { MiddlegameAnswer, MiddlegameExercise } from '../../ui/services';

const moveFeedback: Record<ModelAssessment['move'], string> = {
  VERIFIED_SOLUTION: 'You found a strong move!',
  ENGINE_NEAR_EQUAL: 'Almost as good as the best move.',
  OUTSIDE_VERIFIED_BAND: 'The engine found a stronger move.',
  UNSCORED: 'We couldn’t check this move.',
};

export function ModelGameReplay({ exercise, model, onScored, onNext }: {
  exercise: MiddlegameExercise; model: ModelCheckpoint; onScored(): void; onNext(exerciseId: string | null): void;
}) {
  const { training } = useServices();
  const [choice, setChoice] = useState('');
  const [pending, setPending] = useState<MiddlegameAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ assessment: ModelAssessment; solution: string[] } | null>(null);
  const [replayIndex, setReplayIndex] = useState<number | null>(null);
  const [complete, setComplete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resync, setResync] = useState(0);
  const inFlight = useRef(false);
  const committed = useRef(false);
  const [startedAt] = useState(() => Date.now());
  const { fen, playerColor } = exercise;

  const sendAnswer = async (answer: MiddlegameAnswer) => {
    if (committed.current || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(null);
    try {
      const scored = await training.middlegame.submit(exercise.id, answer);
      if (!scored.modelAssessment) throw new Error('This model position could not be scored. Open it again.');
      committed.current = true;
      setResult({ assessment: scored.modelAssessment, solution: scored.solutionSan ?? [scored.expectedSan] });
      setResync((n) => n + 1);
      onScored();
    } catch (e) { setError(errorText(e)); setResync((n) => n + 1); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const answer = (uci: string) => {
    if (!choice || pending || result || inFlight.current) return;
    const request = { uciLine: [uci], planChoiceId: choice, receiptId: newClientId(), timeMs: Date.now() - startedAt };
    setPending(request);
    void sendAnswer(request);
  };

  if (complete) return <Card title="Lesson complete">
    <p>You played through every position in this lesson.</p>
    <button type="button" className="btn" onClick={() => onNext(null)}>Browse model games</button>
  </Card>;

  const assessment = result?.assessment;
  const replayStep = replayIndex === null ? undefined : assessment?.replay[replayIndex];
  const replayHasMore = replayIndex !== null && !!assessment && replayIndex + 1 < assessment.replay.length;
  const label = playerColor === 'WHITE' ? 'White' : 'Black';
  return <div className="drill">
    <h3>{model.gameTitle}</h3>
    <p className="small muted">Computer game · Position {model.checkpoint} of {model.checkpoints}</p>
    {!replayStep && <p>Move {model.moveNumber} · {label} to play</p>}
    {!result && <fieldset className="plain" disabled={!!pending}>
      <legend>Choose your plan, then play your move.</legend>
      {model.planChoices.map((plan) => <label className="toggle" key={plan.id}>
        <input type="radio" name={`model-plan-${exercise.id}`} checked={choice === plan.id} onChange={() => setChoice(plan.id)} />
        <span>{plan.label}</span>
      </label>)}
    </fieldset>}
    <IronChessboard mode="STUDY" fen={replayStep?.fen ?? fen} playerColor={playerColor} orientation={playerColor}
      interactive={Boolean(choice) && !pending && !busy && !result} resyncKey={resync} onMove={answer} />
    <ErrorNote error={error} />
    {pending && error && !busy && !result && <button type="button" className="btn" onClick={() => void sendAnswer(pending)}>Retry answer</button>}
    {busy && <p role="status">Checking your move and plan…</p>}
    {result && assessment && !replayStep && <div className="feedback" role="status">
      <p>{moveFeedback[assessment.move]}</p>
      <p>{assessment.planMatched ? 'You found the plan!' : 'Try this plan instead.'}</p>
      <p>{assessment.referencePlan}</p>
      {assessment.recorded.status === 'UNAVAILABLE' ? <p>The recording ends here.</p>
        : <p>The recorded move was {assessment.recorded.san}. {assessment.recorded.status === 'MATCH' ? 'Your move matched.' : 'Your move differed.'}</p>}
      <p>Moves to try {result.solution.join(' ')}</p>
      <ul>{assessment.evidence.map((fact) => <li key={fact}>{fact}</li>)}</ul>
      {assessment.nextExerciseId ? <button type="button" className="btn btn-primary" onClick={() => setReplayIndex(0)}>Replay to next position</button>
        : <button type="button" className="btn btn-primary" onClick={() => setComplete(true)}>Finish lesson</button>}
    </div>}
    {assessment && replayStep && <div className="feedback">
      <p role="status">Recorded move {replayStep.san} · Step {replayIndex! + 1} of {assessment.replay.length}</p>
      {replayHasMore ? <button type="button" className="btn" onClick={() => setReplayIndex((i) => (i ?? 0) + 1)}>Next recorded move</button>
        : <button type="button" className="btn btn-primary" onClick={() => onNext(assessment.nextExerciseId)}>Next model position</button>}
    </div>}
  </div>;
}
