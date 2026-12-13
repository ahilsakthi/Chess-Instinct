// @vitest-environment happy-dom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { TodayScreen } from '../../src/screens/Today/TodayScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { renderUi } from './helpers';

beforeEach(() => resetUiStores());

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
