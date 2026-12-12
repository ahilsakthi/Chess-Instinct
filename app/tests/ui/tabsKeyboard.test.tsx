import { useState } from 'react';
import { render, fireEvent, screen } from '@testing-library/react';
import { Tabs } from '../../src/components/common/ui';

test('tab lists support arrow, Home and End keys with a single focus stop', () => {
  function Example() { const [value,setValue] = useState<'a' | 'b'>('a'); return <Tabs<'a' | 'b'> value={value} onChange={setValue} label="Sections" tabs={[{ id: 'a',label: 'One' },{ id: 'b',label: 'Two' }]} />; }
  render(<Example />);
  const first = screen.getByRole('tab',{ name: 'One' }), last = screen.getByRole('tab',{ name: 'Two' });
  first.focus(); fireEvent.keyDown(first,{ key: 'ArrowRight' });
  expect(last.getAttribute('aria-selected')).toBe('true'); expect(document.activeElement).toBe(last);
  expect(first.tabIndex).toBe(-1);
  fireEvent.keyDown(last,{ key: 'Home' }); expect(document.activeElement).toBe(first);
  fireEvent.keyDown(first,{ key: 'End' }); expect(document.activeElement).toBe(last);
});
