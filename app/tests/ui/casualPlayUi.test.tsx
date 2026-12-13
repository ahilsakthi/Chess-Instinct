import { fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { LiveGame } from '../../src/screens/Play/LiveGame';
import { PlayScreen } from '../../src/screens/Play/PlayScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { liveGame, renderUi } from './helpers';
import { resetUiStores } from '../../src/ui/stores';

beforeEach(() => resetUiStores());
test('only explicit casual bot games expose the allowance and actual engine hint', async () => {
  const s = createDemoServices();
  const game = liveGame({ mode: 'COACHING', fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2',
    moves: [{ ply: 1, side: 'WHITE', uci: 'e2e4', san: 'e4' }, { ply: 2, side: 'BLACK', uci: 'e7e5', san: 'e5' }], casual: { takeBacksRemaining: 3, freeHintAvailable: true } });
  s.gameService.hint = vi.fn(async () => ({ san: 'Nf3', from: 'g1', to: 'f3', free: true }));
  s.gameService.takeBack = vi.fn(async () => ({ ...game, casual: { takeBacksRemaining: 2, freeHintAvailable: true } }));
  renderUi(<LiveGame initial={game} onExit={() => undefined} />, { services: s });
  fireEvent.click(screen.getByRole('button', { name: 'Hint' }));
  expect(await screen.findByText(/Try Nf3.*first hint is free.*Extra hints are counted at no cost/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Take back.*3 left/ }));
  expect(await screen.findByRole('button', { name: /Take back.*2 left/ })).toBeTruthy();
  await waitFor(() => expect(s.gameService.takeBack).toHaveBeenCalledWith(game.id));
});

test('the six beginner choices remain available at level one with Pip selected by default', async () => {
  const s = createDemoServices();
  s.learning = { status: async () => ({ placementDone: true, currentLevel: 1, completedLessonIds: [], nextLessonId: 'lesson-1', stepProgress: {} }) } as unknown as NonNullable<typeof s.learning>;
  const create = vi.spyOn(s.gameService, 'createGame');
  renderUi(<PlayScreen />, { services: s });
  const sage = await screen.findByRole('radio', { name: /Sage.*1600/ });
  expect((sage as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(sage);
  expect(sage.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('radio',{name:/Pip.*400/}));
  expect(screen.getAllByRole('radio', { name: /Pip|Milo|Luna|Robin|Nova|Sage/ })).toHaveLength(6);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ mode: 'COACHING', casualBotId: 'pip', engineStrengthCap: 400 })));
});
