import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { AnalysisScreen } from '../../src/screens/Review/AnalysisScreen';
import { ResearchScreen } from '../../src/screens/Research/ResearchScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import type { AppServices } from '../../src/ui/services';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { recorder, renderUi } from './helpers';

const BLACK_TURN = '5k2/8/8/8/1b6/2R5/8/4K3 b - - 0 1';
const WHITE_TURN = BLACK_TURN.replace(' b ', ' w ');
const TIME = '2026-12-12T00:00:00.000Z';
const CAPTURE = { uci: 'b4c3', san: 'Bxc3+', capture: { role: 'rook' as const, square: 'c3' }, check: 'CHECK' as const };
const THREATS = { turn: 'BLACK' as const, defender: 'WHITE' as const, attacker: 'BLACK' as const, basis: 'TURN' as const, moves: [CAPTURE] };

beforeEach(() => resetUiStores());

it('toggles threats on a completed analysis board and clears them when fair play locks', async () => {
  const services = createDemoServices();
  const saved = await services.gameService.getReview('sample-1');
  services.gameService.getReview = async () => ({ ...saved, startingFen: BLACK_TURN, moves: [], game: { ...saved.game, playerColor: 'WHITE' } });
  services.positionThreats = vi.fn(async () => THREATS);
  const board = recorder();
  useNav.getState().go('analysis', { gameId: saved.game.id });
  renderUi(<AnalysisScreen />, { services, adapter: board.factory });
  const toggle = await screen.findByRole('button', { name: 'Show opponent threats' });
  await waitFor(() => expect(board.last()?.drawable?.autoShapes).toEqual([]));
  fireEvent.click(toggle);
  expect(await screen.findByText(/captures the rook on c3 and checks the White king/i)).toBeTruthy();
  expect(services.positionThreats).toHaveBeenCalledWith({ kind: 'REVIEW', fen: BLACK_TURN, context: { gameId: saved.game.id, fromPly: 0 } });
  await waitFor(() => expect(board.last().drawable?.autoShapes).toContainEqual({ orig: 'b4', dest: 'c3', brush: 'yellow' }));
  act(() => useNav.getState().setLocked(true));
  expect(screen.queryByRole('button', { name: /opponent threats/i })).toBeNull();
  expect(screen.queryByText(/captures the rook on c3/i)).toBeNull();
  await waitFor(() => expect(board.last().drawable?.autoShapes).toEqual([]));
});

it('does not release delayed threats after switching board positions and turns off on request', async () => {
  const services = createDemoServices();
  const saved = await services.gameService.getReview('sample-1');
  let release!: (report: typeof THREATS) => void;
  const pending = new Promise<typeof THREATS>((resolve) => { release = resolve; });
  services.positionThreats = vi.fn<NonNullable<AppServices['positionThreats']>>()
    .mockImplementationOnce(async () => pending).mockResolvedValue({ ...THREATS, moves: [] });
  const board = recorder();
  useNav.getState().go('analysis', { gameId: saved.game.id });
  renderUi(<AnalysisScreen />, { services, adapter: board.factory });
  fireEvent.click(await screen.findByRole('button', { name: 'Show opponent threats' }));
  await waitFor(() => expect(services.positionThreats).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'First move' }));
  await screen.findByText(/No immediate legal captures or checks/i);
  await act(async () => release(THREATS));
  expect(screen.queryByText(/captures the rook on c3/i)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Hide opponent threats' }));
  expect(screen.queryByText(/No immediate legal captures or checks/i)).toBeNull();
});

it('uses the saved node and leaves existing saved marks and legal move dispatch alone', async () => {
  const services = createDemoServices();
  const mark = { orig: 'e1', brush: 'green' as const };
  const node = { id: 'n', studyId: 's', parentId: null, uci: null, san: null, fen: WHITE_TURN, comment: '', evaluations: [], marks: [mark] };
  const addMove = vi.fn(async () => ({ ...node, id: 'child', parentId: node.id, uci: 'c3c4', san: 'Rc4', fen: '5k2/8/8/8/1bR5/8/8/4K3 b - - 1 1' }));
  const saveMarks = vi.fn(async () => undefined);
  services.study = {
    tree: async () => ({ study: { id: 's', title: 'Saved threat study', rootFen: WHITE_TURN, sourceGameId: null, createdAt: TIME, updatedAt: TIME }, nodes: [node] }),
    analysisSettings: async () => ({ depth: 16, movetimeMs: 2000, multiPv: 3, strengthElo: null }),
    sources: () => [], addMove, saveMarks,
  } as unknown as NonNullable<AppServices['study']>;
  services.positionThreats = vi.fn<NonNullable<AppServices['positionThreats']>>(async () => ({ ...THREATS, turn: 'WHITE', basis: 'IF_PASS' }));
  useNav.getState().go('research', { studyId: 's' });
  const board = recorder();
  renderUi(<ResearchScreen />, { services, adapter: board.factory });
  fireEvent.click(await screen.findByRole('button', { name: 'Show opponent threats' }));
  expect(await screen.findByText(/If White could pass/i)).toBeTruthy();
  expect(services.positionThreats).toHaveBeenCalledWith({ kind: 'STUDY', studyId: 's', nodeId: 'n' });
  await waitFor(() => expect(board.last().drawable?.shapes).toContainEqual(mark));
  await waitFor(() => expect(board.last().drawable?.autoShapes).toContainEqual({ orig: 'b4', dest: 'c3', brush: 'yellow' }));
  expect(saveMarks).not.toHaveBeenCalled();
  expect(addMove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Hide opponent threats' }));
  await waitFor(() => expect(board.last().drawable?.autoShapes).toEqual([]));
  await waitFor(() => expect(board.last().drawable?.shapes).toContainEqual(mark));
  fireEvent.click(screen.getByRole('button', { name: 'Show opponent threats' }));
  await screen.findByText(/If White could pass/i);
  act(() => board.last().movable!.events!.after!('c3', 'c4', { premove: false }));
  await waitFor(() => expect(addMove).toHaveBeenCalledExactlyOnceWith('s', 'n', 'c3c4'));
});

it('never exposes the toggle for an unfinished game, including a directly opened Analysis route', async () => {
  const services = createDemoServices();
  const saved = await services.gameService.getReview('sample-1');
  services.gameService.getReview = async () => ({ ...saved, game: { ...saved.game, status: 'ACTIVE' } });
  services.positionThreats = vi.fn(async () => THREATS);
  useNav.getState().go('analysis', { gameId: saved.game.id });
  renderUi(<AnalysisScreen />, { services });
  await screen.findByText(/Review opens when the game ends/);
  expect(screen.queryByRole('button', { name: /opponent threats/i })).toBeNull();
  expect(services.positionThreats).not.toHaveBeenCalled();
});
