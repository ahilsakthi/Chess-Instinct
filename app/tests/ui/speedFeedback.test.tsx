import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';
import { renderUi } from './helpers';

it('shows speed-test progress immediately, ignores repeat taps, and allows retry after failure', async () => {
  resetUiStores();
  const services = createDemoServices();
  let rejectTest!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => { rejectTest = reject; });
  const run = vi.spyOn(services.training.calibration, 'runBenchmark').mockReturnValueOnce(pending);
  const status = vi.spyOn(services.settings, 'engineStatus');
  renderUi(<SettingsScreen />, { services });
  await screen.findByText(/Main engine:/);
  const button = screen.getByRole('button', { name: 'Re-run phone speed test' }) as HTMLButtonElement;
  fireEvent.click(button);
  expect(button.textContent).toBe('Measuring…');
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(run).toHaveBeenCalledTimes(1);
  await act(async () => rejectTest(new Error('Engine unavailable')));
  expect(await screen.findByText('Engine unavailable')).toBeTruthy();
  expect(button.disabled).toBe(false);
  expect(button.textContent).toBe('Re-run phone speed test');
  fireEvent.click(button);
  expect(await screen.findByText('Speed test finished.')).toBeTruthy();
  await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
  expect(run).toHaveBeenCalledTimes(2);
  expect(button.disabled).toBe(false);
});

it('shows which engine took over after a successful speed test', async () => {
  resetUiStores();
  const services = createDemoServices();
  const initial = await services.settings.engineStatus();
  vi.spyOn(services.settings, 'engineStatus')
    .mockResolvedValueOnce(initial)
    .mockResolvedValue({ ...initial, nativeOk: false, wasmFallbackActive: true });
  renderUi(<SettingsScreen />, { services });
  await screen.findByText(/Main engine: Stockfish/);
  fireEvent.click(screen.getByRole('button', { name: 'Re-run phone speed test' }));
  expect(await screen.findByText('Backup engine: Stockfish')).toBeTruthy();
  expect(screen.queryByText(/Main engine:/)).toBeNull();
});
