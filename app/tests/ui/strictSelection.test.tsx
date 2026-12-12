import { act, fireEvent, screen } from '@testing-library/react';
import { Chessground } from '@lichess-org/chessground';
import type { Key } from '@lichess-org/chessground/types';
import { vi } from 'vitest';
import { IronChessboard } from '../../src/components/board/IronChessboard';
import { renderUi } from './helpers';

function setup(strict: boolean, mode: 'LIVE' | 'BLIND' = 'LIVE', fen = '4k3/8/8/8/8/1P6/8/4KB2 w - - 0 1') {
  let board!: ReturnType<typeof Chessground>;
  const move = vi.fn();
  const position = (value: string) => <IronChessboard mode={mode} fen={value}
    playerColor="WHITE" touchMoveStrict={strict} onMove={move} />;
  const view = renderUi(position(fen), {
    adapter: (el, config) => (board = Chessground(el, config)),
  });
  const tap = (key: Key) => act(async () => {
    board.selectSquare(key);
    // Chessground dispatches select and move callbacks on the next timer tick.
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  return { board, tap, move, update: (next: string) => view.rerender(position(next)) };
}

test.each(['tap', 'type'])('strict selection clears on the next position after b3 via %s and d5', async method => {
  const { board, tap, move, update } = setup(true, 'LIVE', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  await tap('b2');
  await tap('g1');
  expect(board.state.selected).toBe('b2');
  if (method === 'tap') await tap('b3');
  else {
    fireEvent.click(screen.getByText('Type a move'));
    fireEvent.change(screen.getByLabelText('Move in algebraic notation'), { target: { value: 'b3' } });
    fireEvent.click(screen.getByText('Submit move'));
  }
  expect(move).toHaveBeenCalledExactlyOnceWith('b2b3');
  update('rnbqkbnr/ppp1pppp/8/3p4/8/1P6/P1PPPPPP/RNBQKBNR w KQkq - 0 2');
  expect(board.state.selected).toBeUndefined();
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  // Chessground pools hidden squares for reuse.
  const markers = document.querySelectorAll<HTMLElement>('cg-board square.selected, cg-board square.move-dest');
  expect([...markers].filter(el => el.style.display !== 'none')).toHaveLength(0);
  await tap('g1');
  expect(board.state.selected).toBe('g1');
});

test('strict touch keeps the required pawn selected after a tap on the bishop', async () => {
  const { board, tap, move } = setup(true);
  await tap('b3');
  expect(screen.getByText(/must move the piece on b3/)).toBeTruthy();
  await tap('f1');
  expect(board.state.selected).toBe('b3');
  expect(move).not.toHaveBeenCalled();
  await tap('b4');
  expect(move).toHaveBeenCalledWith('b3b4');
  expect(move).toHaveBeenCalledTimes(1);
});

test('typed moves must also use the touched piece and can be corrected in place', async () => {
  const { tap, move } = setup(true);
  await tap('b3');
  fireEvent.click(screen.getByText('Type a move'));
  const input = screen.getByLabelText('Move in algebraic notation');
  const submit = (san: string) => {
    fireEvent.change(input, { target: { value: san } });
    fireEvent.click(screen.getByText('Submit move'));
  };
  submit('Bg2');
  expect(move).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('b3');
  expect(input.closest('details')?.open).toBe(true);
  submit('b4');
  expect(move).toHaveBeenCalledExactlyOnceWith('b3b4');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(input.closest('details')?.open).toBe(false);
});

test('Clear and a new board position both discard a rejected typed move and its warning', async () => {
  const { tap, move, update } = setup(true, 'LIVE', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  await tap('b2');
  fireEvent.click(screen.getByText('Type a move'));
  const input = () => screen.getByLabelText<HTMLInputElement>('Move in algebraic notation');
  const rejectKnight = () => {
    fireEvent.change(input(), { target: { value: 'Nf3' } });
    fireEvent.click(screen.getByText('Submit move'));
    expect(screen.getByRole('alert').textContent).toContain('b2');
    expect(move).not.toHaveBeenCalled();
  };
  rejectKnight();
  fireEvent.click(screen.getByLabelText('Clear typed text'));
  expect(input().value).toBe('');
  expect.soft(screen.queryByRole('alert')).toBeNull();
  rejectKnight();
  await tap('b3');
  expect(move).toHaveBeenCalledExactlyOnceWith('b2b3');
  update('rnbqkbnr/ppp1pppp/8/3p4/8/1P6/P1PPPPPP/RNBQKBNR w KQkq - 0 2');
  expect.soft(input().value).toBe('');
  expect(screen.queryByRole('alert')).toBeNull();
});

test.each(['LIVE', 'BLIND'] as const)('%s without enforced touch allows selection changes', async mode => {
  const { board, tap } = setup(mode === 'BLIND', mode);
  await tap('b3');
  await tap('f1');
  expect(board.state.selected).toBe('f1');
});
