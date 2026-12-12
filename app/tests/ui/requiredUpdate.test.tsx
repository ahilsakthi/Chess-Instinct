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
  await screen.findByRole('button', { name: 'Update now' });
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
  fireEvent.click(await screen.findByRole('button', { name: 'Update now' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel download' }));
  expect(cancel).toHaveBeenCalledOnce();
  act(() => attempts[0]?.({ phase: 'CANCELLED' }));
  expect(screen.getByRole('alert').textContent).toMatch(/cancelled/i);
  fireEvent.click(screen.getByRole('button', { name: 'Update now' }));
  act(() => attempts[1]?.({ phase: 'FAILED', message: 'Android could not install it.' }));
  expect(screen.getByRole('alert').textContent).toBe('Android could not install it.');
  expect(screen.getByRole('button', { name: 'Update now' })).toBeTruthy();
  expect(document.querySelector('main')?.hasAttribute('inert')).toBe(true);
});

test('a cancelled native backup stays required and success is shown only after confirmation', async () => {
  const { attempts } = renderUpdate({ check: async () => ({ ...OFFER, requiresBackup: true }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Update now' }));
  expect(screen.getByRole('status').textContent).toMatch(/save your backup/i);
  expect(screen.queryByText('Backup saved.')).toBeNull();
  expect(screen.queryByRole('progressbar')).toBeNull();
  act(() => attempts[0]?.({ phase: 'BACKUP_CANCELLED' }));
  expect(screen.getByRole('alert').textContent).toMatch(/backup cancelled/i);
  expect(document.querySelector('main')?.hasAttribute('inert')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Update now' }));
  act(() => attempts[0]?.({ phase: 'BACKUP_SAVED' }));
  expect(screen.queryByText('Backup saved.')).toBeNull();
  act(() => attempts[1]?.({ phase: 'BACKUP_SAVED' }));
  act(() => attempts[1]?.({ phase: 'DOWNLOADING', fraction: 0.5 }));
  expect(screen.getByText('Backup saved.')).toBeTruthy();
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
});

test('a replaced Android installer cannot change the latest attempt', async () => {
  const { attempts } = renderUpdate();
  fireEvent.click(await screen.findByRole('button', { name: 'Update now' }));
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
  await screen.findByRole('button', { name: 'Update now' });
  await act(async () => { firstPermission.resolve(true); });
  expect(screen.getByRole('button', { name: 'Update now' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Allow updates' })).toBeNull();
});

test('installer completion keeps the gate until the service verifies that play can resume', async () => {
  const verify = deferred<AppUpdateStatus>();
  const check = vi.fn<() => Promise<AppUpdateStatus>>().mockResolvedValueOnce(OFFER).mockReturnValue(verify.promise);
  const { attempts } = renderUpdate({ check });
  fireEvent.click(await screen.findByRole('button', { name: 'Update now' }));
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
  expect(await screen.findByRole('button', { name: 'Update now' })).toBeTruthy();
  expect(check).toHaveBeenCalledOnce();
});
