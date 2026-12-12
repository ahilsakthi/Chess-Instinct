// H-9 (banded Swindle / Conversion / Torture starts, Fatigue sprint), M-9 (Bridge 15-move cap), L-2 (keep-awake setting).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import { LiveGame } from '../../src/screens/Play/LiveGame';
import { SpecialGamesScreen } from '../../src/screens/Play/SpecialGamesScreen';
import { OnlyMoveSprint, mmss } from '../../src/screens/Play/OnlyMoveSprint';
import { bandedStartsFor, pickBandedStart } from '../../src/screens/Play/bandedStarts';
import { createDemoServices } from '../../src/ui/demoServices';
import { positionFromFen } from '../../src/domain/featureExtractor';
import type { CreateGameOptions, LiveGameView, MoveView } from '../../src/ui/services';
import { resetUiStores } from '../../src/ui/stores';
import { liveGame, recorder, renderUi } from './helpers';

const keep = vi.hoisted(() => ({ on: vi.fn(async () => undefined), off: vi.fn(async () => undefined) }));
vi.mock('../../src/platform/keepAwake', () => ({ keepScreenOn: keep.on, allowScreenOff: keep.off }));

beforeEach(() => { resetUiStores(); keep.on.mockClear(); keep.off.mockClear(); });

describe('banded start positions (data)', () => {
  it('every mode has verified starts for both colours; the player is always the side to move', () => {
    for (const mode of ['SWINDLE', 'CONVERSION', 'TORTURE'] as const) {
      for (const color of ['WHITE', 'BLACK'] as const) {
        const list = bandedStartsFor(mode, color);
        expect(list.length).toBeGreaterThanOrEqual(8);
        for (const st of list) {
          expect(positionFromFen(st.fen).turn).toBe(color === 'WHITE' ? 'white' : 'black');
          expect(st.depth).toBeGreaterThanOrEqual(16);
        }
      }
    }
  });

  it('recorded evals respect the BRD bands (Swindle -3.0..-5.5, Conversion +1.3..+2.2) from the mover\'s view', () => {
    for (const color of ['WHITE', 'BLACK'] as const) {
      for (const st of bandedStartsFor('SWINDLE', color)) { expect(st.evalCp).toBeGreaterThanOrEqual(-550); expect(st.evalCp).toBeLessThanOrEqual(-300); }
      for (const st of bandedStartsFor('CONVERSION', color)) { expect(st.evalCp).toBeGreaterThanOrEqual(130); expect(st.evalCp).toBeLessThanOrEqual(220); }
    }
  });

  it('pickBandedStart varies and can avoid the previous one', () => {
    const a = pickBandedStart('SWINDLE', 'WHITE', undefined, () => 0)!;
    const b = pickBandedStart('SWINDLE', 'WHITE', a.id, () => 0)!;
    expect(b.id).not.toBe(a.id);
  });
});

describe('Special games', () => {
  async function startWith(label: RegExp, color: 'White' | 'Black' = 'White') {
    const s = createDemoServices();
    const create = vi.spyOn(s.gameService, 'createGame');
    renderUi(<SpecialGamesScreen />, { services: s });
    fireEvent.click(await screen.findByRole('radio', { name: label }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Colour' })).getByRole('radio', { name: color }));
    fireEvent.click(screen.getByRole('button', { name: /start game/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    return create.mock.calls[0]![0] as CreateGameOptions;
  }

  it.each([['Lost position', /lost position/i, 'SWINDLE'], ['Winning position', /winning position/i, 'CONVERSION'], ['Down material', /down material/i, 'TORTURE']] as const)(
    '%s starts from an engine-verified banded position (no hard-coded demo FEN)', async (_n, label, mode) => {
      for (const color of ['White', 'Black'] as const) {
        const o = await startWith(label, color);
        expect(o.mode).toBe(mode);
        const c = color.toUpperCase() as 'WHITE' | 'BLACK';
        expect(o.playerColor).toBe(c);
        expect(bandedStartsFor(mode, c).map((x) => x.fen)).toContain(o.startingFen);
        expect(o.startingFen).not.toBe('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/R1BQKBNR w KQkq - 0 1');
        resetUiStores();
        cleanup();
      }
    });

  it('the long tournament day is classical only', async () => {
    const s = createDemoServices();
    const create = vi.spyOn(s.gameService, 'createGame');
    renderUi(<SpecialGamesScreen />, { services: s });
    fireEvent.click(await screen.findByRole('radio', { name: /long tournament day/i }));
    expect((screen.getByRole('radio', { name: /^15 \+ 10/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('radio', { name: /custom/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /start game/i }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    const o = create.mock.calls[0]![0];
    expect(o.mode).toBe('FATIGUE');
    expect(o.timeControl.initialSec).toBeGreaterThanOrEqual(5400);
  });
});

describe('Fatigue Gauntlet: Only-Move sprint right after the game (FR-TOUR-02)', () => {
  it('the finished Fatigue game offers the 20-minute sprint, which starts the timer and scores answers', async () => {
    const s = createDemoServices();
    const done = liveGame({ mode: 'FATIGUE', status: 'COMPLETED', result: '0-1', terminationReason: 'RESIGNATION' });
    renderUi(<LiveGame initial={done} onExit={() => undefined} />, { services: s });
    fireEvent.click(await screen.findByRole('button', { name: /start the sprint/i }));
    const timer = await screen.findByRole('timer', { name: /sprint time left/i });
    expect(timer.textContent).toMatch(/20:00 left|19:5\d left/);
    expect(timer.textContent).toMatch(/solved 0 of 0/);
  });

  it('a non-Fatigue game has no sprint button', async () => {
    renderUi(<LiveGame initial={liveGame({ mode: 'SPARRING', status: 'COMPLETED', result: '1-0', terminationReason: 'CHECKMATE' })} onExit={() => undefined} />);
    expect(screen.queryByRole('button', { name: /sprint/i })).toBeNull();
  });

  it.each([
    { status: 'COMPLETED', result: '*', terminationReason: 'ABORT_BEFORE_FIRST_MOVE' },
    { status: 'COMPLETED', result: '0-1', terminationReason: 'ABORT_BEFORE_FIRST_MOVE' },
    { status: 'COMPLETED', result: '*', terminationReason: 'ABORTED' },
    { status: 'ABORTED_SYSTEM', result: '0-1', terminationReason: 'RESIGNATION' },
  ] as const)('keeps the sprint unavailable after an unscored or aborted Fatigue game ($status $result $terminationReason)', async (end) => {
    renderUi(<LiveGame initial={liveGame({ mode: 'FATIGUE', ...end })} onExit={() => undefined} />);
    await act(async () => {});
    expect(screen.queryByText('Part 2:')).toBeNull();
    expect(screen.queryByRole('button', { name: /start the sprint/i })).toBeNull();
  });

  it('labels all Fatigue tries as attempts while comparing only the first try on the same board per half', async () => {
    vi.useFakeTimers();
    try {
      const services = createDemoServices(), board = recorder();
      const submit = vi.spyOn(services.training.middlegame, 'submit');
      renderUi(<OnlyMoveSprint durationMs={10_000} onDone={() => undefined} />, { services, adapter: board.factory });
      await act(async () => {});
      const play = (to: 'h7' | 'h8') => act(async () => board.last().movable!.events!.after!('h2', to, {} as never));
      await play('h7');
      fireEvent.click(screen.getByRole('button', { name: 'Next position' }));
      await play('h8');
      fireEvent.click(screen.getByRole('button', { name: 'Next position' }));
      act(() => vi.advanceTimersByTime(5000));
      await play('h8');
      act(() => vi.advanceTimersByTime(5000));
      expect(submit.mock.calls.map(([id]) => id)).toEqual(['x4', 'x4', 'x4']);
      expect(screen.getByRole('status').textContent).toMatch(/2 of 3 attempts/);
      expect(screen.getByText('Same boards · First half 0/1 · Second half 1/1')).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('sprint ends when the time is up and reports solved / attempted', async () => {
    const onDone = vi.fn();
    renderUi(<OnlyMoveSprint durationMs={1200} onDone={onDone} />);
    expect(await screen.findByRole('timer')).toBeTruthy();
    expect(await screen.findByText(/sprint finished/i, undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/0<\/strong> of|0 of 0/);
    fireEvent.click(screen.getByRole('button', { name: /^done$/i }));
    expect(onDone).toHaveBeenCalled();
  });

  it('mmss formats', () => { expect(mmss(20 * 60_000)).toBe('20:00'); expect(mmss(61_000)).toBe('1:01'); });
});

describe('Bridge 15-move cap (FR-OPEN-10)', () => {
  const plies = (n: number): MoveView[] => Array.from({ length: n }, (_, i) => ({ ply: i + 1, san: i % 2 ? 'Nc6' : 'Nf3', uci: i % 2 ? 'b8c6' : 'g1f3', side: i % 2 ? 'BLACK' as const : 'WHITE' as const }));

  it('ends the exercise with no result once 15 moves each were played, and does not call it a loss', async () => {
    const s = createDemoServices();
    const game = liveGame({ mode: 'BRIDGE', moves: plies(30) });
    const completed: LiveGameView = { ...game, status: 'COMPLETED', result: '*', terminationReason: 'BRIDGE_CAP', clock: { ...game.clock, runningSince: null } };
    const end = vi.fn(async () => completed);
    s.gameService.endBridgeAtCap = end;
    renderUi(<LiveGame initial={game} onExit={() => undefined} />, { services: s });
    await waitFor(() => expect(end).toHaveBeenCalledWith('g1'));
    expect(await screen.findByRole('heading', { name: /exercise complete · no result/i })).toBeTruthy();
    expect(screen.queryByText(/you lost/i)).toBeNull();
    expect(screen.getByRole('button', { name: /review this game/i })).toBeTruthy();
  });

  it('does not end before the cap, and shows the move counter', () => {
    const s = createDemoServices();
    const end = vi.fn();
    s.gameService.endBridgeAtCap = end;
    renderUi(<LiveGame initial={liveGame({ mode: 'BRIDGE', moves: plies(28) })} onExit={() => undefined} />, { services: s });
    expect(end).not.toHaveBeenCalled();
    expect(screen.getByText(/move 15 of 15/i)).toBeTruthy();
    // no undo/takeback anywhere (Invariant 2)
    expect(screen.queryByRole('button', { name: /undo|take.?back/i })).toBeNull();
  });

  it('other modes never get the cap', () => {
    const s = createDemoServices();
    const end = vi.fn();
    s.gameService.endBridgeAtCap = end;
    renderUi(<LiveGame initial={liveGame({ mode: 'SPARRING', moves: plies(40) })} onExit={() => undefined} />, { services: s });
    expect(end).not.toHaveBeenCalled();
  });
});

describe('keep-awake (L-2)', () => {
  it('uses the platform keep-awake while a game is active and the setting is on, and releases it', async () => {
    const s = createDemoServices();
    const { unmount } = renderUi(<LiveGame initial={liveGame()} onExit={() => undefined} />, { services: s });
    await waitFor(() => expect(keep.on).toHaveBeenCalled());
    unmount();
    expect(keep.off).toHaveBeenCalled();
  });

  it('does nothing when the player switched it off in Settings', async () => {
    const s = createDemoServices();
    await s.settings.update({ keepAwake: false });
    renderUi(<LiveGame initial={liveGame()} onExit={() => undefined} />, { services: s });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(keep.on).not.toHaveBeenCalled();
  });
});
