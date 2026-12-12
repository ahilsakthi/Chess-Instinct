import { screen } from '@testing-library/react';
import { ProgressScreen } from '../../src/screens/Progress/ProgressScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { renderUi } from './helpers';
import type { PlayerStatsSnapshot } from '../../src/services/playerStats';

test('Progress shows actual saved results and earned milestones without invented progress', async () => {
  const s = createDemoServices();
  const counts = { games: 3,wins: 1,draws: 1,losses: 1,scorePct: 50 };
  const result: PlayerStatsSnapshot = { asOf: '2026-12-11T00:00:00Z',overall: counts,byColor: { WHITE: counts,BLACK: { games: 0,wins: 0,draws: 0,losses: 0,scorePct: null } },openings: [],games: [],milestones: [{ id: 'game-first',label: 'First finished game',evidence: 3 }] };
  s.analytics.playerStats = async () => result;
  renderUi(<ProgressScreen />, { services: s });
  expect(await screen.findByText('First finished game')).toBeTruthy();
  expect(screen.getByText('3 games played')).toBeTruthy();
  expect(screen.getByText('Won')).toBeTruthy();
  expect(screen.getByText('Drawn')).toBeTruthy();
  expect(screen.getByText('Lost')).toBeTruthy();
});
