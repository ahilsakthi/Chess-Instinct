// Underpromotion (FR-RULE-03): a pawn that reaches the last rank used to become a queen silently, so a knight-promotion
// fork or a rook promotion that avoids stalemate was impossible to play. The board now waits for the player's choice.
import { act, fireEvent, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { IronChessboard } from '../../src/components/board/IronChessboard';
import { isPromotion } from '../../src/ui/chess';
import { resetUiStores } from '../../src/ui/stores';
import { recorder, renderUi } from './helpers';

beforeEach(() => resetUiStores());

const PROMO_FEN = '4k3/P7/8/8/8/8/8/4K3 w - - 0 1';

describe('promotion chooser', () => {
  test('isPromotion is true only for a pawn reaching the last rank', () => {
    expect(isPromotion(PROMO_FEN, 'a7', 'a8')).toBe(true);
    expect(isPromotion(PROMO_FEN, 'e1', 'e2')).toBe(false);
    expect(isPromotion('4k3/8/8/8/8/8/P7/4K3 w - - 0 1', 'a2', 'a3')).toBe(false);
  });

  test('the move waits for the chosen piece and sends it as UCI', () => {
    const onMove = vi.fn();
    const rec = recorder();
    renderUi(<IronChessboard mode="LIVE" fen={PROMO_FEN} playerColor="WHITE" interactive claimable={[]} onMove={onMove} />, { adapter: rec.factory });
    act(() => { rec.last().movable!.events!.after!('a7', 'a8', {} as never); });
    expect(onMove).not.toHaveBeenCalled();
    expect(screen.getByText(/which piece should it become/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Knight' }));
    expect(onMove).toHaveBeenCalledWith('a7a8n');
    expect(screen.queryByText(/which piece should it become/i)).toBeNull();
  });

  test('cancelling the choice commits nothing', () => {
    const onMove = vi.fn();
    const rec = recorder();
    renderUi(<IronChessboard mode="LIVE" fen={PROMO_FEN} playerColor="WHITE" interactive claimable={[]} onMove={onMove} />, { adapter: rec.factory });
    act(() => { rec.last().movable!.events!.after!('a7', 'a8', {} as never); });
    fireEvent.click(screen.getByRole('button', { name: /cancel the move/i }));
    expect(onMove).not.toHaveBeenCalled();
  });

  test('cancel redraws the committed position and retains a usable touch-move pawn', () => {
    const onMove = vi.fn();
    const rec = recorder();
    renderUi(<IronChessboard mode="LIVE" fen={PROMO_FEN} playerColor="WHITE" touchMoveStrict onMove={onMove} />, { adapter: rec.factory });
    act(() => { rec.last().events!.select!('a7'); });
    act(() => { rec.last().movable!.events!.after!('a7', 'a8', {} as never); });
    const before = rec.configs.length;
    fireEvent.click(screen.getByRole('button', { name: /cancel the move/i }));
    expect(rec.configs.length).toBeGreaterThan(before);
    expect(rec.last().fen).toBe(PROMO_FEN);
    expect([...rec.last().movable!.dests!.keys()]).toEqual(['a7']);
    act(() => { rec.last().movable!.events!.after!('a7', 'a8', {} as never); });
    fireEvent.click(screen.getByRole('button', { name: 'Rook' }));
    expect(onMove).toHaveBeenCalledWith('a7a8r');
  });
});
