import { act,fireEvent,screen,waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { PracticeScreen } from '../../src/screens/Tactics/PracticeScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';
import { recorder,renderUi } from './helpers';
import type { PracticeRushSession } from '../../src/domain/practice';

beforeEach(() => resetUiStores());
test('F038 only measured theme ratings are displayed',async () => {
  const s = createDemoServices();
  s.practice = { themes: async () => [{ theme: 'fork',name: 'Forks',total: 100,done: 3,rating: 875,ratedAttempts: 5 },{ theme: 'pin',name: 'Pins',total: 100,done: 0,rating: null,ratedAttempts: 0 }],due: async () => [],mistakes: async () => [],customs: async () => [],checkmates: async () => [] } as unknown as NonNullable<typeof s.practice>;
  renderUi(<PracticeScreen />, { services: s });
  expect(await screen.findByText('Theme rating: 875')).toBeTruthy();
  expect(screen.getAllByText(/^Theme rating/)).toHaveLength(1);
});
test('F043 rush uses its actual score, offers no hints and exits at the real end state',async () => {
  const s = createDemoServices(), r = recorder();
  let state: PracticeRushSession = { id: 'rush',minutes: 3,endsAt: '2026-12-11T12:03:00Z',remainingMs: 180000,ended: false,attempted: 0,solved: 0,score: 0 };
  const submit = vi.fn(async () => { state = { ...state,attempted: 1,solved: 1,score: 1 }; return { correct: true,solutionSan: ['e4'] }; });
  const start = vi.fn(async (minutes: 3 | 5): Promise<PracticeRushSession> => ({ ...state,minutes }));
  s.practice = { themes: async () => [],due: async () => [],mistakes: async () => [],customs: async () => [],checkmates: async () => [],
    startRush: start,rush: async () => state,rushStats: async () => [{ minutes: 3,runs: 1,bestSolved: 4,lastSolved: 4 },{ minutes: 5,runs: 0,bestSolved: 0,lastSolved: null }],
    nextRush: async () => ({ id: 'p',fen: '4k3/p7/8/8/8/8/4P3/4K3 w - - 0 1',playerColor: 'WHITE',theme: 'fork',rating: 800,moveCount: 1 }),replyRush: async () => ({ done: true,replyUci: null }),submitRush: submit,
  } as unknown as NonNullable<typeof s.practice>;
  renderUi(<PracticeScreen />, { services: s,adapter: r.factory });
  expect(await screen.findByText('3-minute best: 4 solved')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{ name: '3-minute rush' }));
  await screen.findByText('Score: 0');
  await waitFor(() => expect(r.last()?.movable?.events?.after).toBeTypeOf('function'));
  expect(screen.queryByRole('button',{ name: /^Hint/ })).toBeNull();
  await act(async () => { r.last().movable!.events!.after!('e2','e4',{} as never); });
  await screen.findByText('Score: 1'); expect(submit).toHaveBeenCalledWith('rush','p',['e2e4']);
  state = { ...state,remainingMs: 0,ended: true };
  expect(await screen.findByText('Rush finished')).toBeTruthy();
  expect(screen.getByText('1 puzzle solved')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{ name: 'Done' }));
  expect(await screen.findByRole('button',{ name: '5-minute rush' })).toBeTruthy();
  expect(start).toHaveBeenCalledWith(3);
});
