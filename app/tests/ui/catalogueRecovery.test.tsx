import { act, fireEvent, render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../../src/App';
import { TrainingContentLoadError } from '../../src/data/seedContent';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';

test.each(['SYNCING', 'CONFLICT'] as const)('initial sign-in gates game screens until restore settles (%s)', async phase => {
  resetUiStores();
  const services = createDemoServices();
  let signedIn = false;
  let notify = () => {};
  let complete!: () => void;
  const restore = new Promise<void>(resolve => { complete = resolve; });
  services.account = {
    status: async () => ({
      player: signedIn ? { subject: 'test', playerId: 'test', name: 'Player' } : null,
      cloud: { phase, pending: 1, savedAt: null, sheetUrl: null,
        preview: { playerId: phase === 'SYNCING' ? 'test' : 'another', games: [
          { opponent: 'Preview opponent', result: '1-0', color: 'BLACK', date: '2026-12-13' }
        ] }, conflict: phase === 'CONFLICT' ? {
        phone: { gameCount: 2, savedAt: '2026-12-10' }, cloud: { gameCount: 3, savedAt: '2026-12-11' },
      } : undefined },
    }),
    subscribe: listener => { notify = listener; return () => {}; },
    signIn: async () => { signedIn = true; notify(); await restore; },
    signOut: async () => undefined, sync: async () => undefined, resolveConflict: async () => undefined,
  };
  const read = vi.spyOn(services.gameService, 'getActiveGame');
  render(<App services={services} />);
  const button = await screen.findByText('Sign in with Google');
  await act(async () => { fireEvent.click(button); });
  expect(read).not.toHaveBeenCalled();
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.getByText(/Restoring your games/)).toBeTruthy();
  if (phase === 'SYNCING') {
    expect(screen.getByText('Preview opponent')).toBeTruthy();
    expect(screen.getByText('Loss')).toBeTruthy();
  } else expect(screen.queryByText('Preview opponent')).toBeNull();
  await act(async () => { complete(); });
  if (phase === 'CONFLICT') {
    const first = await screen.findByRole('button', { name: 'Keep this phone’s 2 games' });
    expect(document.activeElement === first).toBe(true);
    return;
  }
  const navigation = await screen.findByRole('navigation', { name: 'Main' });
  await act(async () => { notify(); });
  expect(screen.getByRole('navigation', { name: 'Main' })).toBe(navigation);
});

test.each([false, true])('catalogue retry after sign-in waits for game recovery (active=%s)', async active => {
  resetUiStores();
  const services = createDemoServices();
  let playing = active;
  services.trainingRecovery = { gameActive: async () => playing };
  let signedIn = false;
  let notify = () => {};
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((_, reject) => { fail = reject; });
  services.account = {
    status: async () => ({
      player: signedIn ? { subject: 'test', playerId: 'test', name: 'Player' } : null,
      cloud: { phase: 'IDLE', pending: 0, savedAt: null, sheetUrl: null },
    }),
    subscribe: (listener) => { notify = listener; return () => {}; },
    signIn: async () => { signedIn = true; notify(); await pending; },
    signOut: async () => undefined, sync: async () => undefined, resolveConflict: async () => undefined,
  };
  const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => undefined);
  try {
    render(<App services={services} />);
    fireEvent.click(await screen.findByText('Sign in with Google'));
    await screen.findByText(/Restoring your games/);
    expect(screen.queryByRole('navigation')).toBeNull();
    await act(async () => { fail(new TrainingContentLoadError()); });
    if (active) {
      await screen.findByRole('navigation', { name: 'Main' });
      // The board may not have mounted yet when sign-in reports the error.
      expect(screen.queryByText(/Training could not load/)).toBeNull();
      act(() => useNav.getState().setLocked(true));
      expect(screen.queryByText(/Training could not load/)).toBeNull();
      playing = false;
      act(() => useNav.getState().setLocked(false));
    }
    expect((await screen.findByRole('alert')).textContent).toContain('Training could not load.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(reload).toHaveBeenCalledTimes(1);
  } finally { reload.mockRestore(); }
});
