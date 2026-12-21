import { fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { ReviewScreen } from '../../src/screens/Review/ReviewScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import type { GameSummary } from '../../src/ui/services';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { renderUi } from './helpers';

test('browses beyond 50 games and keeps history search and result filters when returning from review', async () => {
  resetUiStores();
  const services = createDemoServices();
  const review = await services.gameService.getReview('sample-1');
  const games = Array.from({ length: 60 }, (_, index): GameSummary => ({
    ...review.game,
    id: `history-game-${index}`,
    playerColor: 'WHITE',
    opponentName: index === 54 ? 'Old rival' : `Player ${index}`,
    result: index === 54 ? '1/2-1/2' : '1-0',
  }));
  services.gameService.listGames = vi.fn(async (limit = 50) => games.slice(0, limit));
  services.gameService.getReview = vi.fn(async (id) => ({ ...review, game: games.find((game) => game.id === id)! }));
  renderUi(<ReviewScreen />, { services });

  const search = await screen.findByRole('searchbox', { name: 'Search loaded games' });
  fireEvent.change(search, { target: { value: 'OLD RIVAL' } });
  expect(screen.getByText('No matches in loaded games.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Load older games' }));
  await screen.findByRole('button', { name: /Old rival/ });
  expect(services.gameService.listGames).toHaveBeenCalledWith(51);
  expect(services.gameService.listGames).toHaveBeenCalledWith(101);
  expect(screen.queryByRole('button', { name: 'Load older games' })).toBeNull();

  const result = screen.getByRole('combobox', { name: 'Result' });
  fireEvent.change(result, { target: { value: 'win' } });
  expect(screen.queryByRole('button', { name: /Old rival/ })).toBeNull();
  fireEvent.change(result, { target: { value: 'draw' } });
  fireEvent.click(screen.getByRole('button', { name: /Old rival/ }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Review' })).toBeTruthy();
  expect(services.gameService.getReview).toHaveBeenCalledWith('history-game-54');

  fireEvent.click(screen.getByRole('button', { name: 'All games' }));
  expect(await screen.findByRole('button', { name: /Old rival/ })).toBeTruthy();
  expect((screen.getByRole('searchbox', { name: 'Search loaded games' }) as HTMLInputElement).value).toBe('OLD RIVAL');
  expect((screen.getByRole('combobox', { name: 'Result' }) as HTMLSelectElement).value).toBe('draw');
});

test('opening a specific game does not fetch the hidden history page', async () => {
  resetUiStores();
  const services = createDemoServices();
  useNav.setState({params: {gameId: 'sample-1'}});
  const list = vi.spyOn(services.gameService, 'listGames');
  const review = vi.spyOn(services.gameService, 'getReview');
  renderUi(<ReviewScreen />, { services });
  await waitFor(() => expect(review).toHaveBeenCalled());
  expect(list).not.toHaveBeenCalled();
});
