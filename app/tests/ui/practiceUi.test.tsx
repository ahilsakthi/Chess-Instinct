import { fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { TacticsScreen } from '../../src/screens/Tactics/TacticsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';
import { recorder, renderUi } from './helpers';
import { act } from '@testing-library/react';

beforeEach(() => resetUiStores());
const FEN = '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';
test.each([true,false])('themed practice scores once including retry, first answer correct: %s', async (correct) => {
  const s = createDemoServices();
  let level = 0;
  s.practice = {
    themes: async () => [{ theme: 'fork', name: 'Forks', total: 100, done: 10,rating: null,ratedAttempts: 0 }],
    next: async () => ({ id: 'p', fen: FEN, playerColor: 'WHITE', rating: 600, theme: 'fork', moveCount: 1 }),
    hint: async () => { level++; return { level: level as 1 | 2 | 3, text: ['Use the pawn.', 'Aim for e4.', 'Play e4.'][level - 1]!, costPct: [30, 50, 100][level - 1]! }; },
    submit: vi.fn(async () => ({ correct, points: 0, ratingBefore: 600, ratingAfter: 600, dueAt: null, graduated: false, solutionSan: ['e4'] })),
    reply: async () => ({ done: true, replyUci: null }), due: async () => [], startTimed: async () => { throw new Error('Unused'); }, timed: async () => { throw new Error('Unused'); },
    mistakes: async () => [], openings: () => [], openingReply: async () => { throw new Error('Unused'); }, endgameDrills: () => [], endgameResult: async () => { throw new Error('Unused'); },
    startSurvival: async () => { throw new Error('Unused'); }, survival: async () => { throw new Error('Unused'); }, checkmates: async () => [], customs: async () => [], completedPuzzleIds: async () => [],
    daily: async () => { throw new Error('Unused'); }, streak: async () => ({ count: 1, lastPlayedDate: null, missed: false, message: 'Keep going.' }), weaknesses: async () => [], rating: async () => 600,
  };
  const r = recorder();
  renderUi(<TacticsScreen />, { services: s, adapter: r.factory });
  fireEvent.click(await screen.findByRole('button', { name: /Forks.*10 of 100/ }));
  for (let i = 0; i < 3; i++) {
    fireEvent.click(await screen.findByRole('button', { name: /^Hint/ }));
    await screen.findByText(['Use the pawn.', 'Aim for e4.', 'Play e4.'][i]!);
  }
  expect(await screen.findByText('Play e4.')).toBeTruthy();
  expect((screen.getByRole('button', { name: /All hints shown/ }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { r.last().movable!.events!.after!('e2', correct ? 'e4' : 'e3', {} as never); });
  expect(await screen.findByText(/0 points.*rating 600/)).toBeTruthy();
  await waitFor(() => expect(s.practice!.submit).toHaveBeenCalledWith('p', [correct ? 'e2e4' : 'e2e3']));
  if (!correct) {
    fireEvent.click(await screen.findByRole('button',{name:'Try again'}));
    await screen.findByText('Unrated retry');
    await act(async () => { r.last().movable!.events!.after!('e2', 'e4', {} as never); });
    expect(await screen.findByText(/Correct/)).toBeTruthy();
    expect(s.practice!.submit).toHaveBeenCalledTimes(1);
  }
});
