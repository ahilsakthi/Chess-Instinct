// Background-job notifier for long analysis (FR-COACH-09, BRD 6.2) over AnalysisServicePlugin.kt.
// Off-device it is a harmless no-op so the same orchestration code runs in tests and Playwright.
import { AnalysisService, hasNativePlugin, type NotificationPermission, type PluginListenerHandle } from './plugins';

export interface JobProgress { title?: string; text?: string; progress?: number; total?: number; jobId?: string }

export interface BackgroundJobNotifier {
  readonly native: boolean;
  /** Returns false if Android refused to start the service (e.g. app not visible); the job may still run. */
  start(p: JobProgress): Promise<boolean>;
  update(p: JobProgress): Promise<void>;
  stop(): Promise<void>;
  /** Player tapped "Cancel" on the notification. */
  onCancelRequested(fn: (jobId?: string) => void): () => void;
  /** Android 15+ ended the service after its dataSync time allowance; resume the job on next app open. */
  onTimeout(fn: () => void): () => void;
  /** Android 13+: asks once for POST_NOTIFICATIONS (progress notification visibility). */
  ensureNotificationPermission(): Promise<NotificationPermission>;
}

function listen(event: 'cancelRequested' | 'timeout', fn: (payload: {jobId?: string}) => void): () => void {
  let h: PluginListenerHandle | null = null;
  let stopped = false;
  void AnalysisService.addListener(event, fn).then((x) => { if (stopped) void x.remove(); else h = x; });
  return () => { stopped = true; void h?.remove(); };
}

export function createBackgroundJobNotifier(): BackgroundJobNotifier {
  if (!hasNativePlugin('AnalysisService')) {
    return {
      native: false,
      async start() { return true; },
      async update() { /* no-op off-device */ },
      async stop() { /* no-op off-device */ },
      onCancelRequested() { return () => undefined; },
      onTimeout() { return () => undefined; },
      async ensureNotificationPermission() { return 'granted'; },
    };
  }
  let running = false;
  return {
    native: true,
    async start(p) {
      try { await AnalysisService.start(p); running = true; return true; } catch { running = false; return false; }
    },
    async update(p) {
      if (!running) return;
      try { await AnalysisService.update(p); } catch { running = false; }
    },
    async stop() { running = false; await AnalysisService.stop(); },
    onCancelRequested: (fn) => listen('cancelRequested', (payload) => {
      if (typeof payload?.jobId === 'string' && payload.jobId.length > 0) fn(payload.jobId);
    }),
    onTimeout: (fn) => listen('timeout', () => { running = false; fn(); }),
    async ensureNotificationPermission() {
      const cur = (await AnalysisService.checkNotificationPermission()).notifications;
      if (cur === 'granted' || cur === 'denied') return cur;
      return (await AnalysisService.requestNotificationPermission()).notifications;
    },
  };
}
