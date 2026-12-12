// Train's three cards must lead somewhere real. This is the guard for "New ideas leads nowhere": the card counts the
// trap alerts for the player's own lines, so tapping it has to land on the screen that actually shows those alerts.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { App } from '../../src/App';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';

beforeEach(() => resetUiStores());

test('Train > New ideas lands on the screen that shows the trap alerts it counted', async () => {
  render(<App services={createDemoServices()} />);
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Train' }));
  const card = await screen.findByRole('button', { name: /New ideas/ });
  // the card only counts what trapAlerts() returns, so the count it shows has to match what is on the other side
  expect(card.textContent).toMatch(/1 trap or new line/);
  fireEvent.click(card);
  expect(await screen.findByRole('heading', { level: 1, name: 'Openings' })).toBeTruthy();
  expect(await screen.findByText('Traps to know')).toBeTruthy();
});

test('Train > a card with nothing due is not a button', async () => {
  const s = createDemoServices();
  s.training.journal.due = async () => [];
  render(<App services={s} />);
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Train' }));
  await screen.findByText(/No mistakes due/);
  expect(screen.queryByRole('button', { name: /After games/ })).toBeNull();
  expect(screen.getByRole('button', {name: 'Game history'})).toBeTruthy();
});
