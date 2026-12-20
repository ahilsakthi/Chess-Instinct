import { expect, it, vi } from 'vitest';
import { chessgroundAdapter } from '../../src/components/board/boardAdapter';

it.each(['touchstart', 'mousedown'])('selects e2 on the first %s after the save banner collapses', async (type) => {
  const host = document.body.appendChild(document.createElement('div'));
  let top = 188;
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(() => new DOMRect(14, top, 272, 272));
  const select = vi.fn();
  const board = chessgroundAdapter(host, {
    trustAllEvents: true, draggable: { enabled: false }, events: { select },
  });
  try {
    const surface = host.querySelector('cg-board')!;
    top -= 49; // Extra cloud status text disappears without a resize or scroll.
    const point = { clientX: 167, clientY: 360 };
    const event = new MouseEvent(type, { ...point, bubbles: true, cancelable: true });
    if (type === 'touchstart') Object.defineProperty(event, 'touches', { value: [point] });
    surface.dispatchEvent(event);
    await vi.waitFor(() => expect(select).toHaveBeenCalled());
    expect(select.mock.calls[0]?.[0]).toBe('e2');
  } finally {
    board.destroy();
    bounds.mockRestore();
    host.remove();
  }
});
