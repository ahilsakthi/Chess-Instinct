import { act, fireEvent, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { DrillBoard } from '../../src/components/board/DrillBoard';
import { START_FEN } from '../../src/ui/chess';
import { recorder, renderUi } from './helpers';

test('calibration announces the recorded answer separately from the Next puzzle button', async () => {
  const board = recorder();
  const next = vi.fn();
  renderUi(<DrillBoard fen={START_FEN} playerColor="WHITE" nextLabel="Next puzzle" onNext={next}
    onStep={async () => ({ done: true, replyUci: null })}
    onComplete={async () => ({ correct: null, text: 'Your answer is recorded.' })} />, { adapter: board.factory });
  expect(screen.queryByRole('button', { name: 'Next puzzle' })).toBeNull();
  await act(async () => { board.last().movable!.events!.after!('e2', 'e4', {} as never); });
  const button = await screen.findByRole('button', { name: 'Next puzzle' });
  const status = within(button.closest('.feedback') as HTMLElement).getByRole('status');
  expect(status.textContent).toContain('Saved. Your answer is recorded.');
  expect(button.closest('[role="status"], [aria-live]')).toBeNull();
  fireEvent.click(button);
  expect(next).toHaveBeenCalledTimes(1);
});
