// H-5: notification permission before the service starts; cancel / timeout listeners abort the job.
import { createBackgroundJobs, JobCancelledError, type JobNotifier } from '../../src/integration/backgroundJobs';
import { deferred } from '../lichess/helpers';

function fakeNotifier(opts: { startOk?: boolean; permission?: () => Promise<unknown> } = {}) {
  const log: string[] = [];
  let cancel: () => void = () => undefined;
  let timeout: () => void = () => undefined;
  const n: JobNotifier = {
    async ensureNotificationPermission() { log.push('permission'); return opts.permission ? opts.permission() : 'granted'; },
    async start() { log.push('start'); return opts.startOk ?? true; },
    async update(p) { log.push(`update:${p.progress ?? ''}`); },
    async stop() { log.push('stop'); },
    onCancelRequested(fn) { cancel = fn; log.push('listen:cancel'); return () => { log.push('unlisten:cancel'); }; },
    onTimeout(fn) { timeout = fn; log.push('listen:timeout'); return () => { log.push('unlisten:timeout'); }; },
  };
  return { n, log, cancel: () => cancel(), timeout: () => timeout() };
}

describe('background jobs (H-5)', () => {
  it('restarts the displayed notification on handover and ignores delayed cancellation of its predecessor', async () => {
    let notifyCancel: (jobId?: string) => void = () => undefined;
    let displayed: { jobId?: string; text?: string; progress?: number; total?: number } = {};
    let cancelling = false;
    const notifier: JobNotifier = {
      async start(p) { displayed = { ...p }; cancelling = false; return true; },
      async update(p) { displayed = { ...displayed, ...p }; },
      async stop() { displayed = {}; },
      onCancelRequested(fn) { notifyCancel = fn; return () => undefined; },
    };
    const jobs = createBackgroundJobs(notifier), aIn = deferred<void>(), bIn = deferred<void>();
    const aEnd = deferred<void>(), bEnd = deferred<void>();
    const a = jobs.run({ text: 'Review A' }, async scope => { aIn.resolve(); scope.update({progress:8,total:10}); await aEnd.promise; scope.guard(); });
    const b = jobs.run({ text: 'Novelty B' }, async scope => { bIn.resolve(); await bEnd.promise; scope.guard(); return 'finished B'; });
    try {
      await Promise.all([aIn.promise, bIn.promise]);
      const firstId = displayed.jobId;
      expect(firstId).toEqual(expect.any(String));
      cancelling = true; notifyCancel(firstId); aEnd.resolve();
      await expect(a).rejects.toBeInstanceOf(JobCancelledError);
      expect(displayed.text).toBe('Novelty B');
      expect(displayed.jobId).not.toBe(firstId);
      expect(displayed.progress ?? 0).toBe(0); expect(displayed.total ?? 0).toBe(0);
      expect(cancelling).toBe(false);
      notifyCancel(firstId);
      bEnd.resolve(); await expect(b).resolves.toBe('finished B');
    } finally { aEnd.resolve(); bEnd.resolve(); await Promise.allSettled([a,b]); jobs.dispose(); }
  });

  it('uses distinct identities for equal labels and the successor Cancel targets only that successor', async () => {
    let notifyCancel: (jobId?: string) => void = () => undefined;
    const shown: string[] = [];
    const notifier: JobNotifier = {async start(p) {shown.push(p.jobId!);return true;},async update(){},async stop(){},
      onCancelRequested(fn){notifyCancel=fn;return()=>undefined;}};
    const jobs=createBackgroundJobs(notifier),aIn=deferred<void>(),bIn=deferred<void>(),aEnd=deferred<void>(),bEnd=deferred<void>();
    const a=jobs.run({text:'Same'},async()=>{aIn.resolve();await aEnd.promise;});
    const b=jobs.run({text:'Same'},async scope=>{bIn.resolve();await bEnd.promise;scope.guard();});
    try {
      await Promise.all([aIn.promise,bIn.promise]);aEnd.resolve();await a;
      expect(shown).toHaveLength(2);expect(shown[0]).not.toBe(shown[1]);
      notifyCancel(shown[1]);bEnd.resolve();await expect(b).rejects.toBeInstanceOf(JobCancelledError);
    } finally {aEnd.resolve();bEnd.resolve();await Promise.allSettled([a,b]);jobs.dispose();}
  });
  it('requests the notification permission before notifier.start, once per app run', async () => {
    const f = fakeNotifier();
    const jobs = createBackgroundJobs(f.n);
    await jobs.run({}, async () => undefined);
    await jobs.run({}, async () => undefined);
    expect(f.log.filter((l) => l === 'permission')).toHaveLength(1);
    expect(f.log.indexOf('permission')).toBeLessThan(f.log.indexOf('start'));
    expect(f.log.filter((l) => l === 'start')).toHaveLength(2);
    expect(f.log.filter((l) => l === 'stop')).toHaveLength(2);
  });

  it('a denied or throwing permission request never blocks the job', async () => {
    const f = fakeNotifier({ permission: async () => { throw new Error('denied'); } });
    const jobs = createBackgroundJobs(f.n);
    await expect(jobs.run({}, async () => 'done')).resolves.toBe('done');
    expect(f.log).toContain('start');
  });

  it('the notification Cancel action aborts the running job; the next job starts clean', async () => {
    const f = fakeNotifier();
    const jobs = createBackgroundJobs(f.n);
    const gate = deferred<void>();
    const steps: string[] = [];
    const run = jobs.run({}, async () => {
      steps.push('a'); jobs.guard();
      await gate.promise;
      steps.push('b'); jobs.guard();
      steps.push('c');
    });
    await new Promise((r) => setImmediate(r));
    f.cancel();
    gate.resolve();
    await expect(run).rejects.toBeInstanceOf(JobCancelledError);
    expect(steps).toEqual(['a', 'b']);
    expect(f.log.at(-1)).toBe('stop');
    await expect(jobs.run({}, async () => { jobs.guard(); return 'ok'; })).resolves.toBe('ok');
  });

  it('the Android service timeout aborts the job with reason TIMEOUT', async () => {
    const f = fakeNotifier();
    const jobs = createBackgroundJobs(f.n);
    const gate = deferred<void>();
    const run = jobs.run({}, async () => { await gate.promise; jobs.guard(); });
    await new Promise((r) => setImmediate(r));
    f.timeout();
    expect(jobs.aborted).toBe('TIMEOUT');
    gate.resolve();
    await expect(run).rejects.toMatchObject({ reason: 'TIMEOUT' });
  });

  it('does not promote another already timed-out job into a fresh foreground service', async () => {
    const f=fakeNotifier(),jobs=createBackgroundJobs(f.n),started=deferred<void>(),aEnd=deferred<void>(),bEnd=deferred<void>();
    const a=jobs.run({text:'A'},async scope=>{await aEnd.promise;scope.guard();});
    const b=jobs.run({text:'B'},async scope=>{started.resolve();await bEnd.promise;scope.guard();});
    try {
      await started.promise;f.timeout();aEnd.resolve();await expect(a).rejects.toMatchObject({reason:'TIMEOUT'});
      expect(f.log.filter(entry=>entry==='start')).toHaveLength(1);
      bEnd.resolve();await expect(b).rejects.toMatchObject({reason:'TIMEOUT'});
    } finally {aEnd.resolve();bEnd.resolve();await Promise.allSettled([a,b]);jobs.dispose();}
  });

  it('cancel with no job running is a no-op; overlapping jobs share one notification', async () => {
    const f = fakeNotifier();
    const jobs = createBackgroundJobs(f.n);
    f.cancel();
    expect(jobs.aborted).toBeNull();
    const g1 = deferred<void>(); const g2 = deferred<void>();
    const a = jobs.run({}, () => g1.promise);
    const b = jobs.run({}, () => g2.promise);
    g1.resolve(); await a;
    expect(f.log).not.toContain('stop');
    g2.resolve(); await b;
    expect(f.log.filter((l) => l === 'start')).toHaveLength(2);
    expect(f.log.filter((l) => l === 'stop')).toHaveLength(1);
  });

  it('works without a notifier and unlistens on dispose', async () => {
    const plain = createBackgroundJobs(null);
    await expect(plain.run({}, async () => 5)).resolves.toBe(5);
    const f = fakeNotifier();
    createBackgroundJobs(f.n).dispose();
    expect(f.log).toContain('unlisten:cancel');
    expect(f.log).toContain('unlisten:timeout');
  });

  it('cancels only the job currently shown in the shared notification', async () => {
    const f = fakeNotifier(), jobs = createBackgroundJobs(f.n);
    const aStarted = deferred<void>(), bStarted = deferred<void>(), finish = deferred<void>();
    const a = jobs.run({ text: 'Analysing a game' }, async (scope) => { aStarted.resolve(); await finish.promise; scope.guard(); });
    const b = jobs.run({ text: 'Novelty Lab scan' }, async (scope) => { bStarted.resolve(); await finish.promise; scope.guard(); return 'kept'; });
    await Promise.all([aStarted.promise, bStarted.promise]);
    f.cancel();
    finish.resolve();
    const outcomes = await Promise.allSettled([a, b]);
    expect(outcomes[0]).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ reason: 'CANCELLED' }) });
    expect(outcomes[1]).toEqual({ status: 'fulfilled', value: 'kept' });
  });

  it('a notifier that refuses to start (app not visible) still lets the job run and does not call stop', async () => {
    const f = fakeNotifier({ startOk: false });
    const jobs = createBackgroundJobs(f.n);
    await jobs.run({}, async () => undefined);
    expect(f.log).not.toContain('stop');
  });
});
