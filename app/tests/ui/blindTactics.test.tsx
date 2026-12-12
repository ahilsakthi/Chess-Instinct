import { fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { DrillBoard } from '../../src/components/board/DrillBoard';
import { BlindTacticsSettings } from '../../src/screens/Settings/BlindTacticsSettings';
import { TacticsScreen } from '../../src/screens/Tactics/TacticsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { recorder, renderUi } from './helpers';

it('passes the same opaque serve identity from the Tactics board to reply and submit', async () => {
  const services = createDemoServices();
  delete services.practice;
  const { tactics } = services.training;
  vi.spyOn(tactics, 'nextPuzzle').mockResolvedValue({ id: 'pack', attemptId: 'opening-ticket', blind: true,
    rating: 2200, moves: 1, playerColor: 'WHITE', themes: ['mateIn1'], fen: '7k/5Q2/6K1/8/8/8/8/8 w - - 0 1' });
  const reply = vi.spyOn(tactics, 'reply').mockResolvedValue({ done: true, replyUci: null });
  const submit = vi.spyOn(tactics, 'submit').mockResolvedValue({ correct: true, solutionSan: ['Qf8#'] });
  renderUi(<TacticsScreen />, { services });
  fireEvent.change(await screen.findByLabelText('Move in algebraic notation'), { target: { value: 'Qf8#' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit move' }));
  await screen.findByText('✓ Correct');
  const attempt = { attemptId: 'opening-ticket', mode: 'LADDER' };
  expect(reply).toHaveBeenCalledWith('pack', ['f7f8'], { silent: true, attempt });
  expect(submit).toHaveBeenCalledWith('pack', ['f7f8'], expect.any(Number), attempt);
});

it('pins the blind start diagram, never grades mid-line, and retries the full buffered line after a save error', async () => {
  const fen = '2r3k1/5ppp/8/8/8/8/3R1PPP/3R2K1 w - - 1 2';
  const rec = recorder();
  const onStep = vi.fn(async (line: string[]) => line.length === 1 ? { replyUci: 'c8d8', done: false } : { replyUci: null, done: true });
  const onComplete = vi.fn(async () => ({ correct: true, text: 'Saved after retry' })).mockRejectedValueOnce(new Error('Save interrupted'));
  renderUi(<DrillBoard fen={fen} playerColor="WHITE" blind onStep={onStep} onComplete={onComplete} />, { adapter: rec.factory });
  const entry = screen.getByLabelText('Move in algebraic notation');
  fireEvent.change(entry, { target: { value: 'Rd8+' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit move' }));
  await waitFor(() => expect(screen.getByLabelText('Your line').textContent).toMatch(/Rxd8/));
  expect(onComplete).not.toHaveBeenCalled();
  expect(rec.last().fen).toBe(fen);
  fireEvent.change(entry, { target: { value: 'Rxd8#' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit move' }));
  expect(await screen.findByText('Save interrupted')).toBeTruthy();
  expect(screen.queryByText('✓ Correct')).toBeNull();
  expect((entry as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Retry answer' }));
  expect(await screen.findByText('Saved after retry')).toBeTruthy();
  expect(onStep).toHaveBeenCalledTimes(2);
  expect(onComplete.mock.calls).toEqual([[['d2d8', 'c8d8', 'd1d8']], [['d2d8', 'c8d8', 'd1d8']]]);
});

it('saves the threshold only after a valid whole rating and a confirmed settings response', async () => {
  const services = createDemoServices();
  const update = vi.spyOn(services.settings, 'update');
  const onSaved = vi.fn();
  renderUi(<BlindTacticsSettings threshold={2200} onSaved={onSaved} />, { services });
  const input = screen.getByLabelText('Blind mode starts at puzzle rating');
  expect((input as HTMLInputElement).value).toBe('2200');
  fireEvent.change(input, { target: { value: '2000.5' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save blind rating' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/whole puzzle rating/i);
  expect(update).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '1800' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save blind rating' }));
  expect(await screen.findByText('Blind tactics rating saved.')).toBeTruthy();
  expect(update).toHaveBeenCalledWith({ blindSubmissionThreshold: 1800 });
  expect(onSaved.mock.calls[0]?.[0]).toMatchObject({ blindSubmissionThreshold: 1800 });
});
