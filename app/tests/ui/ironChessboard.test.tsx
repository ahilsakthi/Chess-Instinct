import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { Chessground } from '@lichess-org/chessground';
import type { Key } from '@lichess-org/chessground/types';
import { IronChessboard, FADE_AFTER_MS } from '../../src/components/board/IronChessboard';
import { createDemoServices } from '../../src/ui/demoServices';
import { START_FEN, legalDests } from '../../src/ui/chess';
import type { ReviewAnalysisContext } from '../../src/ui/services';
import { resetUiStores } from '../../src/ui/stores';
import { FORBIDDEN_LIVE_CONTROL, recorder, renderUi } from './helpers';

beforeEach(() => resetUiStores());

async function completedReview() {
  const s = createDemoServices();
  return { s, review: await s.gameService.getReview('sample-1') };
}

describe('IronChessboard LIVE', () => {
  test('has no undo / takeback / hint / eval / lines controls (real chessground)', () => {
    renderUi(<IronChessboard mode="LIVE" fen={START_FEN} playerColor="WHITE" claimable={[]} />);
    const buttons = screen.queryAllByRole('button');
    for (const b of buttons) expect(b.textContent + ' ' + (b.getAttribute('aria-label') ?? '')).not.toMatch(FORBIDDEN_LIVE_CONTROL);
    expect(screen.queryByLabelText('Engine lines')).toBeNull();
    // chessground really rendered the 32 pieces in happy-dom
    expect(document.querySelectorAll('cg-board piece').length).toBe(32);
  });

  test('draw-claim button only appears when a claim is legal', () => {
    const onClaim = vi.fn();
    const { rerender } = renderUi(<IronChessboard mode="LIVE" fen={START_FEN} playerColor="WHITE" claimable={[]} onClaimDraw={onClaim} />);
    expect(screen.queryByRole('button', { name: /claim draw/i })).toBeNull();
    rerender(<IronChessboard mode="LIVE" fen={START_FEN} playerColor="WHITE" claimable={['THREEFOLD']} onClaimDraw={onClaim} />);
    fireEvent.click(screen.getByRole('button', { name: /claim draw \(threefold/i }));
    expect(onClaim).toHaveBeenCalledWith('THREEFOLD');
    expect(screen.queryByRole('button', { name: /50-move/i })).toBeNull();
  });

  test('board is only movable for the player when interactive', () => {
    const rec = recorder();
    const { rerender } = renderUi(<IronChessboard mode="LIVE" fen={START_FEN} playerColor="WHITE" interactive />, { adapter: rec.factory });
    expect(rec.last().movable?.color).toBe('white');
    expect(rec.last().premovable?.enabled).toBe(false);
    rerender(<IronChessboard mode="LIVE" fen={START_FEN} playerColor="WHITE" interactive={false} />);
    expect(rec.last().movable?.color).toBeUndefined();
  });
});

describe('IronChessboard REVIEW', () => {
  test('review controls are absent while the game is active', async () => {
    const { review } = await completedReview();
    renderUi(<IronChessboard mode="REVIEW" fen={START_FEN} gameStatus="ACTIVE" review={review} onAnalyse={async () => []} />);
    expect(screen.getByText(/review opens when the game ends/i)).toBeTruthy();
    for (const name of [/previous move/i, /next move/i, /show engine lines/i, /set up a position/i]) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  test('review controls are present after completion, with free navigation and engine lines', async () => {
    const { s, review } = await completedReview();
    const analyse = vi.fn((fen: string, ctx: ReviewAnalysisContext) => s.gameService.analysePosition(fen, ctx));
    renderUi(<IronChessboard mode="REVIEW" fen={START_FEN} orientation="BLACK" gameStatus="COMPLETED" review={review} onAnalyse={analyse} />);
    expect(screen.getByText(`Move ${review.moves.length} of ${review.moves.length}`)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'First move' }));
    expect(screen.getByText('Starting position')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next move' }));
    expect(screen.getByText(`Move 1 of ${review.moves.length}`)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /show engine lines/i }));
    expect(analyse).toHaveBeenCalled();
    expect(await screen.findByLabelText('Engine lines')).toBeTruthy();
    // M-2 / Invariant 5: there is no free-FEN box; each request names the reviewed game and the ply it starts from.
    expect(screen.queryByRole('button', { name: /set up a position/i })).toBeNull();
    expect(screen.queryByLabelText(/fen/i)).toBeNull();
    expect(analyse).toHaveBeenCalledWith(expect.any(String), { gameId: review.game.id, fromPly: 1 });
  });
});

describe('IronChessboard BLIND', () => {
  afterEach(() => vi.useRealTimers());

  test('dragging is disabled and moves go through the keypad', () => {
    const rec = recorder();
    const onMove = vi.fn();
    renderUi(<IronChessboard mode="BLIND" fen={START_FEN} playerColor="WHITE" onMove={onMove} />, { adapter: rec.factory });
    expect(rec.last().draggable?.enabled).toBe(false);
    expect(rec.last().movable?.showDests).toBe(false);
    fireEvent.change(screen.getByLabelText(/move in algebraic notation/i), { target: { value: 'Nf3' } });
    fireEvent.click(screen.getByRole('button', { name: /submit move/i }));
    expect(onMove).toHaveBeenCalledWith('g1f3');
    fireEvent.change(screen.getByLabelText(/move in algebraic notation/i), { target: { value: 'Ke5' } });
    fireEvent.click(screen.getByRole('button', { name: /submit move/i }));
    expect(screen.getByRole('alert').textContent).toMatch(/not a legal move/i);
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  test('fading board hides the pieces after 60 seconds', () => {
    vi.useFakeTimers();
    const rec = recorder();
    renderUi(<IronChessboard mode="BLIND" fen={START_FEN} playerColor="WHITE" fading />, { adapter: rec.factory });
    const frame = () => document.querySelector('.board-frame')!;
    expect(frame().getAttribute('data-pieces-hidden')).toBe('false');
    act(() => { vi.advanceTimersByTime(FADE_AFTER_MS - 1000); });
    expect(frame().getAttribute('data-pieces-hidden')).toBe('false');
    act(() => { vi.advanceTimersByTime(1000); });
    expect(frame().getAttribute('data-pieces-hidden')).toBe('true');
    expect(frame().classList.contains('pieces-hidden')).toBe(true);
  });

  test('without fading the pieces stay visible', () => {
    vi.useFakeTimers();
    renderUi(<IronChessboard mode="BLIND" fen={START_FEN} playerColor="WHITE" />, { adapter: recorder().factory });
    act(() => { vi.advanceTimersByTime(FADE_AFTER_MS * 2); });
    expect(document.querySelector('.board-frame')!.getAttribute('data-pieces-hidden')).toBe('false');
  });
});

describe('IronChessboard COACHING', () => {
  test('autopsy sheet → read-only sandbox → resume live game; no take-back controls', async () => {
    const s = createDemoServices();
    const review = await s.gameService.getReview('sample-1');
    const a = review.autopsies[0]!;
    const blunder = review.moves.find((m) => m.id === a.moveId)!;
    const pause = { moveId: a.moveId, fenBefore: blunder.fenBefore, fenAfter: blunder.fenAfter, autopsy: a.output };
    const onResume = vi.fn();
    const rec = recorder();
    renderUi(<IronChessboard mode="COACHING" fen={START_FEN} playerColor="BLACK" coaching={pause} onResumeLive={onResume} />, { adapter: rec.factory });
    expect(screen.getByRole('dialog', { name: /coach explanation/i })).toBeTruthy();
    expect(rec.last().drawable?.autoShapes?.some((x) => x.brush === 'red')).toBe(true);
    expect(rec.last().drawable?.autoShapes?.some((x) => x.brush === 'green')).toBe(true);
    for (const b of screen.queryAllByRole('button')) expect(b.textContent).not.toMatch(/undo|take\s*-?back/i);
    fireEvent.click(screen.getByRole('button', { name: /step through refutation/i }));
    expect(await screen.findByText('READ-ONLY SANDBOX', { exact: false })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    fireEvent.click(screen.getByRole('button', { name: /resume live game/i }));
    expect(onResume).toHaveBeenCalled();
  });
});

describe('the board takes a fast second tap (the first move was being swallowed on a phone)', () => {
  // A thumb taps the piece and then the destination about 50ms apart. On Android that second tap was being read as the
  // start of a double-tap zoom gesture instead of a square tap, so chessground's after callback never fired and the move
  // was never dispatched. LiveGame paints the player's move optimistically before the service is asked, so a start
  // position left on screen is proof the tap never reached the board.
  const stylesCss = readFileSync(resolve(__dirname, '../../src/styles.css'), 'utf8');

  test('the board host turns the double-tap gesture off (touch-action: manipulation)', () => {
    expect(stylesCss).toMatch(/\.cg-board-host\s*\{[^}]*touch-action:\s*manipulation/);
  });

  test('a reconfigure between the two taps keeps the selection, so it is not what drops the move', () => {
    // Candidate two: touch-move narrowing replaces the dests map on the first select, which does call adapter.set() in an
    // effect (IronChessboard.tsx:120 -> BoardSurface.tsx:74-77). chessground's configure() re-selects the current square
    // (config.js:34-35), so the destination tap is still a legal move afterwards. Proven here rather than assumed.
    const el = document.createElement('div');
    document.body.appendChild(el);
    const full = legalDests(START_FEN);
    const api = Chessground(el, {
      fen: START_FEN, orientation: 'white', turnColor: 'white',
      movable: { free: false, color: 'white', dests: full as unknown as Map<Key, Key[]>, showDests: true },
    });
    api.selectSquare('e2' as Key);
    expect(api.state.selected).toBe('e2');
    api.set({
      fen: START_FEN, orientation: 'white', turnColor: 'white',
      movable: { free: false, color: 'white', dests: new Map([['e2', full.get('e2')!]]) as unknown as Map<Key, Key[]>, showDests: true },
    });
    expect(api.state.selected).toBe('e2');
    expect(api.state.movable.dests?.get('e2' as Key)).toContain('e4');
    api.destroy();
  });
});
