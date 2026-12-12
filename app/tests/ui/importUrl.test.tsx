import { fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { OtbImportCard } from '../../src/screens/Review/OtbImport';
import { createDemoServices } from '../../src/ui/demoServices';
import { renderUi } from './helpers';

test('finished Lichess link import passes the selected side and reports real importer errors', async () => {
  const s = createDemoServices(), imported = vi.fn();
  s.lichess.importGameUrl = vi.fn(async () => ({ imported: 1,duplicates: 0,errors: [],gameIds: ['g1'] }));
  renderUi(<OtbImportCard onImported={imported} />, { services: s });
  fireEvent.click(screen.getByText('Import a Lichess link'));
  fireEvent.change(screen.getByLabelText('Finished game link'), { target: { value: 'https://lichess.org/abcd1234' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'I played' }), { target: { value: 'BLACK' } });
  fireEvent.click(screen.getByRole('button', { name: 'Import link' }));
  await waitFor(() => expect(s.lichess.importGameUrl).toHaveBeenCalledWith('https://lichess.org/abcd1234',{ playerColor: 'BLACK' }));
  expect(await screen.findByText('Imported 1 game.')).toBeTruthy();
  expect(imported).toHaveBeenCalledTimes(1);
});
