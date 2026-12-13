import { act, fireEvent, render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../../src/App';
import { TrainingContentLoadError } from '../../src/data/seedContent';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';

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
    await screen.findByRole('navigation', { name: 'Main' });
    await act(async () => { fail(new TrainingContentLoadError()); });
    if (active) {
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
