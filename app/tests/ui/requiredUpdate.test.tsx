import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { UpdateGate } from '../../src/screens/Update/UpdateGate';
import { ServicesProvider } from '../../src/ui/ServicesContext';
import { createDemoServices } from '../../src/ui/demoServices';
import type { AppUpdatePhase, AppUpdateService, AppUpdateStatus } from '../../src/ui/services';
import { resetUiStores, useNav } from '../../src/ui/stores';

const OFFER = { gate: 'BLOCK', versionName: 'v1.2.0' } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function renderUpdate(overrides: Partial<AppUpdateService> = {}) {
  const attempts: Array<(phase: AppUpdatePhase) => void> = [];
  const service: AppUpdateService = {
    check: vi.fn(async () => OFFER),
    needsInstallPermission: async () => false,
    openInstallPermission: async () => undefined,
    start: async (onPhase) => { attempts.push(onPhase); },
    cancel: async () => undefined,
    ...overrides,
  };
  render(<ServicesProvider services={{ ...createDemoServices(), appUpdate: service }}>
    <UpdateGate />
    <main><button type="button">Play another game</button></main>
  </ServicesProvider>);
  return { attempts, service };
}

beforeEach(() => resetUiStores());

test('a temporary failed check keeps the confirmed gate and its background inert', async () => {
  const check = vi.fn<() => Promise<AppUpdateStatus>>().mockResolvedValueOnce(OFFER).mockResolvedValue({ gate: 'NONE' });
  renderUpdate({ check });
  await screen.findByRole('button', { name: 'Download update' });
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(check).toHaveBeenCalledTimes(2);
  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).toMatch(/install this chess boy update before starting another game/i);
  expect(document.querySelector('main')?.hasAttribute('inert')).toBe(true);
  expect(within(dialog).queryByRole('button', { name: /skip|later|continue|close/i })).toBeNull();
  fireEvent.keyDown(dialog, { key: 'Escape' });
  expect(screen.getByRole('alertdialog')).toBeTruthy();
});

test('a confirmed update waits for the active game and then blocks on an unknown recheck', async () => {
  const first = deferred<AppUpdateStatus>();
  const afterGame = deferred<AppUpdateStatus>();
  const check = vi.fn<() => Promise<AppUpdateStatus>>().mockReturnValueOnce(first.promise).mockReturnValue(afterGame.promise);
  renderUpdate({ check });
  act(() => useNav.getState().setLocked(true));
  await act(async () => { first.resolve(OFFER); });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(document.querySelector('main')?.hasAttribute('inert')).toBe(false);
  act(() => useNav.getState().setLocked(false));
  expect(await screen.findByRole('alertdialog')).toBeTruthy();
  await act(async () => { afterGame.resolve({ gate: 'NONE' }); });
  expect(screen.getByRole('alertdialog')).toBeTruthy();
});

test('cancelling a download and retrying an installer failure leave no way to start play', async () => {
  const cancel = vi.fn(async () => undefined);
  const { attempts } = renderUpdate({ cancel });
  fireEvent.click(await screen.findByRole('button', { name: 'Download update' }));
  act(() => attempts[0]?.({ phase: 'DOWNLOADING', fraction: null }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel download' }));
  expect(cancel).toHaveBeenCalledOnce();
  act(() => attempts[0]?.({ phase: 'CANCELLED' }));
  expect(screen.getByRole('alert').textContent).toMatch(/cancelled/i);
  fireEvent.click(screen.getByRole('button', { name: 'Download update' }));
  act(() => attempts[1]?.({ phase: 'FAILED', message: 'Android could not install it.' }));
  expect(screen.getByRole('alert').textContent).toBe('Android could not install it.');
  expect(screen.getByRole('button', { name: 'Download update' })).toBeTruthy();
  expect(document.querySelector('main')?.hasAttribute('inert')).toBe(true);
});

test('a cancelled native backup stays required and success is shown only after confirmation', async () => {
  const { attempts } = renderUpdate({ check: async () => ({ ...OFFER, requiresBackup: true }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Download update' }));
  expect(screen.getByRole('status').textContent).toMatch(/Checking update/);
  act(() => attempts[0]?.({ phase: 'BACKING_UP' }));
  expect(screen.getByRole('status').textContent).toMatch(/preparing your backup/i);
  expect(screen.queryByText('Backup saved.')).toBeNull();
  expect(screen.getByRole('progressbar').hasAttribute('value')).toBe(false);
  expect(screen.queryByText(/Android window/)).toBeNull();
  act(() => attempts[0]?.({ phase: 'BACKUP_CANCELLED' }));
  expect(screen.getByRole('alert').textContent).toMatch(/backup cancelled/i);
  expect(document.querySelector('main')?.hasAttribute('inert')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Download update' }));
  act(() => attempts[0]?.({ phase: 'BACKUP_SAVED' }));
  expect(screen.queryByText('Backup saved.')).toBeNull();
  act(() => attempts[1]?.({ phase: 'BACKUP_SAVED' }));
  act(() => attempts[1]?.({ phase: 'DOWNLOADING', fraction: 0.5 }));
  expect(screen.getByText('Backup saved.')).toBeTruthy();
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
});

test('shows actual update steps, without inventing a percentage or restarting on picker return', async () => {
  const { attempts, service } = renderUpdate({ check: vi.fn(async () => ({ ...OFFER, requiresBackup: true })) });
  fireEvent.click(await screen.findByRole('button', { name: 'Download update' }));
  const phase = (next: AppUpdatePhase) => act(() => attempts[0]?.(next));
  const bar = () => screen.getByRole('progressbar');
  expect(bar().getAttribute('aria-valuenow')).toBeNull();
  phase({ phase: 'BACKING_UP', fraction: 0.31 });
  expect(bar().getAttribute('aria-valuenow')).toBe('31');
  phase({ phase: 'BACKING_UP', fraction: 0.999 });
  expect(bar().getAttribute('aria-valuenow')).toBe('99');
  phase({ phase: 'BACKING_UP', fraction: 1 });
  expect(bar().getAttribute('aria-valuenow')).toBe('100');
  phase({ phase: 'CHOOSING_BACKUP' });
  expect(screen.getByRole('status').textContent).toMatch(/Save.*Android/i);
  expect(bar().hasAttribute('value')).toBe(false);
  await act(async () => { window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('online')); });
  expect(service.check).toHaveBeenCalledTimes(1);
  phase({ phase: 'SAVING_BACKUP' });
  expect(screen.getByRole('status').textContent).toMatch(/Saving your backup/);
  expect(screen.queryByText('Backup saved.')).toBeNull();
  phase({ phase: 'BACKUP_SAVED' });
  phase({ phase: 'DOWNLOADING', fraction: null });
  expect(bar().hasAttribute('value')).toBe(false);
  expect(screen.getByRole('button', { name: 'Cancel download' })).toBeTruthy();
  phase({ phase: 'VERIFYING' });
  expect(bar().getAttribute('aria-label')).toMatch(/Checking/);
  expect(within(screen.getByRole('alertdialog')).queryByRole('button')).toBeNull();
  phase({ phase: 'PREPARING_INSTALL' });
  expect(bar().getAttribute('aria-label')).toMatch(/installer/);
  phase({ phase: 'CONFIRM' });
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.getByRole('button', { name: 'Show it again' })).toBeTruthy();
});

test('slow preparation offers guidance that clears when Android asks for a folder', async () => {
  const { attempts } = renderUpdate({ check: async () => ({ ...OFFER, requiresBackup: true }) });
  const start = await screen.findByRole('button', { name: 'Download update' });
  vi.useFakeTimers();
  try {
    fireEvent.click(start);
    act(() => attempts[0]?.({ phase: 'BACKING_UP' }));
    act(() => vi.advanceTimersByTime(12000));
    expect(screen.getByText(/Keep Chess Boy open/)).toBeTruthy();
    act(() => attempts[0]?.({ phase: 'CHOOSING_BACKUP' }));
    expect(screen.queryByText(/Keep Chess Boy open/)).toBeNull();
    expect(within(screen.getByRole('alertdialog')).queryByRole('button')).toBeNull();
  } finally { vi.useRealTimers(); }
});

test('a replaced Android installer cannot change the latest attempt', async () => {
  const { attempts } = renderUpdate();
  fireEvent.click(await screen.findByRole('button', { name: 'Download update' }));
  act(() => attempts[0]?.({ phase: 'CONFIRM' }));
  fireEvent.click(screen.getByRole('button', { name: 'Show it again' }));
  act(() => attempts[0]?.({ phase: 'CANCELLED' }));
  expect(screen.getByRole('progressbar')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  act(() => attempts[1]?.({ phase: 'DOWNLOADING', fraction: 0.5 }));
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
});

test('a permission reply from an earlier check cannot overwrite the currently granted state', async () => {
  const firstPermission = deferred<boolean>();
  const permission = vi.fn<() => Promise<boolean>>().mockReturnValueOnce(firstPermission.promise).mockResolvedValue(false);
  renderUpdate({ needsInstallPermission: permission });
  await waitFor(() => expect(permission).toHaveBeenCalledOnce());
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await screen.findByRole('button', { name: 'Download update' });
  await act(async () => { firstPermission.resolve(true); });
  expect(screen.getByRole('button', { name: 'Download update' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Allow update download' })).toBeNull();
});

test('installer completion keeps the gate until the service verifies that play can resume', async () => {
  const verify = deferred<AppUpdateStatus>();
  const check = vi.fn<() => Promise<AppUpdateStatus>>().mockResolvedValueOnce(OFFER).mockReturnValue(verify.promise);
  const { attempts } = renderUpdate({ check });
  fireEvent.click(await screen.findByRole('button', { name: 'Download update' }));
  act(() => attempts[0]?.({ phase: 'DONE' }));
  await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  await act(async () => { verify.resolve({ gate: 'NONE', policyResolved: true }); });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(document.querySelector('main')?.hasAttribute('inert')).toBe(false);
});

test('a new game policy notification opens the gate without another check', async () => {
  const check = vi.fn<() => Promise<AppUpdateStatus>>().mockResolvedValue({ gate: 'NONE' });
  let report: (status: AppUpdateStatus) => void = () => undefined;
  const subscribe = vi.fn((listener: (status: AppUpdateStatus) => void) => {
    report = listener;
    return () => undefined;
  });
  renderUpdate({ check, subscribe });
  await waitFor(() => expect(check).toHaveBeenCalledOnce());
  act(() => report(OFFER));
  expect(await screen.findByRole('button', { name: 'Download update' })).toBeTruthy();
  expect(check).toHaveBeenCalledOnce();
});

test('returning from Android settings enables the download without waiting on the network', async () => {
  const slow = deferred<AppUpdateStatus>();
  const check = vi.fn<() => Promise<AppUpdateStatus>>()
    .mockResolvedValueOnce({ ...OFFER, notes: '- One\n- Two', requiresBackup: true }).mockReturnValue(slow.promise);
  const permission = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValue(false);
  const open = vi.fn(async () => undefined);
  const { attempts } = renderUpdate({ check, needsInstallPermission: permission, openInstallPermission: open });
  const allow = await screen.findByRole('button', { name: 'Allow update download' });
  const notes = screen.getByRole('list');
  expect(allow.compareDocumentPosition(notes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(allow);
  expect(open).toHaveBeenCalledOnce();
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
  });
  expect(attempts).toHaveLength(0);
  const download = await screen.findByRole('button', { name: 'Download update' });
  expect(download.compareDocumentPosition(notes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(download);
  expect(attempts).toHaveLength(1);
  expect(screen.getByRole('status').textContent).toMatch(/Checking update/i);
  await act(async () => { slow.resolve({ gate: 'NONE' }); });
  expect(screen.getByRole('alertdialog')).toBeTruthy();
});

test('manual permission retry stays local and keeps play blocked until installation', async () => {
  const permission = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce(true).mockResolvedValue(false);
  const { attempts, service } = renderUpdate({ needsInstallPermission: permission });
  fireEvent.click(await screen.findByRole('button', { name: 'Check permission again' }));
  await screen.findByRole('button', { name: 'Allow update download' });
  fireEvent.click(screen.getByRole('button', { name: 'Check permission again' }));
  await screen.findByRole('button', { name: 'Download update' });
  expect(attempts).toHaveLength(0);
  expect(service.check).toHaveBeenCalledOnce();
  expect(document.querySelector('main')?.hasAttribute('inert')).toBe(true);
});

test('Android settings return unlocks Download even when WebView misses resume and focus events', async () => {
  const returned = deferred<void>();
  const needsInstallPermission = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValue(false);
  const { attempts, service } = renderUpdate({ needsInstallPermission, openInstallPermission: () => returned.promise });
  fireEvent.click(await screen.findByRole('button', { name: 'Allow update download' }));
  await act(async () => returned.resolve(undefined));
  const download = screen.getByRole('button', { name: 'Download update' });
  expect(attempts).toHaveLength(0);
  expect(service.check).toHaveBeenCalledOnce();
  fireEvent.click(download);
  expect(attempts).toHaveLength(1);
  expect(screen.getByRole('alertdialog')).toBeTruthy();
});

test('an unresponsive Android permission call offers local retry and ignores a late denial', async () => {
  const stale = deferred<boolean>();
  const needsInstallPermission = vi.fn<() => Promise<boolean>>().mockReturnValueOnce(stale.promise).mockResolvedValue(false);
  vi.useFakeTimers();
  try {
    const { attempts } = renderUpdate({ needsInstallPermission });
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    fireEvent.click(screen.getByRole('button', { name: 'Check permission again' }));
    await act(async () => stale.resolve(true));
    expect(screen.getByRole('button', { name: 'Download update' })).toBeTruthy();
    expect(attempts).toHaveLength(0);
  } finally { vi.useRealTimers(); }
});
