// Background jobs with a progress notification (BRD 6.2: long jobs show a progress notification and can be cancelled).
// Wraps the platform BackgroundJobNotifier (foreground service) so that
//   - notification permission is requested once, BEFORE the first service start (H-5; Android 13+ POST_NOTIFICATIONS),
//   - Cancel acts on the displayed job. Android's service timeout pauses jobs sharing the service,
//   - overlapping jobs share one notification (reference counted) instead of stopping each other's service.
// Capacitor-free: the notifier is injected, so this is unit-tested with a fake.
import type { JobProgress } from '../platform/analysisService';
import { APP_NAME } from '../shared/branding';
import { uuidV4 } from '../shared/platform';

export type JobAbortReason = 'CANCELLED' | 'TIMEOUT';

export class JobCancelledError extends Error {
  readonly code = 'JOB_CANCELLED';
  constructor(readonly reason: JobAbortReason) {
    super(reason === 'TIMEOUT' ? 'Background job stopped by Android (time limit); it resumes next time the app opens' : 'Background job cancelled');
    this.name = 'JobCancelledError';
  }
}

export interface JobNotifier {
  start(p: JobProgress): Promise<boolean>;
  update(p: JobProgress): Promise<void>;
  stop(): Promise<void>;
  ensureNotificationPermission?(): Promise<unknown>;
  onCancelRequested?(fn: (jobId?: string) => void): () => void;
  onTimeout?(fn: () => void): () => void;
}

export interface BackgroundJobs {
  /** Runs `fn` under the progress notification. `fn` should call guard() between steps to honour a cancel. */
  run<T>(label: { title?: string; text?: string }, fn: (job: BackgroundJobScope) => Promise<T>): Promise<T>;
  /** Throws JobCancelledError once the player pressed Cancel (or Android timed the service out) during the current jobs. */
  guard(): void;
  /** Why the current jobs were aborted, or null. */
  readonly aborted: JobAbortReason | null;
  cancelAll(reason?: JobAbortReason): void;
  update(p: JobProgress): void;
  dispose(): void;
}

export interface BackgroundJobScope {
  guard(): void;
  update(p: JobProgress): void;
}

export function createBackgroundJobs(notifier?: JobNotifier | null): BackgroundJobs {
  type Running = { aborted: JobAbortReason | null; progress: JobProgress };
  const running = new Set<Running>();
  let visible: Running | undefined;
  let startP: Promise<boolean> | null = null;
  let permissionAsked: Promise<unknown> | null = null;
  let notifications = Promise.resolve();
  const notify = <T>(send: () => Promise<T>): Promise<T> => {
    const next = notifications.then(send);
    notifications = next.then(() => undefined, () => undefined);
    return next;
  };
  const guard = (job?: Running) => { if (job?.aborted) throw new JobCancelledError(job.aborted); };
  const update = (job: Running, p: JobProgress) => {
    job.progress = { ...job.progress, ...p, jobId: job.progress.jobId };
    void notify(async () => {
      if (visible === job && notifier) await notifier.update(job.progress);
    }).catch(() => undefined);
  };

  const cancelAll = (reason: JobAbortReason = 'CANCELLED') => { for (const job of running) job.aborted ??= reason; };
  const unsubs = [
    // Older non-native notifier ports have no payload. The native adapter rejects
    // missing IDs; retained Android events must never cancel a successor job.
    notifier?.onCancelRequested?.((jobId) => {
      if (visible && (jobId === undefined || jobId === visible.progress.jobId)) visible.aborted ??= 'CANCELLED';
    }),
    notifier?.onTimeout?.(() => cancelAll('TIMEOUT')),
  ];

  return {
    get aborted() { return running.values().next().value?.aborted ?? null; },
    cancelAll,
    guard() { guard(running.values().next().value); },
    update(p) { const job = running.values().next().value; if (job) update(job, p); },
    async run(label, fn) {
      const job: Running = { aborted: null, progress: { ...label, title: label.title ?? APP_NAME, jobId: uuidV4() } };
      running.add(job);
      if (running.size === 1 && notifier) {
        startP = notify(async () => {
          permissionAsked ??= Promise.resolve(notifier.ensureNotificationPermission?.()).catch(() => undefined);
          await permissionAsked;
          const started = await notifier.start(job.progress).catch(() => false);
          if (started && running.has(job)) visible = job;
          return started;
        });
      }
      try {
        await startP;
        return await fn({ guard: () => guard(job), update: (p) => update(job, p) });
      } finally {
        running.delete(job);
        if (visible === job) visible = undefined;
        const startup = startP;
        if (running.size === 0) {
          startP = null;
          if (notifier) await notify(async () => { if (await startup) await notifier.stop(); }).catch(() => undefined);
        } else if (notifier && !visible) {
          await notify(async () => {
            const next = [...running].find((candidate) => !candidate.aborted);
            if (!visible && next && await startup) {
              // A new notification owner needs a fresh cancel action, cleared
              // cancellation state and an immediate, unthrottled first frame.
              if (await notifier.start(next.progress) && running.has(next)) visible = next;
            }
          }).catch(() => undefined);
        }
      }
    },
    dispose() { for (const u of unsubs) u?.(); },
  };
}
