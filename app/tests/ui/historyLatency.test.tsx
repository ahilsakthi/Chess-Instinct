// @vitest-environment happy-dom
import { screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ReviewScreen } from '../../src/screens/Review/ReviewScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import type { GameSummary } from '../../src/ui/services';
import { resetUiStores } from '../../src/ui/stores';
import { renderUi } from './helpers';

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
