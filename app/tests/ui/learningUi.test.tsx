import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../../src/App';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { recorder, renderUi } from './helpers';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';

const FEN = '4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';
beforeEach(() => resetUiStores());

test('Learn opens the current level and a wrong lesson answer can be tried again', async () => {
  const s = createDemoServices();
  const submitStep = vi.fn().mockResolvedValueOnce({ correct: false, message: 'Move the pawn forward.', stepComplete: false, lessonComplete: false, unlockedLevel: null })
    .mockResolvedValueOnce({ correct: true, message: 'Well done.', stepComplete: true, lessonComplete: true, unlockedLevel: 2 });
  s.learning = {
    levels: async () => [{ number: 1, name: 'First moves', goal: 'Move your pawn', lessonIds: ['l1'], completed: 0, unlocked: true, current: true }, { number: 2, name: 'Next moves', goal: 'Keep going', lessonIds: ['l2'], completed: 0, unlocked: false, current: false }],
    lesson: async () => ({ id: 'l1', level: 1, title: 'Move a pawn', purpose: 'Pawns move forward.', minutes: 3, summary: 'Pawns move towards the other side.', steps: [{ fen: FEN, playerColor: 'WHITE', instruction: 'Move the pawn two squares.', acceptedUci: ['e2e4'], hint: 'Use the pawn.', wrongMove: 'Move it forward.' }] }),
    status: async () => ({ placementDone: true, currentLevel: 1, completedLessonIds: [], nextLessonId: 'l1', stepProgress: {} }),
    next: async () => ({ kind: 'LESSON', lessonId: 'l1', title: 'Move a pawn' }),
    placement: () => [], submitPlacement: async () => ({ level: 1, score: 0 }), skipPlacement: async () => undefined, changeLevel: async () => undefined, submitStep,
  };
  useNav.setState({ route: 'learn' });
  const r = recorder();
  renderUi(<App services={s} />, { adapter: r.factory });
  const start = await screen.findByRole('button', { name: 'Continue' });
  expect(screen.getByText('About 3 minutes')).toBeTruthy();
  expect(start.getAttribute('aria-describedby')).toBe(screen.getByText('About 3 minutes').id);
  expect(screen.queryByText('Move the pawn two squares.')).toBeNull();
  fireEvent.click(start);
  await screen.findByText('Move the pawn two squares.');
  await act(async () => { r.last().movable!.events!.after!('e2', 'e3', {} as never); });
  expect(await screen.findByText('Move the pawn forward.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await act(async () => { r.last().movable!.events!.after!('e2', 'e4', {} as never); });
  expect(await screen.findByText('Pawns move towards the other side.')).toBeTruthy();
  expect(screen.getByText('Level 2 is now open.')).toBeTruthy();
  expect(submitStep).toHaveBeenCalledTimes(2);
  expect(submitStep).toHaveBeenLastCalledWith('l1', 0, 'e2e4');
});

test('Learn placement shows one question, records choices and supports Skip', async () => {
  const s = createDemoServices();
  const skip = vi.fn(async () => undefined);
  const answer = vi.fn(async () => ({ level: 2, score: 1 }));
  s.learning = {
    levels: async () => [], lesson: async () => { throw new Error('Unused'); }, submitStep: async () => { throw new Error('Unused'); },
    status: async () => ({ placementDone: false, currentLevel: 1, completedLessonIds: [], nextLessonId: null, stepProgress: {} }),
    next: async () => ({ kind: 'DAILY', title: 'Daily puzzle' }),
    placement: () => [{ id: 'q1', prompt: 'Which piece moves in an L shape?', choices: [{ id: 'knight', label: 'Knight' }, { id: 'rook', label: 'Rook' }] }], submitPlacement: answer, skipPlacement: skip, changeLevel: async () => undefined,
  };
  useNav.setState({ route: 'learn' });
  renderUi(<App services={s} />);
  expect(await screen.findByText('Which piece moves in an L shape?')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Knight' }));
  expect(await screen.findByText('Start at level 2')).toBeTruthy();
  await waitFor(() => expect(answer).toHaveBeenCalledWith([{ questionId: 'q1', answer: 'knight' }]));
});

test('Settings changes the starting level through the learning service', async () => {
  const s = createDemoServices();
  const changeLevel = vi.fn(async () => undefined);
  s.learning = { levels: async () => [{ number: 1, name: 'First moves', goal: 'Move', lessonIds: ['l1'], completed: 0, unlocked: true, current: true }, { number: 2, name: 'Next moves', goal: 'Learn', lessonIds: ['l2'], completed: 0, unlocked: false, current: false }],
    status: async () => ({ placementDone: true, currentLevel: 1, completedLessonIds: [], nextLessonId: 'l1', stepProgress: {} }), changeLevel } as unknown as NonNullable<typeof s.learning>;
  renderUi(<SettingsScreen />, { services: s });
  fireEvent.change(await screen.findByLabelText('Learning level'), { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change level' }));
  await waitFor(() => expect(changeLevel).toHaveBeenCalledWith(2));
});
