import { expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  listeners: new Map<string, (payload: {jobId?: string}) => void>(),
  start: vi.fn(async (_p: unknown) => undefined), update: vi.fn(async (_p: unknown) => undefined),
  stop: vi.fn(async () => undefined),
}));
vi.mock('../../src/platform/plugins', () => ({
  hasNativePlugin: () => true,
  AnalysisService: {
    start: native.start, update: native.update, stop: native.stop,
    async addListener(event: string, fn: (payload: {jobId?: string}) => void) {
      native.listeners.set(event, fn);
      return {async remove() { native.listeners.delete(event); }};
    },
  },
}));
import { createBackgroundJobNotifier } from '../../src/platform/analysisService';

it('forwards native owner identity and refuses unscoped retained Cancel events', async () => {
  const notifier = createBackgroundJobNotifier(), cancel = vi.fn();
  const unsubscribe = notifier.onCancelRequested(cancel);
  await notifier.start({jobId:'A',text:'First'});
  native.listeners.get('cancelRequested')!({jobId:'A'});
  native.listeners.get('cancelRequested')!({});
  native.listeners.get('cancelRequested')!({jobId:''});
  expect(cancel.mock.calls).toEqual([['A']]);
  await notifier.start({jobId:'B',text:'Second'});
  await notifier.update({jobId:'B',progress:1,total:4});
  expect(native.start).toHaveBeenLastCalledWith({jobId:'B',text:'Second'});
  expect(native.update).toHaveBeenLastCalledWith({jobId:'B',progress:1,total:4});
  unsubscribe();await Promise.resolve();
  expect(native.listeners.has('cancelRequested')).toBe(false);
});
