import { render, screen } from '@testing-library/react';
import { BackupSavedStatus } from '../../src/components/common/BackupSavedStatus';

test('last backup age uses only the supplied saved confirmation timestamp', () => {
  render(<BackupSavedStatus savedAt="2026-12-08T12:00:00Z" now={Date.parse('2026-12-11T12:00:00Z')} />);
  expect(screen.getByText(/3 days ago/)).toBeTruthy();
  expect(document.querySelector('time')?.dateTime).toBe('2026-12-08T12:00:00Z');
});
test('missing and invalid confirmation times never claim a recent backup', () => {
  const r = render(<BackupSavedStatus savedAt={null} />);
  expect(screen.getByText('No saved backup is recorded on this phone.')).toBeTruthy();
  r.rerender(<BackupSavedStatus savedAt="not a time" />);
  expect(screen.getByRole('alert').textContent).toContain('The last saved backup time could not be read.');
  expect(screen.queryByText(/days? ago/)).toBeNull();
});
