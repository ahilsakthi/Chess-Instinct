import { act,fireEvent,screen,waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { OpeningsScreen } from '../../src/screens/Openings/OpeningsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores,useNav } from '../../src/ui/stores';
import { recorder,renderUi } from './helpers';
import { START_FEN } from '../../src/ui/chess';
import { playUci } from '../../src/domain/drawRules';
import type { ScoutingDrill } from '../../src/ui/services';

beforeEach(() => resetUiStores());
test('F065 new opening moves are demonstrated and saved without claiming recall credit',async () => {
  const s = createDemoServices(), r = recorder();
  s.training.srs.buildSession = async () => ({ cards: [{ nodeId: 'new',arsenalId: 'a',fen: START_FEN,playerColor: 'WHITE',moveNumber: 1,firstTime: true,expectedUci: 'e2e4',expectedSan: 'e4',briefing: 'Put a pawn in the centre.' }],shockPct: 0 });
  s.training.srs.review = vi.fn(async () => ({ correct: true,expectedSan: 'e4',requeued: false }));
  s.plans.completeStep = vi.fn(s.plans.completeStep);
  useNav.setState({ params: { tab: 'srs' } }); renderUi(<OpeningsScreen />, { services: s,adapter: r.factory });
  fireEvent.click(await screen.findByRole('button',{ name: 'Show move' }));
  expect(r.last().fen).toBe(playUci(START_FEN,'e2e4'));
  expect(s.training.srs.review).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{ name: 'Continue' }));
  await waitFor(() => expect(s.training.srs.review).toHaveBeenCalledWith('new','e2e4'));
  expect(await screen.findByText('1 new move learned. It will come back for recall.')).toBeTruthy();
  expect(s.plans.completeStep).not.toHaveBeenCalled();
});
test('F173 starts a real persisted prep line, auto-plays the opponent lead and handles a clock plan',async () => {
  const s = createDemoServices(), r = recorder();
  s.training.scouting.buildDossier = async () => ({ id: 'd',opponentName: 'Sam',summary: ['Saved games.'],drillCount: 2,minutes: 5 });
  s.training.scouting.startDrills = vi.fn(async (): Promise<ScoutingDrill[]> => [{ kind: 'EXPECTED_LINE',playerColor: 'BLACK',fen: START_FEN,sanLine: ['e4','e5','Nf3'],uciLine: ['e2e4','e7e5','g1f3'],minutes: 3,note: 'Follow this recorded opening.' },{ kind: 'CLOCK_PLAN',playerColor: null,fen: null,sanLine: [],uciLine: [],minutes: 2,note: 'Keep time for the ending.' }]);
  useNav.setState({ params: { tab: 'scouting' } }); renderUi(<OpeningsScreen />, { services: s,adapter: r.factory });
  fireEvent.change(screen.getByLabelText('Opponent name'),{ target: { value: 'Sam' } });
  fireEvent.change(screen.getByLabelText('…or paste their games (PGN)'),{ target: { value: '1. e4 e5 2. Nf3' } });
  fireEvent.click(screen.getByRole('button',{ name: 'Build prep' }));
  fireEvent.click(await screen.findByRole('button',{ name: 'Start prep drills' }));
  await screen.findByText('These moves come from the saved opponent games.');
  // The prompt renders before the board adapter has necessarily mounted.
  await waitFor(() => expect(r.last()?.fen).toBe(playUci(START_FEN,'e2e4')));
  await act(async () => { r.last().movable!.events!.after!('e7','e5',{} as never); });
  expect(await screen.findByText('That follows the saved prep line.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{ name: 'Next prep item' }));
  expect(await screen.findByText('Keep time for the ending.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{ name: 'Reviewed this plan' }));
  expect(await screen.findByText('Prep finished')).toBeTruthy();
  expect(s.training.scouting.startDrills).toHaveBeenCalledWith('d');
});
test('F071 a retention line launches only that saved path',async () => {
  const s = createDemoServices(), a = (await s.training.repertoire.list())[0]!;
  s.training.repertoire.lines = vi.fn(async () => [{ lineId: 'leaf',sanLine: ['e4','e5'],retentionPct: 40,reviews: 5 }]);
  s.training.srs.buildSession = vi.fn(async () => ({ cards: [],shockPct: 0 }));
  useNav.setState({ params: { tab: 'arsenals' } }); renderUi(<OpeningsScreen />, { services: s });
  fireEvent.click(await screen.findByText(`Lines in ${a.name}`,{ exact: true }));
  fireEvent.click(await screen.findByRole('button',{ name: 'Practise line e4 e5' }));
  await waitFor(() => expect(s.training.srs.buildSession).toHaveBeenCalledWith({ repertoireId: a.id,lineIds: ['leaf'] }));
});

test('opening import retains rejected moves and clears only a successful entry', async () => {
  const s = createDemoServices();
  const set = (await s.training.repertoire.list())[0]!;
  vi.spyOn(s.training.repertoire, 'importPgn').mockRejectedValueOnce(new Error('Illegal move'))
    .mockRejectedValueOnce(new Error('Already saved')).mockResolvedValueOnce(set);
  useNav.setState({ params: { tab: 'arsenals' } });
  renderUi(<OpeningsScreen />, { services: s });
  const moves = await screen.findByLabelText('Moves (PGN text)') as HTMLTextAreaElement;
  const add = screen.getByRole('button', { name: 'Add lines' });
  for (const [value, message] of [['1. e5', 'Illegal move'], ['1. e4 e5', 'Already saved']] as const) {
    fireEvent.change(moves, { target: { value } });
    fireEvent.click(add);
    await screen.findByText(message);
    expect(moves.value).toBe(value);
    expect(screen.queryByText(/^Added\./)).toBeNull();
  }
  fireEvent.change(moves, { target: { value: '1. d4 d5' } });
  fireEvent.click(add);
  await screen.findByText(/^Added\./);
  expect(moves.value).toBe('');
});
