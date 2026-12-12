import { fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { ResearchScreen } from '../../src/screens/Research/ResearchScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { renderUi } from './helpers';
import { resetUiStores } from '../../src/ui/stores';

beforeEach(() => resetUiStores());
test('a collection is created through the real UI boundary and shows its persisted count', async () => {
  const s = createDemoServices();
  const create = vi.fn(async (name: string) => ({ id: 'c1', name, gameCount: 0, createdAt: '2026-12-10' }));
  let created = false;
  s.study = { collections: async () => created ? [{ id: 'c1', name: 'My tournament games', gameCount: 0, createdAt: '2026-12-10' }] : [], games: async () => [],
    createCollection: async (name: string) => { const result = await create(name); created = true; return result; }, studies: async () => [] } as unknown as NonNullable<typeof s.study>;
  renderUi(<ResearchScreen />, { services: s });
  fireEvent.click(await screen.findByRole('tab', { name: 'Collections' }));
  fireEvent.click(screen.getByText('New collection', { exact: true }));
  fireEvent.change(screen.getByLabelText('Collection name'), { target: { value: 'My tournament games' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create collection' }));
  await waitFor(() => expect(create).toHaveBeenCalledWith('My tournament games'));
  expect(await screen.findByRole('option', { name: 'My tournament games (0 games)' })).toBeTruthy();
});
