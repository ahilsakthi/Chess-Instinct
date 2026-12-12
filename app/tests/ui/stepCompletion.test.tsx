// PM-08 (sponsor decision): "only count a plan step once the step is finished".
// The Today button opens the work and ticks nothing; the screen that does the work ticks the step when it is finished.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../../src/App';
import { LiveGame } from '../../src/screens/Play/LiveGame';
import { TacticsScreen } from '../../src/screens/Tactics/TacticsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import type { AppServices, Puzzle, SessionStepKind } from '../../src/ui/services';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { useStepCompletion } from '../../src/ui/useStepCompletion';
import { liveGame, recorder, renderUi } from './helpers';

beforeEach(() => resetUiStores());
afterEach(() => cleanup());

function boot(services: AppServices) {
  render(<App services={services} />);
  return {
    tab: (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name })),
    tap: async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name })),
  };
}

async function calibrated() {
  const s = createDemoServices();
  await s.training.calibration.complete();
  return s;
}

describe('Today button opens the work and ticks nothing', () => {
  it('tap Today four times without doing anything: no step is marked, the status line stays at 0', async () => {
    const s = await calibrated();
    const complete = vi.spyOn(s.plans, 'completeStep');
    const ui = boot(s);
    for (let i = 0; i < 2; i++) {
      fireEvent.click((await screen.findAllByRole('button', { name: 'Start' }))[0]!);
      await screen.findByRole('heading', { level: 1, name: 'Puzzles' });
      expect(useNav.getState().params).toMatchObject({ from: 'today', step: 'WARMUP' });
      ui.tab('Today');
    }
    expect((await screen.findAllByRole('button', { name: 'Start' })).length).toBe(4);
    expect(complete).not.toHaveBeenCalled();
    expect((await s.plans.today()).steps.some((x) => x.done)).toBe(false);
  });

  it('the optional level check offer opens the level check, no step param, nothing ticked', async () => {
    const s = createDemoServices();
    const complete = vi.spyOn(s.plans, 'completeStep');
    boot(s);
    fireEvent.click(await within(await screen.findByText(/New here\? A 15-minute check/).then((e) => e.closest('p')!)).findByRole('button', { name: 'Start check' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Level check' })).toBeTruthy();
    expect(useNav.getState().params.step).toBeUndefined();
    expect(complete).not.toHaveBeenCalled();
  });

  it('rest day path is unchanged: Light practice opens puzzles, no step param, nothing ticked', async () => {
    const s = await calibrated();
    vi.spyOn(s.plans, 'today').mockResolvedValue({ date: '2026-11-22', steps: [], focus: 'Rest', restDay: true });
    const complete = vi.spyOn(s.plans, 'completeStep');
    const ui = boot(s);
    expect(await screen.findByText(/Rest day/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /practise a little/i }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Puzzles' })).toBeTruthy();
    expect(useNav.getState().params.step).toBeUndefined();
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('useStepCompletion: one rule for every screen', () => {
  function Probe({ run }: { run(f: ReturnType<typeof useStepCompletion>): void }) {
    run(useStepCompletion());
    return null;
  }
  async function finishWith(s: AppServices, kinds: SessionStepKind | SessionStepKind[], opts?: Parameters<ReturnType<typeof useStepCompletion>>[1]) {
    let f!: ReturnType<typeof useStepCompletion>;
    renderUi(<Probe run={(x) => { f = x; }} />, { services: s });
    return f(kinds, opts);
  }

  it('ticks the step once; finishing again is a no-op (idempotent)', async () => {
    const s = createDemoServices();
    const complete = vi.spyOn(s.plans, 'completeStep');
    expect(await finishWith(s, 'WARMUP')).toBe('WARMUP');
    expect(await finishWith(s, 'WARMUP')).toBeNull();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('concurrent finishes tick once', async () => {
    const s = createDemoServices();
    const complete = vi.spyOn(s.plans, 'completeStep');
    let f!: ReturnType<typeof useStepCompletion>;
    renderUi(<Probe run={(x) => { f = x; }} />, { services: s });
    await Promise.all([f('REVIEW'), f('REVIEW')]);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('a FOCUS step is ticked only by the screen the plan points at', async () => {
    const s = createDemoServices(); // demo focus step points at Openings
    const complete = vi.spyOn(s.plans, 'completeStep');
    expect(await finishWith(s, 'FOCUS', { target: 'endgames' })).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    expect(await finishWith(s, 'FOCUS', { target: 'openings' })).toBe('FOCUS');
  });

  it('never ticks on a rest day, and a failed save is swallowed (the Plan screen Done button still works)', async () => {
    const s = createDemoServices();
    const today = vi.spyOn(s.plans, 'today').mockResolvedValue({ date: 'd', steps: [{ kind: 'WARMUP', title: 'x', minutes: 1, done: false, target: 'tactics' }], focus: 'Rest', restDay: true });
    const complete = vi.spyOn(s.plans, 'completeStep');
    expect(await finishWith(s, 'WARMUP')).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    today.mockRestore();
    complete.mockRejectedValueOnce(new Error('disk full'));
    expect(await finishWith(s, 'WARMUP')).toBeNull();
    expect((await s.plans.today()).steps.find((x) => x.kind === 'WARMUP')!.done).toBe(false);
  });
});

describe('finishing the work ticks the right step', () => {
  const PZ = '2r3k1/5ppp/8/8/8/8/3R1PPP/3R2K1 w - - 1 2';
  const puzzle = (id: string): Puzzle => ({ id, fen: PZ, playerColor: 'WHITE', rating: 1000, themes: ['mateIn1'] } as unknown as Puzzle);

  it('Warm-up: four answered puzzles tick nothing, the fifth ticks WARMUP exactly once; Today then shows 1 of 4 and the next step', async () => {
    const s = await calibrated();
    let n = 0;
    vi.spyOn(s.training.tactics, 'nextPuzzle').mockImplementation(async () => puzzle(`p${++n}`));
    vi.spyOn(s.training.tactics, 'reply').mockResolvedValue({ replyUci: null, done: true });
    vi.spyOn(s.training.tactics, 'submit').mockResolvedValue({ correct: true, solutionSan: ['Rd8+'] } as never);
    const complete = vi.spyOn(s.plans, 'completeStep');
    const rec = recorder();
    renderUi(<TacticsScreen />, { services: s, adapter: rec.factory });
    fireEvent.click(await screen.findByRole('tab', { name: 'Warm-up' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start warm-up' }));
    for (let i = 1; i <= 5; i++) {
      await waitFor(() => expect(vi.mocked(s.training.tactics.nextPuzzle).mock.calls.length).toBeGreaterThanOrEqual(i));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Next puzzle' })).toBeNull());
      await act(async () => { await Promise.resolve(); });
      await waitFor(() => expect(rec.last().movable?.events?.after).toBeTruthy());
      await act(async () => { rec.last().movable!.events!.after!('d2' as never, 'd8' as never, {} as never); });
      await waitFor(() => expect(s.training.tactics.submit).toHaveBeenCalledTimes(i));
      if (i < 5) {
        expect(complete).not.toHaveBeenCalled();
        fireEvent.click(await screen.findByRole('button', { name: 'Next puzzle' }));
      }
    }
    await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(complete).toHaveBeenCalledWith('WARMUP');
    cleanup();

    const ui = boot(s);
    
    await screen.findAllByRole('button', { name: 'Start' });
    expect([...document.querySelectorAll('.step')].some((li) => /Opening drills/.test(li.textContent ?? '') && /next/.test(li.textContent ?? ''))).toBe(true);
    const openRow = [...document.querySelectorAll('.step')].find((li) => /Opening drills/.test(li.textContent ?? '')) as HTMLElement;
    fireEvent.click(within(openRow).getByRole('button', { name: 'Start' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Openings' })).toBeTruthy();
    expect(complete).toHaveBeenCalledTimes(1); // opening the next step ticked nothing
  });

  it('a plan-assigned Repeat rounds warm-up credits WARMUP at its target count, never FOCUS', async () => {
    const s = await calibrated();
    useNav.getState().go('tactics', { tab: 'woodpecker', step: 'WARMUP', targetCount: '2', from: 'plan' });
    vi.spyOn(s.plans, 'today').mockResolvedValue({ date: '2026-12-12', restDay: false, focus: 'Tactics', steps: [
      { kind: 'WARMUP', title: 'Round practice', minutes: 6, done: false, target: 'tactics', targetTab: 'woodpecker', targetCount: 2 },
      { kind: 'FOCUS', title: 'Tactics practice', minutes: 9, done: false, target: 'tactics' },
    ] });
    vi.spyOn(s.training.woodpecker, 'state').mockResolvedValue({ setId: 'set', size: 300, cycle: 1, cycleDays: 28,
      solved: 0, cooldownUntil: null, locked: true, overrideAllowed: false, status: 'ACTIVE' });
    let n = 0;
    const next = vi.spyOn(s.training.tactics, 'nextPuzzle').mockImplementation(async () => puzzle(`round-${++n}`));
    vi.spyOn(s.training.tactics, 'reply').mockResolvedValue({ replyUci: null, done: true });
    const submit = vi.spyOn(s.training.tactics, 'submit').mockResolvedValue({ correct: true, solutionSan: ['Rd8+'] });
    const complete = vi.spyOn(s.plans, 'completeStep');
    const rec = recorder();
    renderUi(<TacticsScreen />, { services: s, adapter: rec.factory });
    for (let i = 1; i <= 3; i++) {
      await waitFor(() => expect(next).toHaveBeenCalledTimes(i));
      await waitFor(() => expect(rec.last().movable?.events?.after).toBeTruthy());
      await act(async () => { rec.last().movable!.events!.after!('d2' as never, 'd8' as never, {} as never); });
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(i));
      if (i === 1) expect(complete).not.toHaveBeenCalled();
      if (i < 3) fireEvent.click(await screen.findByRole('button', { name: 'Next puzzle' }));
    }
    expect(complete.mock.calls).toEqual([['WARMUP']]);
  });

  it('Sparring: an early resignation ticks nothing; a finished game ticks SPARRING once', async () => {
    const s = await calibrated();
    const complete = vi.spyOn(s.plans, 'completeStep');
    const moves = (n: number) => Array.from({ length: n }, (_, i) => ({ ply: i + 1, san: 'e4', uci: 'e2e4', side: i % 2 === 0 ? 'WHITE' as const : 'BLACK' as const }));
    const resign = vi.spyOn(s.gameService, 'resign').mockResolvedValueOnce(liveGame({ status: 'COMPLETED', result: '0-1', terminationReason: 'RESIGNATION', moves: moves(6) }));
    const first = renderUi(<LiveGame initial={liveGame({ moves: moves(6) })} onExit={() => undefined} />, { services: s });
    fireEvent.click(screen.getByRole('button', { name: 'Resign' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, resign' }));
    await screen.findByLabelText('Game result');
    await act(async () => { await Promise.resolve(); });
    expect(resign).toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    first.unmount();

    resign.mockResolvedValueOnce(liveGame({ status: 'COMPLETED', result: '1-0', terminationReason: 'CHECKMATE', moves: moves(41) }));
    renderUi(<LiveGame initial={liveGame({ moves: moves(40) })} onExit={() => undefined} />, { services: s });
    fireEvent.click(screen.getByRole('button', { name: 'Resign' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, resign' }));
    await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(complete).toHaveBeenCalledWith('SPARRING');
  });

  it('Plan screen manual "Mark done" button still works, and the screen states the same count as Today', async () => {
    const s = await calibrated();
    const ui = boot(s);
    ui.tab('Today');
    useNav.getState().go('plan');
    expect(await screen.findByText('0 of 4 done today')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull(); // an action, not a status
    const done = await screen.findAllByRole('button', { name: 'Mark done' });
    fireEvent.click(done[0]!);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Mark done' }).length).toBe(done.length - 1));
    expect((await s.plans.today()).steps.filter((x) => x.done)).toHaveLength(1);
    expect(await screen.findByText('1 of 4 done today')).toBeTruthy();
  });
});
