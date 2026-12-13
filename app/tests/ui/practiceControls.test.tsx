import { fireEvent,screen,waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { PracticeScreen } from '../../src/screens/Tactics/PracticeScreen';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { recorder, renderUi } from './helpers';
import { resetUiStores, useNav } from '../../src/ui/stores';

beforeEach(() => resetUiStores());
function practiceFixture() {
  const s = createDemoServices(), next = vi.fn(async () => null);
  s.practice = { themes: async () => [{ theme: 'fork',name: 'Forks',total: 100,done: 0 }],due: async () => [],mistakes: async () => [],customs: async () => [],checkmates: async () => [],next } as unknown as NonNullable<typeof s.practice>;
  return { s,next };
}
test('completed Daily shows the saved result without opening a live puzzle', async () => {
  const { s } = practiceFixture(), board = recorder();
  useNav.setState({ params: { tab: 'daily' } });
  s.practice!.daily = async () => ({
    id: 'daily', theme: 'mateIn1', fen: '7k/5Q2/6K1/8/8/8/8/8 w - - 0 1', playerColor: 'WHITE', moveCount: 1, rating: 800,
    dailyResult: { correct: true, points: 70, ratingBefore: 800, ratingAfter: 805, dueAt: null, graduated: false, solutionSan: ['Qf8#'] },
  });
  renderUi(<PracticeScreen />, { services: s, adapter: board.factory });
  expect(await screen.findByText(/Solved today.*70 points/)).toBeTruthy();
  expect(board.configs).toHaveLength(0);
  expect(screen.queryByRole('button', { name: /hint/i })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'All puzzles' }));
  expect(await screen.findByText('Choose puzzle filters')).toBeTruthy();
});

test.each([[60001, '1:01'], [60000, '1:00'], [59500, '1:00'], [59000, '0:59'], [1, '0:01']] as const)(
  'timed practice rounds %i ms to %s', async (remainingMs, display) => {
    const { s } = practiceFixture();
    const timer = { id: 'clock', minutes: 5 as const, endsAt: new Date().toISOString(), remainingMs, ended: false, attempted: 0, solved: 0, score: 0, ratingChange: 0 };
    s.practice!.startTimed = s.practice!.timed = async () => timer;
    renderUi(<PracticeScreen />, { services: s });
    fireEvent.click(await screen.findByRole('button', { name: '5 minutes' }));
    expect((await screen.findByRole('timer')).textContent).toContain(display + ' left');
  },
);

test('puzzle filters stay hidden until the cards above them are ready, including after a retry', async () => {
  const { s } = practiceFixture();
  let resume!: () => void;
  const delay = new Promise<void>(resolve => { resume = resolve; });
  const themes = s.practice!.themes;
  s.practice!.themes = vi.fn(themes).mockRejectedValueOnce(new Error('Could not load themes'))
    .mockImplementationOnce(async () => { await delay; return themes(); });
  renderUi(<PracticeScreen />, { services: s });
  expect(screen.queryByText('Choose puzzle filters')).toBeNull();
  expect(await screen.findByText('Could not load themes')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(screen.queryByText('Choose puzzle filters')).toBeNull();
  resume();
  fireEvent.click(await screen.findByText('Choose puzzle filters'));
  expect(screen.getByRole('option', { name: 'Forks' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Practise with these filters' })).toBeTruthy();
});
test('F040 filters pass inclusive rating and player-move bounds to actual selection',async () => {
  const { s,next } = practiceFixture(); renderUi(<PracticeScreen />, { services: s });
  fireEvent.click(await screen.findByText('Choose puzzle filters'));
  fireEvent.change(screen.getByLabelText('Puzzle theme'),{ target: { value: 'fork' } });
  for (const [label,value] of [['Rating from','800'],['Rating to','1400'],['Your moves from','1'],['Your moves to','3']]) fireEvent.change(screen.getByLabelText(label!),{ target: { value } });
  fireEvent.click(screen.getByRole('button',{ name: 'Practise with these filters' }));
  await waitFor(() => expect(next).toHaveBeenCalledWith({ theme: 'fork',minRating: 800,maxRating: 1400,minMoves: 1,maxMoves: 3 }));
  expect(await screen.findByText('Nothing matches these filters')).toBeTruthy();
  expect(screen.getByRole('button',{ name: 'Change filters' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{ name: 'Change filters' }));
  fireEvent.click(screen.getByText('Choose puzzle filters'));
  expect((screen.getByLabelText('Rating from') as HTMLInputElement).value).toBe('800');
});
test('F040 reversed bounds do not serve or score a puzzle',async () => {
  const { s,next } = practiceFixture(); renderUi(<PracticeScreen />, { services: s });
  fireEvent.click(await screen.findByText('Choose puzzle filters'));
  fireEvent.change(screen.getByLabelText('Rating from'),{ target: { value: '1400' } });
  fireEvent.change(screen.getByLabelText('Rating to'),{ target: { value: '800' } });
  fireEvent.click(screen.getByRole('button',{ name: 'Practise with these filters' }));
  expect(await screen.findByText('The rating from must be no higher than the rating to.')).toBeTruthy();
  expect(next).not.toHaveBeenCalled();
});
test('F052 daily minutes save through Settings and reject an invalid budget',async () => {
  const s = createDemoServices(), prefs = await s.settings.get();
  s.settings.update = vi.fn(async (patch) => ({ ...prefs,...patch }));
  renderUi(<SettingsScreen />, { services: s });
  const input = await screen.findByLabelText<HTMLInputElement>('Daily plan minutes');
  fireEvent.change(input,{ target: { value: '14' } });
  expect(input.value).toBe('14');
  fireEvent.click(screen.getByRole('button',{ name: 'Save plan time' }));
  expect(await screen.findByText('Choose a whole number from 15 to 120 minutes.')).toBeTruthy();
  expect(s.settings.update).not.toHaveBeenCalled();
  fireEvent.change(input,{ target: { value: '30' } }); fireEvent.click(screen.getByRole('button',{ name: 'Save plan time' }));
  await waitFor(() => expect(s.settings.update).toHaveBeenCalledWith({ dailyMinutes: 30 }));
  expect(await screen.findByText('Plan time saved.')).toBeTruthy();
});
