import { act, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { AccountBoundary } from '../../src/components/account/AccountBoundary';
import { createDemoServices } from '../../src/ui/demoServices';
import { liveGame, renderUi } from './helpers';

afterEach(() => { vi.useRealTimers(); });

async function connection(event: 'online' | 'offline') {
  await act(async () => { window.dispatchEvent(new Event(event)); });
}

async function advance() {
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
}

async function reconnect() {
  vi.useFakeTimers();
  const services = createDemoServices();
  let online = true;
  const status = vi.fn(async () => ({
    player: { subject: 'id', playerId: 'p', name: 'Alex' }, online,
    cloud: { phase: 'IDLE' as const, pending: 0, savedAt: null, sheetUrl: null },
  }));
  services.account = { status, subscribe: () => () => undefined, signIn: vi.fn(),
    signOut: vi.fn(), sync: vi.fn(), resolveConflict: vi.fn() };
  services.gameService.getActiveGame = vi.fn(async () => liveGame());
  services.gameService.pause = vi.fn(async () => liveGame());
  renderUi(<AccountBoundary>Board</AccountBoundary>, { services });
  await act(async () => {});
  expect(screen.getByText('Board')).toBeTruthy();
  online = false;
  await connection('offline');
  expect(services.gameService.pause).toHaveBeenCalledWith('g1', 'BACKGROUNDED');
  await connection('online');
  expect(screen.getByText('Connect to keep playing')).toBeTruthy();
  return { status, restore: () => { online = true; }, pause: services.gameService.pause };
}

test('rechecks native connectivity after an early WebView online event without another tap', async () => {
  const { restore, pause } = await reconnect();
  restore();
  await advance();
  expect(screen.queryByText('Board')).toBeTruthy();
  expect(pause).toHaveBeenCalledTimes(1);
});

test('bounds retries and cancels pending checks when the WebView goes offline', async () => {
  const { status } = await reconnect();
  status.mockClear();
  for (let i = 0; i < 6; i++) await advance();
  expect(status).toHaveBeenCalledTimes(4);
  expect(screen.queryByText('Board')).toBeNull();
  await connection('offline');
  await connection('online');
  await advance();
  await connection('offline');
  status.mockClear();
  await advance();
  expect(status).not.toHaveBeenCalled();
});
