import { act, fireEvent, screen, within } from '@testing-library/react';
import { PlanScreen } from '../../src/screens/Plan/PlanScreen';
import { ProgressScreen } from '../../src/screens/Progress/ProgressScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import type { AppServices, ArsenalSummary, EndgamePosition, SessionStep } from '../../src/ui/services';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { renderUi } from './helpers';

beforeEach(() => resetUiStores());

test.each([
  [{ kind: 'WARMUP', title: 'Round practice', target: 'tactics', targetTab: 'woodpecker', targetCount: 3 }, 'woodpecker'],
  [{ kind: 'WARMUP', title: 'Tactics warm-up', target: 'tactics', targetCount: 5 }, 'warmup'],
  [{ kind: 'FOCUS', title: 'Light opening review', target: 'openings', targetCount: 2 }, 'srs'],
] satisfies Array<[Omit<SessionStep, 'done' | 'minutes'>, string]>)('opens the precise Plan destination for $title without completing it', async (step, tab) => {
  const services = createDemoServices();
  const complete = vi.spyOn(services.plans, 'completeStep');
  vi.spyOn(services.plans, 'today').mockResolvedValue({ date: '2026-12-12', focus: 'Openings', restDay: false,
    steps: [{ ...step, minutes: 15, done: false }] });
  useNav.getState().go('plan');
  renderUi(<PlanScreen />, { services });
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(step.title, 'i') }));
  expect(useNav.getState()).toMatchObject({ route: step.target,
    params: { from: 'plan', step: step.kind, tab, targetCount: String(step.targetCount) } });
  expect(complete).not.toHaveBeenCalled();
});

const repertoire: ArsenalSummary[] = [
  { id: 'one', name: 'First', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY', lineCount: 4, dueCount: 2, version: 1, retentionPct: 80 },
  { id: 'two', name: 'Second', color: 'BLACK', coverage: 'BLACK_VS_E4', arsenalType: 'CLASSICAL_PRIMARY', lineCount: 3, dueCount: 1, version: 1, retentionPct: null },
];
const ending: EndgamePosition = { id: 'queen', title: 'Queen against king', goal: 'WIN', fen: '4k3/8/8/8/8/8/8/3QK3 w - - 0 1',
  playerColor: 'WHITE', verification: 'TABLEBASE', pieces: 3, mastery: { cleanCompletions: 3, required: 3, mastered: true } };

function progressServices() {
  const services = createDemoServices();
  const levels = vi.fn<NonNullable<AppServices['learning']>['levels']>().mockResolvedValue([
    { number: 1, name: 'One', goal: 'First steps', lessonIds: ['one', 'two', 'three'], completed: 2, current: true, unlocked: true },
    { number: 2, name: 'Two', goal: 'Next steps', lessonIds: ['four', 'five', 'six'], completed: 1, current: false, unlocked: true },
  ]);
  const themes = vi.fn<NonNullable<AppServices['practice']>['themes']>().mockResolvedValue([
    { theme: 'fork', name: 'Fork', total: 8, done: 2, rating: null, ratedAttempts: 0 },
    { theme: 'pin', name: 'Pin', total: 7, done: 3, rating: null, ratedAttempts: 0 },
  ]);
  Object.assign(services, { learning: { levels }, practice: { themes, rating: async () => 1200, weaknesses: async () => [] } });
  vi.spyOn(services.training.endgames, 'curriculum').mockResolvedValue([
    ending, { ...ending, id: 'rook', mastery: { cleanCompletions: 2, required: 3, mastered: false } },
    { ...ending, id: 'untracked', mastery: undefined },
  ]);
  const list = vi.spyOn(services.training.repertoire, 'list').mockResolvedValue(repertoire);
  return { services, levels, list };
}

async function openDetails() {
  const details = (await screen.findByText('More details', { selector: 'summary' })).closest('details')!;
  await act(async () => {
    details.open = true;
    fireEvent(details, new Event('toggle'));
  });
  return within(details);
}

test('shows measured lesson, puzzle, opening and endgame progress inside More details', async () => {
  const { services, levels } = progressServices();
  renderUi(<ProgressScreen />, { services });
  expect(levels).not.toHaveBeenCalled();
  const details = await openDetails();
  expect(await details.findByText('3 of 6 complete')).toBeTruthy();
  expect(details.getByText('5 of 15 solved')).toBeTruthy();
  expect(details.getByText('7 lines saved · 3 reviews due across your sets')).toBeTruthy();
  expect(details.getByText('1 of 2 mastered')).toBeTruthy();
});

test('shows the other saved totals when opening progress cannot load and retries it', async () => {
  const { services, list } = progressServices();
  list.mockRejectedValueOnce(new Error('opening records unavailable'));
  renderUi(<ProgressScreen />, { services });
  const details = await openDetails();
  const openings = (await details.findByText('Openings')).closest('li')!;
  expect(within(openings).getByText('Could not load progress.')).toBeTruthy();
  expect(details.getByText('3 of 6 complete')).toBeTruthy();
  expect(details.getByText('1 of 2 mastered')).toBeTruthy();
  fireEvent.click(details.getByRole('button', { name: 'Retry training progress' }));
  expect(await details.findByText('7 lines saved · 3 reviews due across your sets')).toBeTruthy();
});

test('saving a tournament refreshes both schedule cards after a failed first load', async () => {
  const services = createDemoServices();
  vi.spyOn(services.plans, 'today').mockRejectedValueOnce(new Error('first load failed'))
    .mockResolvedValue({ date: '2026-12-02', restDay: true, focus: 'Rest', steps: [] });
  vi.spyOn(services.plans, 'week').mockResolvedValueOnce({ days: [], weights: {} })
    .mockResolvedValue({ days: [{ date: '2026-12-02', label: 'Wed', focus: 'Rest', minutes: 0, done: false }], weights: {} });
  renderUi(<PlanScreen />, { services });
  await screen.findByText('first load failed');
  fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'Open' } });
  fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-12-03' } });
  fireEvent.click(screen.getByRole('button', { name: 'Set' }));
  await screen.findByText('Rest day. Light review only.');
  await screen.findByText('Wed');
  expect(screen.queryByText('first load failed')).toBeNull();
});

test('a failed tournament refresh hides old actions until a successful retry', async () => {
  const services = createDemoServices();
  vi.spyOn(services.plans, 'today').mockResolvedValueOnce({
    date: '2026-12-02', restDay: false, focus: 'Openings',
    steps: [{ kind: 'FOCUS', title: 'Old focus', target: 'openings', minutes: 10, done: false }],
  }).mockRejectedValueOnce(new Error('refresh failed'))
    .mockResolvedValue({ date: '2026-12-02', restDay: true, focus: 'Rest', steps: [] });
  renderUi(<PlanScreen />, { services });
  await screen.findByText('Old focus');
  fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'Open' } });
  fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-12-03' } });
  fireEvent.click(screen.getByRole('button', { name: 'Set' }));
  await screen.findByText('refresh failed');
  expect(screen.queryByText('Old focus')).toBeNull();
  expect(screen.queryByText('Mark done')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry session' }));
  await screen.findByText('Rest day. Light review only.');
  expect(screen.queryByText('refresh failed')).toBeNull();
});
