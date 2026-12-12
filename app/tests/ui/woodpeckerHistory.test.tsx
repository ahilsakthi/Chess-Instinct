import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';
import { TacticsScreen } from '../../src/screens/Tactics/TacticsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';
import { renderUi } from './helpers';

beforeEach(() => resetUiStores());

it('keeps completed history reachable when the current round fails to load', async () => {
  const services = createDemoServices();
  const state = services.training.woodpecker.state;
  services.training.woodpecker.state = vi.fn().mockRejectedValueOnce(new Error('Could not open the current round.')).mockImplementation(state);
  renderUi(<TacticsScreen />, { services });
  fireEvent.click(await screen.findByRole('tab', { name: 'Repeat rounds' }));
  expect(await screen.findByText('Could not open the current round.')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Round history' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry repeat rounds' }));
  expect(await screen.findByRole('button', { name: 'Create set' })).toBeTruthy();
});

it('shows the final set and recorded history alongside the new-set action', async () => {
  const services = createDemoServices();
  services.training.woodpecker.history = async () => [{ cycleId: 'done', setId: 'old', title: 'Woodpecker set', cycle: 6, cycleDays: 1,
    startedAt: '2026-11-20T10:00:00Z', completedAt: '2026-11-20T11:00:00Z', final: true, totalPuzzles: 300, attempted: 250,
    correct: 200, timedAttempts: 249, puzzleTimeMs: 249_000, elapsedMs: 3600_000, cooldownOverridden: true }];
  renderUi(<TacticsScreen />, { services });
  fireEvent.click(await screen.findByRole('tab', { name: 'Repeat rounds' }));
  const history = await screen.findByRole('heading', { name: 'Round history' });
  expect(history).toBeTruthy();
  expect(await screen.findByText('Set complete')).toBeTruthy();
  expect(await screen.findByText('200 of 250 correct')).toBeTruthy();
  expect(screen.getByText('Some attempt or timing records are missing.')).toBeTruthy();
  expect(screen.getByText('From an early start')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /start round/i })).toBeNull();
  expect(screen.getByRole('button', { name: 'Create set' })).toBeTruthy();
});

it('validates and persists a future-round cooldown through the Settings control', async () => {
  const services = createDemoServices();
  const update = vi.spyOn(services.settings, 'update');
  renderUi(<SettingsScreen />, { services });
  const input = await screen.findByLabelText('Cooldown hours');
  const form = within(input.closest('form')!);
  expect((input as HTMLInputElement).value).toBe('48');
  fireEvent.change(input, { target: { value: '73' } });
  fireEvent.click(form.getByRole('button', { name: 'Save cooldown' }));
  expect(await form.findByText('Choose a whole number from 48 to 72 hours.')).toBeTruthy();
  expect(update).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '72' } });
  fireEvent.click(form.getByRole('button', { name: 'Save cooldown' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith({ woodpeckerCooldownHours: 72 }));
  expect(await form.findByText('Cooldown saved.')).toBeTruthy();
  expect(await services.settings.get()).toMatchObject({ woodpeckerCooldownHours: 72 });
});
