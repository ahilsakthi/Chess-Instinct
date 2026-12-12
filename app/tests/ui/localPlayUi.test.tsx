import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { PlayScreen } from '../../src/screens/Play/PlayScreen';
import { LiveGame } from '../../src/screens/Play/LiveGame';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';
import { liveGame, recorder, renderUi } from './helpers';
import { playUci } from '../../src/domain/drawRules';

beforeEach(() => resetUiStores());
test('Play offers two people on this phone without a computer hint path', async () => {
  const s = createDemoServices();
  s.gameService.createGame = vi.fn(s.gameService.createGame);
  s.gameService.commitLocalMove = vi.fn();
  renderUi(<PlayScreen />, { services: s });
  fireEvent.click(await screen.findByText('More ways to play'));
  fireEvent.click(screen.getByRole('button', { name: 'Two players on this phone' }));
  await waitFor(() => expect(s.gameService.createGame).toHaveBeenCalledWith(expect.objectContaining({ localPlayerGame: true, mode: 'COACHING' })));
});

test('two-player board accepts the Black turn through the local API and shows no advice', async () => {
  const s = createDemoServices(), initial = liveGame({ localPlayerGame: true, mode: 'COACHING', fen: playUci(liveGame().fen,'e2e4') });
  s.gameService.commitLocalMove = vi.fn(async () => ({ game: { ...initial,fen: playUci(initial.fen,'e7e5') } }));
  s.gameService.commitMove = vi.fn();
  s.gameService.finishLocalGame = vi.fn(async () => ({ ...initial,status: 'COMPLETED' as const,result: '1/2-1/2' as const }));
  const r = recorder(); renderUi(<LiveGame initial={initial} onExit={() => undefined} />, { services: s,adapter: r.factory });
  await act(async () => { r.last().movable!.events!.after!('e7','e5',{} as never); });
  expect(s.gameService.commitLocalMove).toHaveBeenCalledWith(expect.objectContaining({ uci: 'e7e5' }));
  expect(s.gameService.commitMove).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /Hint|Take back/ })).toBeNull();
  expect(screen.getByLabelText('White clock')).toBeTruthy();
  expect(screen.getByLabelText('Black clock')).toBeTruthy();
});

test('an active-game storage error is visible and can be retried', async () => {
  const s = createDemoServices(); let fail = true;
  s.gameService.getActiveGame = vi.fn(async () => { if (fail) throw new Error('Your saved game could not be read.'); return null; });
  renderUi(<PlayScreen />, { services: s });
  expect((await screen.findByRole('alert')).textContent).toContain('Your saved game could not be read.');
  fail = false; fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('heading', { name: 'Chess Boy' })).toBeTruthy();
});

test('only the server-approved empty game can end without a result', async () => {
  const s = createDemoServices(), initial = liveGame({ canAbortBeforeFirstMove: true });
  s.gameService.abortBeforeFirstMove = vi.fn(async () => ({ ...initial,status: 'COMPLETED',result: '*',terminationReason: 'ABORT_BEFORE_FIRST_MOVE' } as typeof initial));
  const r = renderUi(<LiveGame initial={initial} onExit={() => undefined} />, { services: s });
  fireEvent.click(await screen.findByRole('button', { name: 'End without a result' }));
  expect(screen.getByText('End this game? No win or loss.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'End game' }));
  expect(await screen.findByText('Game aborted. No win or loss.')).toBeTruthy();
  expect(s.gameService.abortBeforeFirstMove).toHaveBeenCalledWith(initial.id);
  r.unmount();
  renderUi(<LiveGame initial={liveGame()} onExit={() => undefined} />, { services: s });
  expect(screen.queryByRole('button', { name: 'End without a result' })).toBeNull();
});
