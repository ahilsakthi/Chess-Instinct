import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { render } from '@testing-library/react';
import { App } from '../../src/App';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';

beforeEach(() => resetUiStores());

test('four tabs, each reaches its screen, and Profile is not one of them', async () => {
  render(<App services={createDemoServices()} />);
  const nav = screen.getByRole('navigation', { name: 'Main' });
  expect(within(nav).getAllByRole('button').map((b) => b.textContent)).toEqual(['Today', 'Play', 'Train', 'Progress']);
  for (const label of ['Play', 'Train', 'Progress', 'Today']) {
    fireEvent.click(within(nav).getByRole('button', { name: label }));
    expect(await screen.findByRole('heading', { level: 1, name: label })).toBeTruthy();
  }
});

test('starting a game hides the bottom navigation; the live screen is board, clocks, the strip, a hint and resign', async () => {
  render(<App services={createDemoServices()} />);
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Play' }));
  const main = screen.getByRole('main');
  await waitFor(() => expect((within(main).getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(within(main).getByRole('button', { name: 'Play' }));
  await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull());
  expect(await screen.findByRole('button', { name: /resign/i })).toBeTruthy();
  expect(screen.queryByText(/take-?backs?|tournament rules/i)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Hint' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^(back|settings)$/i })).toBeNull();
});

test('an active game is restored on app start', async () => {
  const s = createDemoServices();
  await s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_MASTER', playerColor: 'WHITE', timeControl: { initialSec: 5400, incrementSec: 30, preset: '90+30' } });
  render(<App services={s} />);
  expect(await screen.findByRole('button', { name: /resign/i })).toBeTruthy();
  expect(screen.getByTestId('clock-white').textContent).toMatch(/^1:30:00|^1:29:5/);
});

test('Lichess features show the offline banner when offline', async () => {
  const s = createDemoServices({ online: () => false });
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
  render(<App services={s} />);
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Train' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Openings/ }));
  fireEvent.click(await screen.findByRole('tab', { name: 'New ideas' }));
  expect(screen.getByText(/needs internet/i)).toBeTruthy();
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
});
