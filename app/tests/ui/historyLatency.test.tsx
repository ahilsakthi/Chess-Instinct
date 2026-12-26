// @vitest-environment happy-dom
import { fireEvent, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ReviewScreen } from '../../src/screens/Review/ReviewScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import type { GameSummary } from '../../src/ui/services';
import { resetUiStores } from '../../src/ui/stores';
import { recorder, renderUi } from './helpers';

it('keeps the import control anchored and open when late history rows and filters arrive', async () => {
  resetUiStores();
  const services = createDemoServices();
  const { game } = await services.gameService.getReview('sample-1');
  let finish!: (games: GameSummary[]) => void;
  const pending = new Promise<GameSummary[]>(resolve => { finish = resolve; });
  services.gameService.listGames = () => pending;
  renderUi(<ReviewScreen />, { services });
  const control = screen.getByText('Import a game', { selector: 'summary' });
  const panel = control.closest('details')!;
  const panelIndex = () => Array.from(panel.parentElement!.children).indexOf(panel);
  const initialIndex = panelIndex();
  panel.open = true;
  finish([game]);
  const filter = await screen.findByRole('combobox', { name: 'Result' });
  expect(screen.getByText('Import a game', { selector: 'summary' })).toBe(control);
  expect(panel.open).toBe(true);
  expect(panel.compareDocumentPosition(filter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(panelIndex()).toBe(initialIndex);
});

it('returns to the loaded games immediately while background database work delays the refresh', async () => {
  resetUiStores();
  const services = createDemoServices();
  const review = await services.gameService.getReview('sample-1');
  const game = { ...review.game, opponentName: 'Past opponent' };
  let finish!: (games: GameSummary[]) => void;
  const pending = new Promise<GameSummary[]>(resolve => { finish = resolve; });
  let requests = 0;
  services.gameService.listGames = async () => ++requests === 1 ? [game] : pending;
  renderUi(<ReviewScreen />, { services, adapter: recorder().factory });
  fireEvent.click(await screen.findByRole('button', { name: /Past opponent/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'All games' }));
  expect(requests).toBe(2);
  expect(screen.getByRole('button', { name: /Past opponent/ })).toBeTruthy();
  expect(screen.queryByText('One moment…')).toBeNull();
  finish([{ ...game, opponentName: 'Updated opponent' }]);
  expect(await screen.findByRole('button', { name: /Updated opponent/ })).toBeTruthy();
});
