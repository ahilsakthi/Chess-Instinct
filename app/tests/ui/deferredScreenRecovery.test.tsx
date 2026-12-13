import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../../src/App';
import { ScreenGuard } from '../../src/components/common/ScreenGuard';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';

vi.mock('../../src/screens/Plan/PlanScreen', () => { throw new Error('Unavailable route asset'); });

beforeEach(() => {
  resetUiStores();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); resetUiStores(); });

test('only a repeated route import failure offers an explicit reload outside a live game', async () => {
  const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => undefined);
  useNav.getState().go('plan');
  render(<App services={createDemoServices()} />);
  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(screen.queryByText('Reload app')).toBeNull();
  fireEvent.click(retry);
  await screen.findByRole('button', { name: 'Reload app' });
  expect(reload).not.toHaveBeenCalled();
  act(() => useNav.getState().setLocked(true));
  expect(screen.queryByText('Reload app')).toBeNull();
  act(() => useNav.getState().setLocked(false));
  fireEvent.click(screen.getByRole('button', { name: 'Reload app' }));
  expect(reload).toHaveBeenCalledTimes(1);
});

test('ordinary render errors with the same message keep the original retry', () => {
  const Crash = (): never => { throw new Error('Screen could not load'); };
  render(<ScreenGuard onReload={vi.fn()}><Crash /></ScreenGuard>);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(screen.queryByText('Reload app')).toBeNull();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});
