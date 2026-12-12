import { useEffect, useRef, useState } from 'react';
import { errorText, useAsync } from '../../ui/hooks';
import type { AppServices } from '../../ui/services';

/** Refresh only the data: polling must not replace the board or discard an explored line. */
export function useReviewData(service: AppServices['gameService'], gameId: string | undefined) {
  const data = useAsync(() => gameId ? service.getReview(gameId) : Promise.reject(new Error('Choose a finished game from Game history.')), [gameId]);
  const [pollError,setPollError] = useState<string | null>(null);
  const [action, setAction] = useState<'stop' | 'retry' | null>(null);
  const pending = useRef(false), generation = useRef(0);
  const shownGame = useRef(gameId);
  shownGame.current = gameId;
  const status = data.data?.game.analysisStatus;
  useEffect(() => {
    if (!gameId || status !== 'PENDING' && status !== 'RUNNING') return;
    let alive = true, busy = false;
    const timer = setInterval(() => {
      if (busy || pending.current) return;
      busy = true;
      const request = generation.current;
      const current = () => alive && request === generation.current && shownGame.current === gameId;
      void service.getReview(gameId).then((next) => { if (current()) { data.setData(next); setPollError(null); } }, (e: unknown) => { if (current()) setPollError(errorText(e)); }).finally(() => { busy = false; });
    },3000);
    return () => { alive = false; clearInterval(timer); };
  }, [gameId,status,service,data.setData]);
  const change = async (kind: 'stop' | 'retry') => {
    const run = kind === 'stop' ? service.cancelAnalysis : service.retryAnalysis;
    if (!gameId || !run || pending.current) return;
    pending.current = true;
    generation.current++;
    setAction(kind); setPollError(null);
    try {
      await run.call(service, gameId);
      const next = await service.getReview(gameId);
      if (shownGame.current === gameId) data.setData(next);
    } catch (e) {
      if (shownGame.current === gameId) setPollError(errorText(e));
    } finally { pending.current = false; setAction(null); }
  };
  return { ...data, pollError, action, retry: () => change('retry'), stop: () => change('stop') };
}
