// @vitest-environment happy-dom
import { act, fireEvent, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { renderUi } from '../ui/helpers';

it('requires explicit confirmation before restoring deferred games', async () => {
  const services = createDemoServices();
  const bytes = new Uint8Array([1,2]);
  services.backup.hasLegacyGames = async () => true;
  services.backup.legacyBackup = async () => bytes;
  services.backup.restore = vi.fn(async () => ({ ok: true, message: 'Recovered safely.' }));
  renderUi(<SettingsScreen />, {services});
  const click = async (name: string) => {
    const button = await screen.findByRole('button',{name});
    await act(async () => { fireEvent.click(button); });
  };
  await click('Recover games from before sign-in');
  await click('Cancel restore');
  expect(services.backup.restore).not.toHaveBeenCalled();
  await click('Recover games from before sign-in');
  await click('Replace with this backup');
  await screen.findByText('Recovered safely.');
  expect(services.backup.restore).toHaveBeenCalledWith(bytes);
});
