import { act, render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../../src/App';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';

const loadStudy = vi.hoisted(() => vi.fn());
vi.mock('../../src/screens/Research/ResearchScreen', () => {
  loadStudy();
  return { ResearchScreen: () => <h1>Study workspace</h1> };
});

test('Today starts without loading study tools and navigation loads them on demand', async () => {
  resetUiStores();
  render(<App services={createDemoServices()} />);
  expect(await screen.findByRole('heading', { name: 'Today' })).toBeTruthy();
  expect(loadStudy).not.toHaveBeenCalled();
  act(() => useNav.getState().go('research'));
  expect(await screen.findByRole('heading', { name: 'Study workspace' })).toBeTruthy();
  expect(loadStudy).toHaveBeenCalledTimes(1);
});
