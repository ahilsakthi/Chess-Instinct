import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OnlyMoveSprint } from '../../src/screens/Play/OnlyMoveSprint';
import { createDemoServices } from '../../src/ui/demoServices';
import { recorder, renderUi } from './helpers';

afterEach(() => vi.useRealTimers());

it('compares the first answer per shared board in each half of the fatigue sprint', async () => {
  vi.useFakeTimers();
  const services = createDemoServices(), board = recorder();
  services.training.middlegame.list = async () => ['a','b'].map((id,i) => ({
    id, kind: 'ONLY_MOVE', onlyMove: true, title: id, prompt: 'Find the move.',
    playerColor: 'WHITE', fen: i ? '4k3/8/8/8/8/8/4P3/K7 w - - 0 1' : '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1',
  }));
  services.training.middlegame.submit = async (_,answer) => ({
    correct: answer.uciLine?.[0] === 'e2e4', expectedSan: 'e4', explanation: 'Take space.',
  });
  renderUi(<OnlyMoveSprint onDone={() => {}} />, { services, adapter: board.factory });
  await act(async () => {});
  for (const [i, to] of ['e3','e4','e4','e3','e4'].entries()) {
    if (i === 4) act(() => vi.advanceTimersByTime(600000));
    await act(async () => board.last().movable!.events!.after!('e2', to as 'e3'|'e4', {} as never));
    fireEvent.click(screen.getByRole('button', { name: 'Next position' }));
  }
  act(() => vi.advanceTimersByTime(600000));
  expect(screen.getByRole('status').textContent).toContain('3 of 5');
  expect(screen.getByText('Same boards · First half 0/1 · Second half 1/1')).toBeTruthy();
  expect(screen.getByText(/Only your first try per board counts in each half/i)).toBeTruthy();
});
