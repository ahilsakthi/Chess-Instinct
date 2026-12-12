import type { ReviewView } from '../../ui/services';

export function GameAnalysisNotice({ review, action, stop, retry }: {
  review: ReviewView;
  action: 'stop' | 'retry' | null;
  stop?: () => Promise<void>;
  retry?: () => Promise<void>;
}) {
  const { analysisStatus: status } = review.game;
  if (status === 'DONE' || review.game.status !== 'COMPLETED') return null;
  const progress = review.analysisProgress;
  const message = status === 'CANCELLED' ? 'Analysis stopped. Restart it when you’re ready.'
    : status === 'FAILED' ? 'The game analysis could not finish.'
    : status === 'PENDING' ? 'Waiting to analyse this game.'
    : progress ? `Analysed ${progress.done} of ${progress.total} positions.` : 'Analysing this game…';
  const canStop = status === 'RUNNING' || status === 'PENDING';
  return <div className="small banner">
    <span role="status">{message}</span>
    {canStop && stop && <button type="button" className="btn btn-small" disabled={action !== null} onClick={() => void stop()}>
      {action === 'stop' ? 'Stopping…' : 'Stop analysis'}
    </button>}
    {!canStop && retry && <button type="button" className="btn btn-small" disabled={action !== null} onClick={() => void retry()}>
      {action === 'retry' ? 'Starting…' : status === 'CANCELLED' ? 'Restart analysis' : 'Retry analysis'}
    </button>}
  </div>;
}
