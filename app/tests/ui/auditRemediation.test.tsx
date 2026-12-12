import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { TacticsScreen } from '../../src/screens/Tactics/TacticsScreen';
import { MiddlegameScreen } from '../../src/screens/Middlegame/MiddlegameScreen';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';
import { ProgressScreen } from '../../src/screens/Progress/ProgressScreen';
import { PlayScreen } from '../../src/screens/Play/PlayScreen';
import { ReviewScreen } from '../../src/screens/Review/ReviewScreen';
import { LiveGame } from '../../src/screens/Play/LiveGame';
import { BlindKeypad } from '../../src/components/board/BlindKeypad';
import { OpeningsScreen } from '../../src/screens/Openings/OpeningsScreen';
import { OnlyMoveSprint } from '../../src/screens/Play/OnlyMoveSprint';
import { WarRoomScreen } from '../../src/screens/WarRoom/WarRoomScreen';
import { App } from '../../src/App';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav, useUi } from '../../src/ui/stores';
import { liveGame, recorder, renderUi } from './helpers';

beforeEach(() => resetUiStores());

const FEN = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';

test('blind puzzles use the keypad and reveal the solution after one committed answer', async () => {
  const s = createDemoServices();
  s.training.tactics.nextPuzzle = async () => ({ id: 'blind', fen: FEN, rating: 2300, themes: ['mateIn1'], playerColor: 'WHITE', blind: true, moves: 1 });
  s.training.tactics.reply = async () => ({ done: true, replyUci: null });
  const submit = vi.fn(async () => ({ correct: false, solutionSan: ['O-O-O'] }));
  s.training.tactics.submit = submit;
  const r = recorder();
  renderUi(<TacticsScreen />, { services: s, adapter: r.factory });
  const input = await screen.findByLabelText('Move in algebraic notation');
  await waitFor(() => expect(r.configs.at(-1)?.draggable?.enabled).toBe(false));
  expect(screen.queryByText(/Look along the back row|after two tries/)).toBeNull();
  fireEvent.change(input, { target: { value: 'O-O' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit move' }));
  expect(await screen.findByText(/The answer is 1. O-O-O/)).toBeTruthy();
  expect(submit).toHaveBeenCalledTimes(1);
  expect((input as HTMLInputElement).disabled).toBe(true);
});

test('blind middlegame announces the moves between the displayed and solve position', async () => {
  const s = createDemoServices();
  s.training.middlegame.list = async () => [{ id: 'b', title: 'Calculate', kind: 'BLIND', fen: FEN, solveFen: FEN, playerColor: 'WHITE', prompt: 'Find the move.', announcedSan: ['O-O', 'O-O-O'] }];
  useNav.setState({ params: { tab: 'blind' } });
  renderUi(<MiddlegameScreen />, { services: s });
  expect(await screen.findByText(/Moves to imagine: 1. O-O O-O-O/)).toBeTruthy();
});

test('blind keypad enters queenside castling and removes one character', () => {
  const onSubmit = vi.fn();
  renderUi(<BlindKeypad fen={FEN} onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole('button', { name: /^O-O-O$/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Backspace' }));
  expect((screen.getByLabelText('Move in algebraic notation') as HTMLInputElement).value).toBe('O-O-');
  fireEvent.click(screen.getByRole('button', { name: 'Clear typed text' }));
  fireEvent.click(screen.getByRole('button', { name: /^O-O-O$/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Submit move' }));
  expect(onSubmit).toHaveBeenCalledWith('e1a1', 'O-O-O'); // chessops castling encoding
});

test.each(['SPARRING', 'TORTURE', 'BRIDGE', 'CHAOS', 'SWINDLE', 'CONVERSION', 'FATIGUE', 'LINE_TEST', 'CALIBRATION'] as const)('%s has no hint or live chess advice', async (mode) => {
  renderUi(<LiveGame initial={liveGame({ mode })} onExit={() => undefined} />);
  await act(async () => undefined);
  expect(screen.queryByRole('button', { name: 'Hint' })).toBeNull();
  expect(screen.queryByText(/Nothing is attacking|Get your knight|not defended|queen is being attacked/)).toBeNull();
});

test('finishing a weekly test offers a return to its summary', async () => {
  const s = createDemoServices();
  s.training.middlegame.list = async () => [{ id: 'weekly', kind: 'ASSESSMENT', title: 'Weekly position', prompt: 'Move', fen: FEN, playerColor: 'WHITE' }];
  s.training.middlegame.submit = async () => ({ correct: true, expectedSan: 'O-O', explanation: 'Saved' });
  const r = recorder();
  useNav.setState({ params: { tab: 'weekly' } });
  renderUi(<MiddlegameScreen />, { services: s, adapter: r.factory });
  fireEvent.click(await screen.findByRole('button', { name: "Start this week's test" }));
  await screen.findByText('Weekly position');
  await waitFor(() => expect(r.configs.at(-1)?.movable?.events?.after).toBeTypeOf('function'));
  await act(async () => { r.last().movable!.events!.after!('a1', 'a2', {} as never); });
  fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Back to weekly test' }));
  expect(await screen.findByRole('button', { name: "Start this week's test" })).toBeTruthy();
});

test('practice all after completing one set discards its empty local queue', async () => {
  const s = createDemoServices();
  s.training.srs.buildSession = async (o) => ({ shockPct: 0, cards: [{ nodeId: o?.repertoireId ? 'set-node' : 'all-node', arsenalId: 'set', fen: FEN, playerColor: 'WHITE', moveNumber: 1 }] });
  s.training.srs.review = async () => ({ correct: true, expectedSan: 'Ra2', requeued: false });
  const r = recorder();
  renderUi(<OpeningsScreen />, { services: s, adapter: r.factory });
  fireEvent.click(await screen.findByRole('button', { name: /^Practise Open Games/ }));
  await screen.findByText(/Practising Open Games/);
  await waitFor(() => expect(r.configs.at(-1)?.movable?.events?.after).toBeTypeOf('function'));
  await act(async () => { r.last().movable!.events!.after!('a1', 'a2', {} as never); });
  fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Practise all my sets instead' }));
  await waitFor(() => expect(r.configs.at(-1)?.movable?.color).toBe('white'));
  expect(screen.queryByText('All due lines reviewed.')).toBeNull();
});

test('the sprint stops its interval when time expires', async () => {
  vi.useFakeTimers();
  try {
    renderUi(<OnlyMoveSprint onDone={() => undefined} durationMs={1000} />);
    await act(async () => undefined);
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText('Sprint finished')).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

test('detailed stats uses plain mistake labels and keeps pending target text out of number cells', async () => {
  const s = createDemoServices();
  const data = await s.analytics.warRoom(90);
  s.analytics.warRoom = async () => ({ ...data, pareto: [{ theme: 'KING_SHELTER_WEAKENED', pointsLost: 4, count: 2 }], kpis: data.kpis.map((k) => ({ ...k, target: null })) });
  renderUi(<WarRoomScreen />, { services: s });
  expect(await screen.findByText('King shelter weakened')).toBeTruthy();
  expect(screen.queryByText('KING_SHELTER_WEAKENED')).toBeNull();
  expect([...document.querySelectorAll('.kpis td:nth-child(3)')].every((td) => td.textContent === '—')).toBe(true);
  expect(screen.getByText(/Targets are set after the 30-day baseline/)).toBeTruthy();
});

test('four tabs start with Today and show a demo banner only for simulated services', async () => {
  const s = createDemoServices();
  const r = renderUi(<App services={s} />);
  expect(screen.getAllByRole('navigation')[0]!.textContent).toBe('TodayPlayTrainProgress');
  expect(await screen.findByRole('heading', { level: 1, name: 'Today' })).toBeTruthy();
  expect(screen.getByText('Demo mode — simulated data')).toBeTruthy();
  r.unmount();
  renderUi(<App services={{ ...s, isDemo: false }} />);
  expect(screen.queryByText('Demo mode — simulated data')).toBeNull();
});

test('a journal load failure is shown as an error rather than a clean empty queue', async () => {
  const s = createDemoServices();
  s.training.journal.due = async () => { throw new Error('Journal unavailable'); };
  useNav.setState({ params: { tab: 'journal' } });
  renderUi(<TacticsScreen />, { services: s });
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Journal unavailable');
  expect(screen.queryByText('Nothing to redo today.')).toBeNull();
});

test('an engine status failure offers a retry rather than a permanent spinner', async () => {
  const s = createDemoServices();
  const original = s.settings.engineStatus;
  s.settings.engineStatus = vi.fn().mockRejectedValueOnce(new Error('Engine unavailable')).mockImplementation(original);
  renderUi(<SettingsScreen />, { services: s });
  expect(await screen.findByText('Engine unavailable')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry engine status' }));
  expect(await screen.findByText(/Main engine: Stockfish/)).toBeTruthy();
});

test('Progress exposes calibration failures', async () => {
  const s = createDemoServices();
  s.training.calibration.status = async () => { throw new Error('Progress unavailable'); };
  renderUi(<ProgressScreen />, { services: s });
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Progress unavailable');
});

test('Play can retry a failed opponent load', async () => {
  const s = createDemoServices();
  const original = s.training.calibration.status;
  s.training.calibration.status = vi.fn().mockRejectedValueOnce(new Error('Rating unavailable')).mockImplementation(original);
  renderUi(<PlayScreen />, { services: s });
  expect(await screen.findByText('Rating unavailable')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry opponent' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(false));
});

test('shared PGN opens the importer and survives leaving before import', async () => {
  const pgn = '[Result "1-0"]\n\n1. e4 e5 1-0';
  useUi.getState().setSharedPgn(pgn);
  const view = renderUi(<ReviewScreen />);
  const text = await screen.findByLabelText('Game moves');
  expect(text.closest('details')?.open).toBe(true);
  view.unmount();
  renderUi(<ReviewScreen />);
  await waitFor(() => expect((screen.getByLabelText('Game moves') as HTMLTextAreaElement).value).toBe(pgn));
});
