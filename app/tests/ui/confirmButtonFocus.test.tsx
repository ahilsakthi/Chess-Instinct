import { fireEvent, render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { ConfirmButton } from '../../src/components/common/ui';

test('takes focus, contains Tab, and returns focus on Escape or confirmation', () => {
  const confirm = vi.fn();
  render(<>
    <button type="button">Previous control</button>
    <ConfirmButton label="Erase data" confirmLabel="Erase everything" prompt="Erase this phone's progress?"
      danger requireText="DELETE" onConfirm={confirm} />
    <button type="button">Following control</button>
  </>);
  fireEvent.click(screen.getByRole('button', { name: 'Erase data' }));
  const input = screen.getByRole('textbox', { name: 'Type DELETE to confirm' });
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(cancel);
  fireEvent.keyDown(cancel, { key: 'Tab' });
  expect(document.activeElement).toBe(input);

  fireEvent.change(input, { target: { value: 'DELETE' } });
  const erase = screen.getByRole('button', { name: 'Erase everything' });
  fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(erase);
  fireEvent.keyDown(erase, { key: 'Escape' });
  expect(confirm).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Erase data' }));

  fireEvent.click(screen.getByRole('button', { name: 'Erase data' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Type DELETE to confirm' }), { target: { value: 'DELETE' } });
  fireEvent.click(screen.getByRole('button', { name: 'Erase everything' }));
  expect(confirm).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Erase data' }));
});
