import { fireEvent, screen, waitFor } from '@testing-library/react';
import { AnalysisScreen } from '../../src/screens/Review/AnalysisScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { recorder, renderUi } from './helpers';

test('graph jumps to the actual evaluated board, skipping moves without scores', async () => {
  resetUiStores();
  const services = createDemoServices(), board = recorder();
  const review = await services.gameService.getReview('sample-1');
  review.moves = review.moves.map((m,i) => ({...m, evalBeforeCp:i === 3 ? 50 : undefined,
    evalAfterCp:i === 0 ? 100 : undefined, engineLines:[]}));
  services.gameService.getReview = async () => review;
  useNav.setState({ params: { gameId: review.game.id } });
  renderUi(<AnalysisScreen />, { services, adapter: board.factory });
  fireEvent.click(await screen.findByText('Position balance', {selector:'summary'}));
  const first = screen.getByRole('button', {name:/After 1\. e4/});
  fireEvent.click(first);
  await waitFor(() => expect(board.last().fen).toBe(review.moves[0]!.fenAfter));
  expect(screen.getByRole('meter').getAttribute('aria-valuetext')).toBe('White +1.00');
  const second = screen.getByRole('button', {name:/Before 2…/});
  first.focus();
  fireEvent.keyDown(first, { key:'ArrowRight' });
  expect(document.activeElement).toBe(second);
  fireEvent.keyDown(second, { key:'Enter' });
  await waitFor(() => expect(board.last().fen).toBe(review.moves[3]!.fenBefore));
  expect(screen.getByRole('meter').getAttribute('aria-valuetext')).toBe('Black +0.50');
  fireEvent.keyDown(first, { key:' ' });
  await waitFor(() => expect(board.last().fen).toBe(review.moves[0]!.fenAfter));
});
