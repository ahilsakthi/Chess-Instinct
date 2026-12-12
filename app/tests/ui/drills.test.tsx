// Multi-move drills (puzzles / blind trees) and the new screen entry points.
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { DrillBoard, scoreLine } from '../../src/components/board/DrillBoard';
import { EndgamesScreen } from '../../src/screens/Endgames/EndgamesScreen';
import { MiddlegameScreen } from '../../src/screens/Middlegame/MiddlegameScreen';
import { OpeningsScreen } from '../../src/screens/Openings/OpeningsScreen';
import { SpecialGamesScreen } from '../../src/screens/Play/SpecialGamesScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';
import { recorder, renderUi } from './helpers';

beforeEach(() => resetUiStores());

const PZ = '2r3k1/5ppp/8/8/8/8/3R1PPP/3R2K1 w - - 1 2';

describe('DrillBoard multi-move', () => {
  test('the final opponent reply is played before a complete line is graded', async () => {
    const rec = recorder();
    const complete = vi.fn(async () => ({ correct: true, text: 'Finished' }));
    renderUi(<DrillBoard fen="rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1" playerColor="WHITE" onStep={async () => ({ done: true, replyUci: 'e7e5' })} onComplete={complete} />, { adapter: rec.factory });
    await act(async () => { rec.last().movable!.events!.after!('e2', 'e4', {} as never); });
    expect(complete).toHaveBeenCalledWith(['e2e4', 'e7e5']);
    expect(rec.last().fen).toMatch(/4p3\/4P3/);
  });
  test('replies are auto-played and the whole line is graded at the end', async () => {
    const rec = recorder();
    const onStep = vi.fn(async (line: string[]) => (line.length === 1 ? { replyUci: 'c8d8', done: false } : { replyUci: null, done: true }));
    const onComplete = vi.fn(async (line: string[]) => ({ correct: line.join(' ') === 'd2d8 c8d8 d1d8', text: 'graded' }));
    renderUi(<DrillBoard fen={PZ} playerColor="WHITE" onStep={onStep} onComplete={onComplete} />, { adapter: rec.factory });
    await act(async () => { rec.last().movable!.events!.after!('d2' as never, 'd8' as never, {} as never); });
    await waitFor(() => expect(onStep).toHaveBeenCalledWith(['d2d8']));
    await waitFor(() => expect(screen.getByLabelText('Your line').textContent).toMatch(/Rd8\+ Rxd8/));
    expect(onComplete).not.toHaveBeenCalled();
    await act(async () => { rec.last().movable!.events!.after!('d1' as never, 'd8' as never, {} as never); });
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith(['d2d8', 'c8d8', 'd1d8']));
    expect(await screen.findByText('✓ Correct')).toBeTruthy();
  });

  test('blind tree: the board stays on the start position, the keypad answers from the solve position', async () => {
    const start = '5k2/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1';
    const solve = '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 2 2';
    const onComplete = vi.fn(async () => ({ correct: true, text: 'ok' }));
    const rec = recorder();
    renderUi(<DrillBoard fen={start} answerFen={solve} blind playerColor="WHITE" onStep={async () => ({ replyUci: null, done: true })} onComplete={onComplete} />, { adapter: rec.factory });
    expect(rec.last().movable?.color).toBeUndefined(); // keypad only
    fireEvent.change(screen.getByLabelText('Move in algebraic notation'), { target: { value: 'Rd8#' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit move' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith(['d1d8']));
    expect(rec.last().fen).toBe(start);
  });
});

describe('screen entry points', () => {
  test('Special games offers a Lichess bot with a clear availability message', async () => {
    renderUi(<SpecialGamesScreen />);
    expect(await screen.findByText('Against a Lichess bot')).toBeTruthy();
    expect(await screen.findByText(/only in the Android app/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Challenge bot' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('Openings → Arsenals has "Copy to a Lichess study"', async () => {
    const s = createDemoServices({ online: () => true });
    renderUi(<OpeningsScreen />, { services: s });
    expect(await screen.findByText('Copy to a Lichess study')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Study link or code'), { target: { value: 'https://lichess.org/study/abcd1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(await screen.findByText(/push it to the study/)).toBeTruthy();
  });

  test('tapping an opening set opens that set\'s drill, and an empty set says why', async () => {
    const s = createDemoServices({ online: () => true });
    const first = renderUi(<OpeningsScreen />, { services: s });
    // The set row is a button, not a div: a thumb tap on the row is what opens the drill on the phone.
    const row = await screen.findByRole('button', { name: /^Practise Open Games/ });
    fireEvent.click(row);
    expect(await screen.findByText('Learn this move')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show move' }));
    expect(await screen.findByText('Nc6')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('1 new move learned. It will come back for recall.')).toBeTruthy();
    first.unmount();
    resetUiStores();
    renderUi(<OpeningsScreen />, { services: createDemoServices({ online: () => true }) });
    fireEvent.click(await screen.findByRole('button', { name: /^Practise Dutch/ }));
    expect(await screen.findByText(/Nothing due in Dutch/)).toBeTruthy();
    expect(await screen.findByText(/none of them are due today/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Practise all my sets instead' }));
    expect(await screen.findByText('Learn this move')).toBeTruthy();
  });

  test('Middlegame shows structure playbooks and the weekly check; Endgames shows sparring results', async () => {
    renderUi(<MiddlegameScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'Pawn structures' }));
    expect(await screen.findByText('Carlsbad')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Weekly test' }));
    expect(await screen.findByText(/extra middlegame work planned/)).toBeTruthy();
    resetUiStores();
    renderUi(<EndgamesScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'Your results' }));
    expect(await screen.findByText('Wins finished')).toBeTruthy();
  });
});

describe('a solution reads like a score sheet', () => {
  it('numbers a line that starts with Black and keeps one move per side on its own number', () => {
    const fen = 'r3k2r/ppp2ppp/8/8/8/8/PPP2PPP/R3K2R b KQkq - 3 30';
    expect(scoreLine(fen, ['Bxe6', 'Bxe6', 'Qxe7', 'Qxe7', 'Rxe7'])).toBe('30… Bxe6 31. Bxe6 Qxe7 32. Qxe7 Rxe7');
  });
  it('numbers a line that starts with White from the position\'s own move number', () => {
    const fen = '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1';
    expect(scoreLine(fen, ['Rd8#'])).toBe('1. Rd8#');
  });
});
