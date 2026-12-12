import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { ScreenGuard, safeRenderErrorName } from '../../src/components/common/ScreenGuard';

test('render recovery invokes the reporting boundary without logging the exception itself', () => {
  const report = vi.fn(), consoleError = vi.spyOn(console,'error').mockImplementation(() => undefined);
  const error = new Error('private imported game text');
  const Crash = (): never => { throw error; };
  render(<ScreenGuard onError={report}><Crash /></ScreenGuard>);
  expect(screen.getByRole('alert').textContent).toContain('This page could not open.');
  expect(report).toHaveBeenCalledWith(error);
  expect(consoleError.mock.calls.some((args) => args[0] === 'screen failed')).toBe(false);
  consoleError.mockRestore();
});

test('only known error names can appear in a render error report', () => {
  const error = new Error('private'); error.name = 'secret imported player';
  expect(safeRenderErrorName(error)).toBe('Error');
  expect(safeRenderErrorName(new TypeError('private'))).toBe('TypeError');
  expect(safeRenderErrorName({ name: 'secret' })).toBe('Error');
});
