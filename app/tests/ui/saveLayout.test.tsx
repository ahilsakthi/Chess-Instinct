import { act, fireEvent, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { AccountBoundary, AccountSettings } from '../../src/components/account/AccountBoundary';
import { createDemoServices } from '../../src/ui/demoServices';
import type { GoogleCloudStatus } from '../../src/shared/types';
import { renderUi } from './helpers';
test('account settings offer Drive backup without a spreadsheet export', async () => {
  const services = createDemoServices();
  const sync = vi.fn(async () => {});
  services.account = {
    status: async () => ({ player: { subject: 'id', playerId: 'settings', name: 'Alex' }, online:true,
      cloud: { phase:'IDLE', pending:0, savedAt:null, sheetUrl:null } }),
    subscribe: () => () => {}, sync, signIn: vi.fn(), signOut: vi.fn(), resolveConflict: vi.fn(),
  };
  renderUi(<AccountSettings />, { services });
  expect(await screen.findByText('Save now')).toBeTruthy();
  expect(screen.queryByText(/Google Sheets|Open your game log/)).toBeNull();
  expect(sync).not.toHaveBeenCalled();
});

test('save failure and retry keep the same header and game area without a footer', async () => {
  const services = createDemoServices();
  let cloud: GoogleCloudStatus = { phase: 'PENDING', pending: 1, savedAt: null, sheetUrl: null };
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(fn => fn());
  const sync = vi.fn(async () => {
    cloud = { ...cloud, phase: 'IDLE', pending: 0, savedAt: '2026-12-13' };
    notify();
  });
  services.account = {
    status: async () => ({ player: { subject: 'id', playerId: 'p', name: 'Alex' }, online: true, cloud }),
    subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    sync, signIn: vi.fn(), signOut: vi.fn(), resolveConflict: vi.fn(),
  };
  renderUi(<AccountBoundary><main>Board</main><nav>Play</nav></AccountBoundary>, { services });
  const header = await screen.findByRole('banner');
  const content = header.nextElementSibling;
  const nav = screen.getByRole('navigation');
  expect(within(header).getByText('Waiting to save')).toBeTruthy();
  await act(async () => { cloud = { ...cloud, phase: 'CHECKING', pending: 0, savedAt: '2026-12-13' }; notify(); });
  expect(within(header).getByText('Checking Drive…')).toBeTruthy();
  expect(within(header).queryByText('Waiting to save')).toBeNull();
  await act(async () => { cloud = { ...cloud, phase: 'CONFLICT', pending: 1 }; notify(); });
  expect(within(header).getByText('Sync paused')).toBeTruthy();
  expect(within(header).queryByText('✓ Saved')).toBeNull();
  const reason = 'Drive is missing your last save. Check Drive Trash, restore any missing save, then sync again.';
  await act(async () => { cloud = { ...cloud, phase: 'ERROR', message: reason }; notify(); });
  const retry = within(header).getByRole('button', { name: 'Try saving again', description: reason });
  expect(within(header).getByRole('alert').textContent).toBe(reason);
  const warning = within(header).getByRole('alert');
  expect(warning.id).not.toBe('account-save-reason'); // Legacy CSS clips this ID to one pixel.
  expect(warning.style.flexBasis).toBe('100%');
  expect(header.style.flexWrap).toBe('wrap');
  expect(header.parentElement?.children.length).toBe(2);
  expect(header.nextElementSibling).toBe(content);
  expect(screen.getByRole('navigation')).toBe(nav);
  const settings = renderUi(<AccountSettings />, { services });
  expect(await within(settings.container).findByText(reason)).toBeTruthy();
  await act(async () => { fireEvent.click(retry); });
  expect(sync).toHaveBeenCalledTimes(1);
  expect(within(header).getByText('✓ Saved')).toBeTruthy();
  expect(header.nextElementSibling).toBe(content);
  expect(screen.getByRole('navigation')).toBe(nav);
  expect(screen.queryByText(reason)).toBeNull();
});
