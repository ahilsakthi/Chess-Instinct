// @vitest-environment happy-dom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { TodayScreen } from '../../src/screens/Today/TodayScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { renderUi } from './helpers';

beforeEach(() => resetUiStores());

it('renders and opens the verified startup recommendation on the first render without another read', () => {
  const services = createDemoServices();
  const next = vi.fn(async () => new Promise(() => {}));
  Object.assign(services, {
    learning: { startupNext: () => ({ kind: 'LESSON', lessonId: 'pawn', title: 'Pawn steps' }), next },
    practice: { todaySummary: () => new Promise(() => {}) },
  });
  renderUi(<TodayScreen />, { services });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  expect(useNav.getState()).toMatchObject({ route: 'learn', params: { lessonId: 'pawn' } });
  expect(next).not.toHaveBeenCalled();
});

it('does not compete for SQLite with the first lesson read', async () => {
  const services = createDemoServices();
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  const todaySummary = vi.fn(async () => ({ streak: { count: 3 }, due: 2 }));
  Object.assign(services, {
    learning: { next: async () => { await gate; return { kind: 'LESSON', lessonId: 'pawn', title: 'Pawn steps' }; } },
    practice: { todaySummary },
  });
  renderUi(<TodayScreen />, { services });
  expect(todaySummary).not.toHaveBeenCalled();
  ready();
  await screen.findByRole('button', { name: 'Continue' });
  await screen.findByRole('button', { name: 'Review 2 puzzles' });
  expect(todaySummary).toHaveBeenCalledTimes(1);
});

function setup(due: () => Promise<unknown[]>) {
  const services = createDemoServices();
  const next = vi.fn(async () => ({kind: 'LESSON', lessonId:'pawn', title:'Pawn steps'}));
  Object.assign(services, { learning: { next }, practice: { streak: async () => ({count: 3}), due } });
  renderUi(<TodayScreen />, { services });
  return next;
}

it('allows a lesson before a slow review queue completes', async () => {
  let finish!: (rows: unknown[]) => void;
  const pending = new Promise<unknown[]>(resolve => { finish = resolve; });
  setup(() => pending);
  fireEvent.click(await screen.findByRole('button', {name:'Continue'}));
  expect(useNav.getState()).toMatchObject({route:'learn', params:{lessonId:'pawn'}});
  finish([{}]);
  await screen.findByRole('button', {name:'Review 1 puzzle'});
});

it.each([0, 2])('keeps both shortcut targets ahead of late streak and review content (%i due)', async (count) => {
  let finish!: (rows: unknown[]) => void;
  const pending = new Promise<unknown[]>(resolve => { finish = resolve; });
  setup(() => pending);
  const daily = await screen.findByRole('button', { name: 'Daily puzzle' });
  const history = screen.getByRole('button', { name: 'Game history' });
  const links = history.parentElement!;
  const preceding = links.previousElementSibling;
  expect(history.previousElementSibling).toBe(daily);

  finish(Array(count).fill({}));
  await screen.findByText('3 days in a row');
  expect(links.previousElementSibling).toBe(preceding);
  expect(screen.getByRole('button', { name: 'Daily puzzle' })).toBe(daily);
  expect(screen.getByRole('button', { name: 'Game history' })).toBe(history);
  expect(history.previousElementSibling).toBe(daily);
  if (count) expect(history.nextElementSibling).toBe(screen.getByRole('button', { name: 'Review 2 puzzles' }));
  fireEvent.click(history);
  expect(useNav.getState()).toMatchObject({ route: 'review', params: { from: 'today' } });
});

it('keeps the primary action available while retrying a failed secondary read', async () => {
  const due = vi.fn(async () => [{}]).mockRejectedValueOnce(new Error('Reviews unavailable'));
  const next = setup(due);
  await screen.findByText('Reviews unavailable');
  expect(screen.getByRole('button', {name:'Continue'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name:'Try again'}));
  await waitFor(() => expect(screen.queryByText('Reviews unavailable')).toBeNull());
  expect(next).toHaveBeenCalledTimes(1);
  expect(due).toHaveBeenCalledTimes(2);
});
