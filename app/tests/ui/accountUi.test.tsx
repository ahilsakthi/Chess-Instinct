import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../../src/App';
import { createDemoServices } from '../../src/ui/demoServices';
import type { GoogleCloudStatus, GooglePlayer } from '../../src/shared/types';
import { resetUiStores } from '../../src/ui/stores';
import { renderUi } from './helpers';
import { liveGame } from './helpers';

beforeEach(() => resetUiStores());
test('signed-out account gates screens, then restores and shows the player', async () => {
  const s = createDemoServices();
  let player: GooglePlayer | null = null;
  const cloud: GoogleCloudStatus = { phase: 'IDLE', pending: 0, savedAt: null, sheetUrl: null };
  s.isDemo = false;
  s.account = {
    status: async () => ({ player, cloud }), subscribe: () => () => undefined,
    signIn: async () => { player = { subject: 'id', playerId: 'player', name: 'Alex', photoUrl: 'https://example.test/photo' }; },
    signOut: async () => { player = null; }, sync: async () => undefined, resolveConflict: async () => undefined,
  };
  const gameRead = vi.spyOn(s.gameService, 'getActiveGame');
  renderUi(<App services={s} />);
  const signIn = await screen.findByRole('button', { name: 'Sign in with Google' });
  expect(screen.getByRole('heading', { name: 'Chess Boy' })).toBeTruthy();
  expect(screen.getByText('Sign in to the game.')).toBeTruthy();
  expect(screen.queryByText(/save your games and progress to Google Drive/i)).toBeNull();
  fireEvent.click(signIn);
  expect(gameRead).not.toHaveBeenCalled();
  expect(await screen.findByText('Alex')).toBeTruthy();
  expect(screen.getByRole('img', { name: 'Alex' })).toBeTruthy();
  expect(await screen.findByRole('navigation', { name: 'Main' })).toBeTruthy();
});

test('a two-phone conflict requires a counted choice and a failed sync can retry', async () => {
  const s = createDemoServices();
  let cloud: GoogleCloudStatus = { phase: 'CONFLICT', pending: 1, savedAt: null, sheetUrl: null,
    conflict: { phone: { gameCount: 12, savedAt: '2026-12-10' }, cloud: { gameCount: 15, savedAt: '2026-12-09' } } };
  const resolve = vi.fn(async () => { cloud = { phase: 'IDLE', pending: 0, savedAt: '2026-12-10', sheetUrl: null }; });
  s.account = { status: async () => ({ player: { subject: 'id', playerId: 'p', name: 'Alex' }, cloud }),
    subscribe: () => () => undefined, signIn: async () => undefined, signOut: async () => undefined, sync: async () => undefined, resolveConflict: resolve };
  renderUi(<App services={s} />);
  expect(await screen.findByRole('dialog', { name: 'Choose your games' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Keep this phone’s 12 games' }));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('LOCAL'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('a signed-in phone without internet pauses its game and gates play until reconnect', async () => {
  const s = createDemoServices();
  let online = false;
  s.gameService.getActiveGame = vi.fn(async () => liveGame());
  s.gameService.pause = vi.fn(async () => liveGame({ clock: { whiteMs: 900000, blackMs: 900000, incrementMs: 10000, runningSince: null } }));
  s.account = { status: async () => ({ player: { subject: 'id', playerId: 'p', name: 'Alex' }, online, cloud: { phase: 'IDLE', pending: 0, savedAt: null, sheetUrl: null } }),
    subscribe: () => () => undefined, signIn: async () => undefined, signOut: async () => undefined, sync: async () => undefined, resolveConflict: async () => undefined };
  renderUi(<App services={s} />);
  expect(await screen.findByRole('heading', { name: 'Connect to keep playing' })).toBeTruthy();
  await waitFor(() => expect(s.gameService.pause).toHaveBeenCalledWith('g1', 'BACKGROUNDED'));
  expect(screen.queryByRole('navigation')).toBeNull();
  online = true;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('navigation', { name: 'Main' })).toBeTruthy();
});

test('legacy prompt shows the new account and requires another choice before continuing', async () => {
  const s = createDemoServices();
  const signIn = vi.fn<() => Promise<void>>()
    .mockRejectedValueOnce({ code: 'LEGACY_ACCOUNT_CHOICE', playerId: 'a', accountLabel: 'Player A' })
    .mockRejectedValueOnce({ code: 'LEGACY_ACCOUNT_CHOICE', playerId: 'b', accountLabel: 'Player B' })
    .mockRejectedValueOnce(new Error('cancelled'));
  s.account = {
    status: async () => ({ player: null, cloud: { phase: 'IDLE', pending: 0, savedAt: null, sheetUrl: null } }),
    subscribe: () => () => undefined, signIn, signOut: async () => undefined,
    sync: async () => undefined, resolveConflict: async () => undefined,
  };
  renderUi(<App services={s} />);
  fireEvent.click(await screen.findByText('Sign in with Google'));
  expect(await screen.findByText('Player A')).toBeTruthy();
  fireEvent.click(screen.getByText('Keep this phone’s games'));
  expect(await screen.findByText('Player B')).toBeTruthy();
  expect(signIn).toHaveBeenLastCalledWith({ expectedPlayerId: 'a', adoptLocalData: true });
  fireEvent.click(screen.getByText('Use this account’s saved games'));
  expect(await screen.findByText('Sign in with Google')).toBeTruthy();
  expect(signIn).toHaveBeenLastCalledWith({ expectedPlayerId: 'b', adoptLocalData: false });
});

test('a live legacy game offers account selection instead of a blocked restore', async () => {
  const s = createDemoServices();
  const signIn = vi.fn<() => Promise<void>>()
    .mockRejectedValueOnce({ code: 'LEGACY_ACCOUNT_CHOICE', playerId: 'a', accountLabel: 'Player A', activeGame: true })
    .mockRejectedValueOnce({ code: 'LEGACY_ACCOUNT_CHOICE', playerId: 'b', accountLabel: 'Player B', activeGame: true })
    .mockResolvedValueOnce(undefined);
  s.account = {
    status: async () => ({ player: null, cloud: { phase: 'IDLE', pending: 0, savedAt: null, sheetUrl: null } }),
    subscribe: () => () => undefined, signIn, signOut: async () => undefined,
    sync: async () => undefined, resolveConflict: async () => undefined,
  };
  renderUi(<App services={s} />);
  fireEvent.click(await screen.findByText('Sign in with Google'));
  expect(await screen.findByText('Player A')).toBeTruthy();
  expect(screen.queryByText('Use this account’s saved games')).toBeNull();
  expect(screen.getByText(/unfinished game/i)).toBeTruthy();
  fireEvent.click(screen.getByText('Choose another account'));
  expect(await screen.findByText('Player B')).toBeTruthy();
  expect(signIn).toHaveBeenLastCalledWith();
  fireEvent.click(screen.getByText('Keep this phone’s games'));
  expect(await screen.findByText('Sign in with Google')).toBeTruthy();
  expect(signIn).toHaveBeenLastCalledWith({ expectedPlayerId: 'b', adoptLocalData: true });
});

test('a failed Google picker explains account setup and lets the player retry after reconnecting', async () => {
  const s = createDemoServices();
  let player: GooglePlayer | null = null;
  const signIn = vi.fn(async () => { player = { subject: 'id', playerId: 'player', name: 'Alex' }; })
    .mockRejectedValueOnce(Object.assign(new Error('Google couldn’t open sign-in. Check Google Play services.'), {
      code: 'GOOGLE_PROVIDER_UNAVAILABLE',
    }));
  s.account = {
    status: async () => ({ player, cloud: { phase: 'IDLE', pending: 0, savedAt: null, sheetUrl: null } }),
    subscribe: () => () => undefined, signIn,
    signOut: async () => undefined, sync: async () => undefined, resolveConflict: async () => undefined,
  };
  renderUi(<App services={s} />);
  const guidance = 'Check Google Play services. If this phone has no Google account, add one in Android Settings. Then try again.';
  fireEvent.click(await screen.findByText('Sign in with Google'));
  expect(await screen.findByText(guidance)).toBeTruthy();
  fireEvent(window, new Event('offline'));
  expect(screen.getByText('Connect to the internet to sign in.')).toBeTruthy();
  expect(screen.queryByText(guidance)).toBeNull();
  fireEvent(window, new Event('online'));
  fireEvent.click(await screen.findByText('Sign in with Google'));
  expect(await screen.findByRole('navigation', { name: 'Main' })).toBeTruthy();
  expect(signIn).toHaveBeenCalledTimes(2);
});

test('offline guidance takes priority over a previous sign-in error', async () => {
  const s = createDemoServices();
  s.account = {
    status: async () => ({ player: null, cloud: { phase: 'IDLE', pending: 0, savedAt: null, sheetUrl: null } }),
    subscribe: () => () => undefined, signIn: async () => { throw new Error('Sign-in closed. Try again.'); },
    signOut: async () => undefined, sync: async () => undefined, resolveConflict: async () => undefined,
  };
  renderUi(<App services={s} />);
  fireEvent.click(await screen.findByText('Sign in with Google'));
  expect(await screen.findByText('Sign-in closed. Try again.')).toBeTruthy();
  fireEvent(window, new Event('offline'));
  expect(screen.getByText('Connect to the internet to sign in.')).toBeTruthy();
  expect(screen.queryByText('Sign-in closed. Try again.')).toBeNull();
});
