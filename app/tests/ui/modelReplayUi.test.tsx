import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MiddlegameScreen } from '../../src/screens/Middlegame/MiddlegameScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { START_FEN } from '../../src/ui/chess';
import { playUci } from '../../src/domain/drawRules';
import type { MiddlegameExercise, TrainingServices } from '../../src/ui/services';
import { recorder, renderUi } from './helpers';

beforeEach(() => { resetUiStores(); useNav.getState().go('middlegame', { tab: 'solitaire', exerciseId: 'first' }); });

it('reveals independent assessments, steps the recorded board, and advances to the next exact model checkpoint', async () => {
  const services = createDemoServices(), board = recorder();
  const after = playUci(START_FEN, 'e2e4');
  const first: MiddlegameExercise = { id: 'first', kind: 'SOLITAIRE', title: 'Answer key e4', prompt: 'Answer key e4', fen: START_FEN, playerColor: 'WHITE',
    model: { gameId: 'game', gameTitle: 'Engine self-play excerpt', moveNumber: 15, checkpoint: 1, checkpoints: 2,
      planChoices: [{ id: 'centre', label: 'Play for the centre' }, { id: 'wing', label: 'Play for the wing' }] } };
  const next: MiddlegameExercise = { ...first, id: 'next', fen: after, playerColor: 'BLACK', model: { ...first.model!, checkpoint: 2, moveNumber: 15 } };
  services.training.middlegame.list = vi.fn<TrainingServices['middlegame']['list']>(async (_kind, _pillar, filter) => filter?.exerciseId === 'next' ? [next] : [first]);
  const submit = vi.fn<TrainingServices['middlegame']['submit']>(async () => ({ correct: true,
    expectedSan: 'e4', explanation: 'Reference', solutionSan: ['e4'], modelAssessment: {
      move: 'ENGINE_NEAR_EQUAL', planMatched: true, referencePlan: 'Play for the centre', evidence: ['After e4 the pawn has moved.'],
      recorded: { status: 'DIFFERENT', san: 'e4' }, nextExerciseId: 'next', replay: [{ san: 'e4', uci: 'e2e4', fen: after }],
    } })).mockRejectedValueOnce(new Error('Finish the live game first.'));
  services.training.middlegame.submit = submit;
  renderUi(<MiddlegameScreen />, { services, adapter: board.factory });

  await screen.findByRole('heading', { name: 'Engine self-play excerpt' });
  expect(screen.queryByText('Answer key e4')).toBeNull();
  await waitFor(() => expect(board.last()?.fen).toBe(START_FEN));
  expect(board.last().movable?.color).toBeUndefined();
  fireEvent.click(screen.getByRole('radio', { name: 'Play for the centre' }));
  await act(async () => board.last().movable!.events!.after!('d2', 'd4', {} as never));
  expect(submit).toHaveBeenCalledExactlyOnceWith('first', expect.objectContaining({ uciLine: ['d2d4'], planChoiceId: 'centre', receiptId: expect.any(String) }));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry answer' }));
  expect(await screen.findByText(/almost as good as the best move/i)).toBeTruthy();
  expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
  expect(screen.getByText(/You found the plan/i)).toBeTruthy();
  expect(screen.getByText(/The recorded move was e4. Your move differed/i)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Replay to next position' }));
  expect(board.last().fen).toBe(after);
  fireEvent.click(screen.getByRole('button', { name: 'Next model position' }));
  expect(await screen.findByText(/Position 2 of 2/i)).toBeTruthy();
  // The checkpoint heading renders before the board adapter applies its new orientation.
  await waitFor(() => expect(board.last().orientation).toBe('black'));
  expect(services.training.middlegame.list).toHaveBeenLastCalledWith('SOLITAIRE', undefined, { exerciseId: 'next' });
});
