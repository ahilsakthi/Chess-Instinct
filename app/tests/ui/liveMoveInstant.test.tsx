// The player's move must appear on the board the moment he releases the piece. Before this, the screen waited for one
// call that plays the move, waits for the engine's answer and saves, so the board sat on the old position while the
// status line already said "Opponent is thinking…" - exactly what he reported on the phone.
import { act, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { LiveGame } from '../../src/screens/Play/LiveGame';
import { playUci } from '../../src/domain/drawRules';
import { START_FEN } from '../../src/ui/chess';
import { resetUiStores } from '../../src/ui/stores';
import { liveGame, recorder, renderUi } from './helpers';

beforeEach(() => resetUiStores());

const AFTER_E4 = playUci(START_FEN, 'e2e4');
const AFTER_BOTH = playUci(AFTER_E4, 'e7e5');

function servicesWithGame() {
  const s = createServices();
  const g = liveGame();
  s.gameService.getActiveGame = vi.fn(async () => g);
  return { s, g };
}

import { createDemoServices } from '../../src/ui/demoServices';
function createServices() { return createDemoServices(); }

test('his move is on the board before the engine has answered', async () => {
  const { s, g } = servicesWithGame();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  s.gameService.commitMove = vi.fn(async () => {
    await gate; // the engine's reply has not arrived yet
    return { game: { ...g, fen: AFTER_BOTH, moves: [{ ply: 1, uci: 'e2e4', san: 'e4', side: 'WHITE' }, { ply: 2, uci: 'e7e5', san: 'e5', side: 'BLACK' }] } } as never;
  });
  const rec = recorder();
  renderUi(<LiveGame initial={g} onExit={() => undefined} />, { services: s, adapter: rec.factory });
  expect(rec.last().fen).toBe(START_FEN);

  await act(async () => { rec.last().movable!.events!.after!('e2', 'e4', {} as never); });

  // The board already shows the pawn on e4 while commitMove is still unresolved.
  expect(rec.last().fen).toBe(AFTER_E4);
  expect(s.gameService.commitMove).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('turn-status').textContent).toMatch(/Opponent to move/i);

  await act(async () => { release(); });
  await waitFor(() => expect(rec.last().fen).toBe(AFTER_BOTH));
});

test('a rejected move snaps the board back to the confirmed position', async () => {
  const { s, g } = servicesWithGame();
  let fail!: (e: Error) => void;
  const gate = new Promise<never>((_r, reject) => { fail = reject; });
  s.gameService.commitMove = vi.fn(async () => { await gate; throw new Error('unreachable'); });
  const rec = recorder();
  renderUi(<LiveGame initial={g} onExit={() => undefined} />, { services: s, adapter: rec.factory });
  await act(async () => { rec.last().movable!.events!.after!('e2', 'e4', {} as never); });
  expect(rec.last().fen).toBe(AFTER_E4);
  await act(async () => { fail(new Error('Move rejected')); });
  await waitFor(() => expect(rec.last().fen).toBe(START_FEN));
  expect(screen.getByRole('alert').textContent).toMatch(/rejected/i);
});
