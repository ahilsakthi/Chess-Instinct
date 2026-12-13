import { fireEvent, screen, waitFor } from '@testing-library/react';
import { render } from '../../src/domain/coachTemplates';
import { ReviewScreen } from '../../src/screens/Review/ReviewScreen';
import { AnalysisScreen } from '../../src/screens/Review/AnalysisScreen';
import { applyUci } from '../../src/ui/chess';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { recorder, renderUi } from './helpers';
import { App } from '../../src/App';
import { act } from '@testing-library/react';
import { vi } from 'vitest';
import { deferred } from '../lichess/helpers';

beforeEach(() => resetUiStores());

test('shows progress, stops and restarts only the reviewed game without replacing the board', async () => {
  const services = createDemoServices(), saved = await services.gameService.getReview('sample-1'), board = recorder();
  let analysisStatus: 'RUNNING' | 'CANCELLED' | 'PENDING' = 'RUNNING';
  services.gameService.getReview = async () => ({ ...saved, game: { ...saved.game, analysisStatus },
    ...(analysisStatus === 'RUNNING' ? { analysisProgress: { done: 3, total: 10 } } : {}) });
  services.gameService.cancelAnalysis = vi.fn(async () => { analysisStatus = 'CANCELLED'; });
  services.gameService.retryAnalysis = vi.fn(async () => { analysisStatus = 'PENDING'; });
  useNav.setState({ params: { gameId: saved.game.id } });
  renderUi(<AnalysisScreen />, { services, adapter: board.factory });
  await screen.findByText(/3 of 10 positions/i);
  fireEvent.click(screen.getByRole('button', { name: 'First move' }));
  await waitFor(() => expect(board.last()?.fen).toBe(saved.startingFen));
  fireEvent.click(screen.getByRole('button', { name: 'Stop analysis' }));
  expect(await screen.findByText(/analysis stopped/i)).toBeTruthy();
  expect(services.gameService.cancelAnalysis).toHaveBeenCalledExactlyOnceWith(saved.game.id);
  fireEvent.click(screen.getByRole('button', { name: 'Restart analysis' }));
  expect(await screen.findByText(/waiting to analyse/i)).toBeTruthy();
  expect(services.gameService.retryAnalysis).toHaveBeenCalledExactlyOnceWith(saved.game.id);
  expect(board.last()?.fen).toBe(saved.startingFen);
});

test('ignores an older analysis poll after the player stops the reviewed game', async () => {
  const services = createDemoServices(), stored = await services.gameService.getReview('sample-1');
  const running = { ...stored, game: { ...stored.game, analysisStatus: 'RUNNING' as const } };
  const stopped = { ...stored, game: { ...stored.game, analysisStatus: 'CANCELLED' as const } };
  const pending = deferred<typeof running>();
  services.gameService.getReview = vi.fn().mockResolvedValueOnce(running).mockImplementationOnce(() => pending.promise).mockResolvedValue(stopped);
  services.gameService.cancelAnalysis = vi.fn(async () => undefined);
  useNav.setState({ params: { gameId: stored.game.id } });
  vi.useFakeTimers();
  try {
    await act(async () => { renderUi(<AnalysisScreen />, { services }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(services.gameService.getReview).toHaveBeenCalledTimes(2);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop analysis' })); });
    expect(screen.getByText(/analysis stopped/i)).toBeTruthy();
    await act(async () => { pending.resolve(running); });
    expect(screen.getByText(/analysis stopped/i)).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

test('a close choice shows both moves without a mistake, critical move or practice link', async () => {
  const services = createDemoServices();
  const rv = await services.gameService.getReview('sample-1');
  const first = rv.moves[0]!;
  const factSheet = { ...rv.autopsies[0]!.output.factSheet, win_prob_drop: 1, error_tier: 'BEST' as const,
    played_move_san: 'e4', best_move_san: 'e4', alternative_moves_san: ['d4'], is_near_equal: true };
  rv.moves = [{ ...first, san: 'e4', tier: 'BEST', winProbDrop: 1 }, { ...rv.moves[1]!, tier: 'GOOD', isNearEqual: true, winProbDrop: 2 }];
  rv.game = { ...rv.game, playerColor: first.side, result: first.side === 'WHITE' ? '0-1' : '1-0' };
  rv.autopsies = [{ moveId: first.id, san: 'e4', ply: first.ply, output: { factSheet, rendered: render(factSheet) } }];
  services.gameService.getReview = async () => rv;
  useNav.setState({ params: { gameId: rv.game.id } });
  renderUi(<ReviewScreen />, { services });
  expect(await screen.findByText(/judgment call.*d4/i)).toBeTruthy();
  expect(screen.getByText(/e4 was the engine/i)).toBeTruthy();
  expect(screen.queryByText(/Biggest mistake|Practise your mistakes|Key moments|Why it's wrong/i)).toBeNull();
});

test('the three largest recorded mistake swings open their position on the review board', async () => {
  const s = createDemoServices();
  const rv = await s.gameService.getReview('sample-1');
  const model = rv.autopsies[0]!;
  rv.autopsies = rv.moves.slice(0, 4).map((m, i) => ({ ...model, moveId: m.id, ply: m.ply, san: m.san, output: { ...model.output, factSheet: { ...model.output.factSheet, win_prob_drop: [10, 40, 20, 30][i]! } } }));
  s.gameService.getReview = async () => rv;
  useNav.setState({ params: { gameId: rv.game.id } });
  const r = recorder();
  renderUi(<ReviewScreen />, { services: s, adapter: r.factory });
  const buttons = await screen.findAllByRole('button', { name: /^Critical move/ });
  expect(buttons).toHaveLength(3);
  fireEvent.click(buttons[0]!);
  await waitFor(() => expect(r.last().fen).toBe(rv.moves[1]!.fenBefore));
  expect(screen.getByText(/What was your plan here/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Last move' }));
  await waitFor(() => expect(r.last().fen).toBe(rv.moves.at(-1)!.fenAfter));
  fireEvent.click(buttons[0]!);
  await waitFor(() => expect(r.last().fen).toBe(rv.moves[1]!.fenBefore));
});

test('finished games open a dedicated board-first self-analysis page', async () => {
  const s = createDemoServices();
  useNav.setState({ route: 'review', params: { gameId: 'sample-1' } });
  renderUi(<App services={s} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Analyse yourself' }));
  expect(await screen.findByRole('heading', { name: 'Your analysis' })).toBeTruthy();
  // The heading also appears while the game is being read.
  expect(await screen.findByRole('button', { name: 'Show engine lines' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Back to review' })).toBeTruthy();
});

test('a saved reflection returns when the player reopens the review', async () => {
  const services = createDemoServices();
  useNav.setState({ params: { gameId: 'sample-1' } });
  const view = renderUi(<ReviewScreen />, { services });
  fireEvent.click(await screen.findByRole('button', { name: /^Critical move/ }));
  const entry = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'What was your plan here?' });
  fireEvent.change(entry, { target: { value: 'I was trying to defend f7.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
  expect(await screen.findByText('Note saved.')).toBeTruthy();
  view.unmount();

  renderUi(<ReviewScreen />, { services });
  fireEvent.click(await screen.findByRole('button', { name: /^Critical move/ }));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'What was your plan here?' }).value).toBe('I was trying to defend f7.');
});

test('review only opens mistake practice after the game has playable journal entries', async () => {
  const services = createDemoServices();
  const review = await services.gameService.getReview('sample-1');
  services.gameService.getReview = async () => ({ ...review, mistakesReady: false });
  useNav.setState({ params: { gameId: 'sample-1' } });
  renderUi(<ReviewScreen />, { services });
  await screen.findByText('Key moments');
  expect(screen.queryByRole('button', { name: 'Practise your mistakes' })).toBeNull();
});

test('the analysis coach runs legal board commands through the reviewed-game context', async () => {
  const s = createDemoServices();
  const review = await s.gameService.getReview('sample-1');
  const reply = vi.fn(s.gameService.analysePosition);
  s.gameService.analysePosition = reply;
  useNav.setState({ params: { gameId: review.game.id } });
  const board = recorder();
  renderUi(<AnalysisScreen />, { services: s, adapter: board.factory });
  fireEvent.click(await screen.findByText('Coach this position', { exact: true }));
  const entry = screen.getByRole('textbox', { name: 'Board command' });
  const send = (text: string) => {
    fireEvent.change(entry, { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Run command' }));
  };
  send('First move');
  await waitFor(() => expect(board.configs.at(-1)?.fen).toBe(review.startingFen));
  send('Play e5');
  expect((await screen.findByRole('alert')).textContent).toContain('That move is not legal here.');
  send('Play e4');
  const variation = applyUci(review.startingFen, 'e2e4')!;
  await waitFor(() => expect(board.configs.at(-1)?.fen).toBe(variation.fen));
  send('Analyse this position');
  await waitFor(() => expect(reply).toHaveBeenCalledWith(variation.fen, { gameId: review.game.id, fromPly: 0, variation: ['e2e4'] }));
});

test('analysis polling keeps the explored board position when metadata arrives', async () => {
  const s = createDemoServices(), rv = await s.gameService.getReview('sample-1');
  let first = true;
  s.gameService.getReview = vi.fn(async () => { const pending = first; first = false; return { ...rv,game: { ...rv.game,analysisStatus: pending ? 'RUNNING' as const : 'DONE' as const },moves: rv.moves.map((m) => ({ ...m })) }; });
  useNav.setState({ params: { gameId: rv.game.id } });
  const r = recorder(); vi.useFakeTimers();
  try {
    await act(async () => { renderUi(<ReviewScreen />, { services: s,adapter: r.factory }); });
    const critical = screen.queryAllByRole('button', { name: /^Critical move/ });
    if (critical[0]) fireEvent.click(critical[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Last move' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
  }
  finally { vi.useRealTimers(); }
  expect(r.last().fen).toBe(rv.moves.at(-1)!.fenAfter);
  expect(s.gameService.getReview).toHaveBeenCalledTimes(2);
});

test('failed game analysis has a real retry action with its error visible', async () => {
  const s = createDemoServices(), rv = await s.gameService.getReview('sample-1');
  s.gameService.getReview = async () => ({ ...rv,game: { ...rv.game,analysisStatus: 'FAILED' } });
  s.gameService.retryAnalysis = vi.fn(async () => { throw new Error('Try again when the engine is ready.'); });
  useNav.setState({ params: { gameId: rv.game.id } });
  renderUi(<ReviewScreen />, { services: s });
  fireEvent.click(await screen.findByRole('button', { name: 'Retry analysis' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(s.gameService.retryAnalysis).toHaveBeenCalledWith(rv.game.id);
  expect(screen.getByText('Try again when the engine is ready.')).toBeTruthy();
});

test('saving analysis includes kept lines and the current variation after returning to the main board', async () => {
  const s = createDemoServices(), board = recorder();
  const createStudy = vi.fn(async () => ({id:'study'}));
  s.study = {createStudy} as unknown as NonNullable<typeof s.study>;
  useNav.setState({params:{gameId:'sample-1'}});
  renderUi(<AnalysisScreen />, { services:s, adapter:board.factory });
  fireEvent.click(await screen.findByRole('button',{name:'First move'}));
  await act(async () => board.last().movable!.events!.after!('d2','d4',{} as never));
  fireEvent.click(screen.getByText('Your lines'));
  fireEvent.click(screen.getByText('Keep this line on the board'));
  fireEvent.click(screen.getByText('Back to game line'));
  await act(async () => board.last().movable!.events!.after!('c2','c4',{} as never));
  fireEvent.click(screen.getByText('Save and compare'));
  fireEvent.click(screen.getByText('Save this analysis'));
  await waitFor(() => expect(createStudy).toHaveBeenCalledWith(expect.objectContaining({
    gameId:'sample-1', branches:[{fromPly:0,moves:['d2d4']},{fromPly:0,moves:['c2c4']}],
  })));
});
