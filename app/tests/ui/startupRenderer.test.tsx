import { fireEvent, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const resolve = vi.hoisted(() => vi.fn());
vi.mock('../../src/integration/resolveServices', () => ({ resolveServices: resolve }));
vi.mock('../../src/App', () => ({ App: () => <div className="app-main">Ready to play</div> }));

it('renders an early database failure and retries with the same renderer', async () => {
  document.body.innerHTML = '<div id="root"></div>';
  resolve.mockRejectedValueOnce(new Error('storage unavailable')).mockResolvedValueOnce({});
  await import('../../src/main');
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Ready to play')).toBeTruthy();
  expect(resolve).toHaveBeenCalledTimes(2);
});
