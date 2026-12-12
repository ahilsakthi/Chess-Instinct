import { fireEvent, render, screen } from '@testing-library/react';
import { Guidance } from '../../src/components/board/Guidance';

test('RU06 an opened teaching hint survives clock/thinking copy and resets only for a new position', () => {
  const r = render(<Guidance state="Your turn, 40 seconds" positionKey="position-one" hint={['Keep your king safe.']} />);
  fireEvent.click(screen.getByRole('button',{ name: 'Hint' }));
  expect(screen.getByText('Keep your king safe.')).toBeTruthy();
  r.rerender(<Guidance state="Thinking, 39 seconds" positionKey="position-one" hint={['Keep your king safe.']} />);
  expect(screen.getByText('Keep your king safe.')).toBeTruthy();
  r.rerender(<Guidance state="Your turn" positionKey="position-two" hint={['Look for a fork.']} />);
  expect(screen.queryByText('Keep your king safe.')).toBeNull();
  expect(screen.queryByText('Look for a fork.')).toBeNull();
  fireEvent.click(screen.getByRole('button',{ name: 'Hint' }));
  expect(screen.getByText('Look for a fork.')).toBeTruthy();
});
