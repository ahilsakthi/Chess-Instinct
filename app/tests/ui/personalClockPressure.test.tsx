import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClockPressureScreen } from '../../src/screens/Middlegame/ClockPressureScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import type { ExerciseResult, MiddlegameExercise } from '../../src/ui/services';
import { recorder, renderUi } from './helpers';

const FEN = '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';

async function readyMove(board: ReturnType<typeof recorder>) {
  // BoardSurface attaches the move handler in an effect after the timer renders.
  await vi.waitFor(() => expect(board.last()?.movable?.events?.after).toBeTypeOf('function'));
  return board.last().movable!.events!.after!;
}

beforeEach(() => { resetUiStores(); useNav.setState({ params: { gameId: 'chosen-game' } }); });
afterEach(() => vi.useRealTimers());

it('uses the chosen game and ends after its only personal position without repeating or changing published progress', async () => {
  const services = createDemoServices(), board = recorder();
  const positions = vi.fn(async (_gameId: string) => [{ id: 'real-move', playerColor: 'WHITE' as const, fen: FEN, clockRemainingMs: 24500 }]);
  const check = vi.fn(async (): Promise<ExerciseResult> => ({ correct: true, expectedSan: 'e4', explanation: 'Found by the game analysis.' }));
  const published = vi.spyOn(services.training.middlegame, 'list');
  const publishedSubmit = vi.spyOn(services.training.middlegame, 'submit');
  Object.assign(services.training.middlegame.clockPressure!, { positions, check });
  renderUi(<ClockPressureScreen />, { services, adapter: board.factory });
  fireEvent.click(screen.getByRole('button', { name: 'Start clock practice' }));
  expect(await screen.findByText('From your game')).toBeTruthy();
  expect((await screen.findByRole('timer')).textContent).toContain('1 decision');
  const move = await readyMove(board);
  await act(async () => move('e2', 'e4', {} as never));
  expect(await screen.findByText('Pressure drill finished')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('1 of 1');
  expect(screen.getByText('1 recorded decision answered.')).toBeTruthy();
  expect(screen.getByText('Last reviewed move: e4.')).toBeTruthy();
  await act(async () => move('e2', 'e4', {} as never));
  expect(positions).toHaveBeenCalledWith('chosen-game');
  expect(check).toHaveBeenCalledExactlyOnceWith('chosen-game', 'real-move', 'e2e4');
  expect(published).not.toHaveBeenCalled();
  expect(publishedSubmit).not.toHaveBeenCalled();
});

it('shows verified published positions only for an empty personal source, with honest copy', async () => {
  const services = createDemoServices();
  const positions = vi.fn(async () => []);
  Object.assign(services.training.middlegame.clockPressure!, { positions, check: vi.fn() });
  services.training.middlegame.clockPressure!.published = vi.fn(async (): Promise<MiddlegameExercise[]> => [{ id: 'published', title: 'Published exercise', kind: 'ONLY_MOVE', onlyMove: true,
    fen: FEN, playerColor: 'WHITE', prompt: 'Find the only move.' }]);
  renderUi(<ClockPressureScreen />, { services });
  fireEvent.click(screen.getByRole('button', { name: 'Start clock practice' }));
  expect(await screen.findByText('Published practice')).toBeTruthy();
  expect(screen.getByText('No verified clock mistakes are ready for this game.')).toBeTruthy();
  expect(await screen.findByText('Published exercise')).toBeTruthy();
});

it('keeps a reviewed answer that returns after the deadline out of the personal score', async () => {
  vi.useFakeTimers();
  const services = createDemoServices(), board = recorder();
  let finish!: (result: ExerciseResult) => void;
  const check = vi.fn(() => new Promise<ExerciseResult>((resolve) => { finish = resolve; }));
  Object.assign(services.training.middlegame.clockPressure!, {
    positions: async () => [{ id: 'clock-move', playerColor: 'WHITE', fen: FEN, clockRemainingMs: 5000 }], check,
  });
  renderUi(<ClockPressureScreen />, { services, adapter: board.factory });
  fireEvent.click(screen.getByRole('button', { name: 'Start clock practice' }));
  await act(async () => {});
  expect(screen.getByRole('timer').textContent).toContain('3:00');
  const move = await readyMove(board);
  await act(async () => move('e2', 'e4', {} as never));
  act(() => vi.advanceTimersByTime(180_000));
  expect(screen.getByText('Pressure drill finished')).toBeTruthy();
  await act(async () => finish({ correct: true, expectedSan: 'e4', explanation: 'Late response.' }));
  expect(screen.getByRole('status').textContent).toContain('0 of 0');
  await act(async () => move('e2', 'e4', {} as never));
  expect(check).toHaveBeenCalledTimes(1);
});

it('keeps a live-game restriction visible and does not disguise it as missing positions', async () => {
  const services = createDemoServices();
  const published = vi.spyOn(services.training.middlegame.clockPressure!, 'published');
  services.training.middlegame.clockPressure!.positions = async () => { throw new Error('Locked for fair play'); };
  renderUi(<ClockPressureScreen />, { services });
  fireEvent.click(screen.getByRole('button', { name: 'Start clock practice' }));
  expect(await screen.findByText('Locked for fair play')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry sprint positions' })).toBeTruthy();
  expect(published).not.toHaveBeenCalled();
});

it('ends a published-only sprint at its distinct loaded count without writing exercise attempts', async () => {
  const services = createDemoServices(), board = recorder();
  const item: MiddlegameExercise = { id: 'published-one', title: 'Published one', kind: 'ONLY_MOVE', onlyMove: true, fen: FEN,
    playerColor: 'WHITE', prompt: 'Find the only move.' };
  const checkPublished = vi.fn(async () => ({ correct: true, expectedSan: 'e4', explanation: 'Verified answer.' }));
  const submit = vi.spyOn(services.training.middlegame, 'submit').mockResolvedValue({ correct: true, expectedSan: 'e4', explanation: 'Legacy submit.' });
  services.training.middlegame.list = vi.fn(async () => [item, item]);
  services.training.middlegame.clockPressure = { positions: async () => [], check: vi.fn(), published: async () => [item, item], checkPublished };
  renderUi(<ClockPressureScreen />, { services, adapter: board.factory });
  fireEvent.click(screen.getByRole('button', { name: 'Start clock practice' }));
  expect((await screen.findByRole('timer')).textContent).toContain('1 decision');
  expect(screen.getByText('1 verified published position is available.')).toBeTruthy();
  const move = await readyMove(board);
  await act(async () => move('e2', 'e4', {} as never));
  expect(await screen.findByText('Pressure drill finished')).toBeTruthy();
  expect(checkPublished).toHaveBeenCalledExactlyOnceWith('published-one', 'e2e4');
  expect(submit).not.toHaveBeenCalled();
});
