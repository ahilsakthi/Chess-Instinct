import { fireEvent, screen, within } from '@testing-library/react';
import { AnalysisScreen } from '../../src/screens/Review/AnalysisScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { renderUi } from './helpers';

test('the game story explains how the recorded game ended', async () => {
  resetUiStores();
  const services = createDemoServices();
  useNav.setState({ params: { gameId: 'sample-1' } });
  renderUi(<AnalysisScreen />, { services });

  const story = await screen.findByText('Game story', { selector: 'summary' });
  fireEvent.click(story);
  expect(within(story.closest('details')!).getByText(/White won by checkmate\. The last recorded move was Qxf7#/)).toBeTruthy();
});

test('clock details show all recorded decision times for both sides without filling missing values', async () => {
  resetUiStores();
  const services = createDemoServices();
  const review = await services.gameService.getReview('sample-1');
  const times = [22_000, 7_200, 19_000, undefined, 16_000, undefined, 4_000];
  const clocks = [878_000, undefined, 859_000, 870_000, 843_000, undefined, 839_000];
  services.gameService.getReview = async () => ({
    ...review,
    game: { ...review.game, playerColor: 'WHITE' },
    moves: review.moves.map((move, index) => ({
      ...move, timeSpentMs: times[index], clockRemainingMs: clocks[index],
    })),
  });
  useNav.setState({ params: { gameId: review.game.id } });
  renderUi(<AnalysisScreen />, { services });

  const clockDetails = (await screen.findByText('Clock details', { selector: 'summary' })).closest('details')!;
  fireEvent.click(within(clockDetails).getByText('Clock details'));
  const rows = within(clockDetails).getAllByRole('listitem').map((row) => row.textContent);
  expect(rows).toContain('1. e4 · White took 0:22 · 14:38 left');
  expect(rows).toContain('1… e5 · Black took 0:07.2');
  expect(rows).toContain('2… Nc6 · Black had 14:30 left');
  expect(rows).toContain('4. Qxf7# · White took 0:04.0 · 13:59 left');
  expect(rows.some((row) => row?.includes('Nf6'))).toBe(false);
});
