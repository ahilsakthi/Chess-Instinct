import { act, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { AccountBoundary } from '../../src/components/account/AccountBoundary';
import { createDemoServices } from '../../src/ui/demoServices';
import { renderUi } from './helpers';

test('reads the account once at startup and refreshes on connectivity and sign-out', async () => {
  const services = createDemoServices();
  let signedIn = true;
  let refresh: () => void = () => {};
  const status = vi.fn(async () => ({
    player: signedIn ? { subject: 'id', playerId: 'p', name: 'Alex' } : null,
    online: true,
    cloud: { phase: 'IDLE' as const, pending: 0, savedAt: null, sheetUrl: null },
  }));
  services.account = { status, subscribe: listener => { refresh = listener; return () => {}; },
    signIn: vi.fn(), signOut: vi.fn(), sync: vi.fn(), resolveConflict: vi.fn() };
  services.gameService.getActiveGame = vi.fn(async () => null);
  renderUi(<AccountBoundary>Board</AccountBoundary>, { services });
  expect(await screen.findByText('Board')).toBeTruthy();
  expect(status).toHaveBeenCalledTimes(1);
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(status).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('Board')).toBeNull();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(status).toHaveBeenCalledTimes(3);
  expect(screen.getByText('Board')).toBeTruthy();
  signedIn = false;
  await act(async () => { refresh(); });
  expect(status).toHaveBeenCalledTimes(4);
  expect(screen.queryByText('Board')).toBeNull();
  expect(screen.getByText('Sign in with Google')).toBeTruthy();
});
