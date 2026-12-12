import { beforeEach, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { ReviewScreen } from '../../src/screens/Review/ReviewScreen';
import { OpeningsScreen } from '../../src/screens/Openings/OpeningsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import type { OpeningDebrief } from '../../src/ui/services';
import { renderUi } from './helpers';

beforeEach(() => resetUiStores());
async function renderReport(view: 'Review' | 'Openings', report: OpeningDebrief) {
  const services = createDemoServices();
  if (view === 'Review') {
    const review = await services.gameService.getReview('sample-1');
    services.gameService.getReview = async () => ({ ...review, openingDebrief: report });
    useNav.getState().go('review', { gameId: 'sample-1' }); renderUi(<ReviewScreen />, { services });
  } else {
    services.training.openings.debriefs = async () => [report];
    useNav.getState().go('openings', { tab: 'debrief' }); renderUi(<OpeningsScreen />, { services });
  }
  const heading = await screen.findByRole('heading', { name: view === 'Review' ? 'Opening debrief' : 'Opening debriefs' });
  return heading.closest('.card')!;
}

it.each(['Review', 'Openings'] as const)('%s shows an ended prefix without blaming the opponent', async (view) => {
  const card = await renderReport(view, { gameId: 'g', exitPly: 3, deviatedBy: 'NONE', playedSan: 'Nf3' });
  expect(card.textContent).toMatch(/No player or opponent departure was recorded/i);
  expect(card.textContent).not.toMatch(/opponent played|opponent.*Nf3|Stayed in book/i);
});
it.each(['Review', 'Openings'] as const)('%s shows absent preparation without unsupported book claims', async (view) => {
  const card = await renderReport(view, { gameId: 'g', exitPly: 1, deviatedBy: 'NONE', playedSan: 'd4' });
  expect(card.textContent).toMatch(/No player or opponent departure was recorded/i);
  expect(card.textContent).not.toMatch(/opponent played|Stayed in book/i);
});
it.each(['Review', 'Openings'] as const)('%s labels the prepared move and authored idea as current preparation', async (view) => {
  const card = await renderReport(view, { gameId: 'g', exitPly: 3, deviatedBy: 'PLAYER', playedSan: 'Nc3', bookSan: 'Bc4', idea: 'Develop the bishop.' });
  expect(card.textContent).toMatch(/Current preparation.*Bc4/i);
  expect(card.textContent).toMatch(/Current preparation idea.*Develop the bishop/i);
});
it.each(['Review', 'Openings'] as const)('%s keeps the selected Line-Test move distinct from current preparation', async (view) => {
  const card = await renderReport(view, { gameId: 'g', exitPly: 3, deviatedBy: 'PLAYER', playedSan: 'Nc3', bookSan: 'Nf3', idea: 'Use the selected path.', lineTest: { lineId: 'line', completedLine: false } });
  expect(card.textContent).toMatch(/selected line.*Nf3|selected line:.*Nf3/i);
  expect(card.textContent).not.toMatch(/Current preparation/i);
});
