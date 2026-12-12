import { act } from '@testing-library/react';
import { LiveGame } from '../../src/screens/Play/LiveGame';
import { playUci } from '../../src/domain/drawRules';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';
import { liveGame, recorder, renderUi } from './helpers';

test('a new live board resets the setup scroll once, then preserves scrolling through moves and sync banners', async () => {
  resetUiStores();
  const initial = liveGame();
  const services = createDemoServices();
  const adapter = recorder();
  const fen = playUci(playUci(initial.fen, 'e2e4'), 'e7e5');
  services.gameService.commitMove = async () => ({ game: { ...initial, fen, moves: [
    { ply: 1, side: 'WHITE', san: 'e4', uci: 'e2e4' },
    { ply: 2, side: 'BLACK', san: 'e5', uci: 'e7e5' },
  ] } });
  const page = (id: string, banner = false) => <div className="account-shell">
    <main className="app-main"><LiveGame key={id} initial={{ ...initial, id }} onExit={() => undefined} /></main>
    {banner && <div className="account-save-error">Try saving again</div>}
  </div>;
  const view = renderUi(<div className="account-shell"><main className="app-main">Play setup</main></div>,
    { services, adapter: adapter.factory });
  const main = view.getByRole('main');
  main.scrollTop = 64;
  await act(async () => view.rerender(page('first')));
  expect(view.getByRole('main')).toBe(main);
  expect(main.querySelector('.clocks')).toBeTruthy();
  expect(main.scrollTop).toBe(0);
  main.scrollTop = 45;
  await act(async () => adapter.last().movable!.events!.after!('e2', 'e4', {} as never));
  expect(adapter.last().fen).toBe(fen);
  expect(main.scrollTop).toBe(45);
  await act(async () => view.rerender(page('first', true)));
  expect(main.scrollTop).toBe(45);
  await act(async () => view.rerender(page('second')));
  expect(main.scrollTop).toBe(0);
});
