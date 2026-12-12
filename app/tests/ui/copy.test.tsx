// The words a player reads, asserted as words.
//
// The device crawl (tools/qa/qa.mjs) is deliberately blind to copy: it gates on the board, on move-dest squares and on
// the turn indicator changing, because v15's language pass rewrote the status line and ten checks fell over for it. The
// other half of that split lives here: this file is allowed to break when the wording changes, and it should. If a
// sentence in this file moves, either the copy changed on purpose - update it here - or it changed by accident, which is
// exactly what you want a red test for.
import { screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import { LiveGame, resultText } from '../../src/screens/Play/LiveGame';
import { PlayScreen } from '../../src/screens/Play/PlayScreen';
import { MIN_OFFSET, OFFSET_DELTA, START_OFFSET } from '../../src/domain/adaptiveOpponent';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';
import { liveGame, renderUi } from './helpers';

beforeEach(() => resetUiStores());

test('the strip under the board greets White on the first move in plain words', async () => {
  const s = createDemoServices();
  renderUi(<LiveGame initial={liveGame({ moves: [] })} onExit={() => undefined} />, { services: s });
  const strip = await screen.findByTestId('turn-status');
  // The strip also carries the watch line and the Hint button; the state line is the sentence this test owns.
  await waitFor(() => expect(strip.querySelector('.guidance-state')?.textContent).toBe('Your turn.'));
});

test('a resigned game reads "You lost · 0-1", "Resigned", and offers the review', async () => {
  const s = createDemoServices();
  renderUi(<LiveGame initial={liveGame({ status: 'COMPLETED', result: '0-1', terminationReason: 'RESIGNATION' })} onExit={() => undefined} />, { services: s });
  expect((await screen.findByRole('status', { name: 'Game result' })).textContent).toContain('You lost · 0-1');
  expect(screen.getByText('Resigned')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Review this game' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
});

test("a flag fall reads from the player's side, never as a raw code", () => {
  expect(resultText('TIME_FORFEIT', '0-1', 'WHITE')).toBe('You ran out of time');
  expect(resultText('TIME_FORFEIT', '1-0', 'WHITE')).toBe('The opponent ran out of time');
  expect(resultText('TIME_FORFEIT', '1-0', 'BLACK')).toBe('You ran out of time');
  expect(resultText('RESIGNATION', '0-1', 'WHITE')).toBe('Resigned');
  expect(resultText('CHECKMATE', '1-0', 'WHITE')).toBe('Checkmate');
});

test('the Play screen says in numbers how the automatic opponent is chosen', async () => {
  const s = createDemoServices();
  renderUi(<PlayScreen />, { services: s });
  // Ahil's question was "how is it chosen today": the screen has to answer it, not just say "a little stronger".
  const line = await screen.findByText(/Starts \d+ above you/);
  const text = line.textContent || '';
  // Built from the ladder's constants, so a change to the ladder changes this sentence and this test with it.
  expect(text).toContain(`Starts ${START_OFFSET} above you`);
  expect(text).toContain(`Minimum +${MIN_OFFSET}`);
  expect(text).toContain(`Win +${OFFSET_DELTA.WIN}`);
  expect(text).toContain(`Draw +${OFFSET_DELTA.DRAW}`);
  expect(text).toContain(`Loss −${Math.abs(OFFSET_DELTA.LOSS)}`);
});

test('the setup screen still calls its options "Game settings"', async () => {
  const s = createDemoServices();
  renderUi(<PlayScreen />, { services: s });
  expect(await screen.findByText('Game settings')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
});

test('bot play offers the beginner clock presets', async () => {
  renderUi(<PlayScreen />);
  expect(await screen.findByRole('radio', { name: '5 + 0' })).toBeTruthy();
  expect(screen.getByRole('radio', { name: '10 + 0' })).toBeTruthy();
  expect(screen.getByRole('radio', { name: '15 + 10' })).toBeTruthy();
});
