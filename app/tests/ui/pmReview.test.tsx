// PM review regressions (see docs/PM_REVIEW.md): flows a phone player hits that earlier tests did not pin down.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import { App } from '../../src/App';
import { DrillBoard } from '../../src/components/board/DrillBoard';
import { Tabs } from '../../src/components/common/ui';
import { CalibrationScreen } from '../../src/screens/Calibration/CalibrationScreen';
import { doneDestination, resultText } from '../../src/screens/Play/LiveGame';
import { TacticsScreen } from '../../src/screens/Tactics/TacticsScreen';
import { ProgressScreen } from '../../src/screens/Progress/ProgressScreen';
import { WarRoomScreen } from '../../src/screens/WarRoom/WarRoomScreen';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import type { AppServices, WarRoomData } from '../../src/ui/services';
import { recorder, renderUi } from './helpers';

// Resolved from this file, not from the working directory.
const stylesCss = readFileSync(resolve(__dirname, '../../src/styles.css'), 'utf8');

beforeEach(() => resetUiStores());
afterEach(() => cleanup());

describe('PM-02: the verdict of a drill is brought into view', () => {
  test('after an answer the feedback (with Next) is scrolled into view', async () => {
    const spy = vi.fn();
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = spy as never;
    try {
      const rec = recorder();
      renderUi(<DrillBoard fen="rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1" playerColor="WHITE" onAnswer={async () => ({ correct: false, text: 'Not this one' })} onNext={() => undefined} />, { adapter: rec.factory });
      expect(spy).not.toHaveBeenCalled();
      await act(async () => { rec.last().movable!.events!.after!('e2' as never, 'e4' as never, {} as never); });
      await screen.findByText('✗ Not this time');
      await waitFor(() => expect(spy).toHaveBeenCalled());
      const target = spy.mock.contexts[0] as HTMLElement;
      expect(target.classList.contains('feedback')).toBe(true);
      expect(within(target).getByRole('button', { name: 'Next' })).toBeTruthy();
    } finally { Element.prototype.scrollIntoView = orig; }
  });
});

describe('PM-05: tabs stay in one scrolling row', () => {
  test('the Tabs row is a single flex row that scrolls instead of wrapping (CSS contract)', () => {
    const rules = (sel: RegExp) => [...stylesCss.matchAll(sel)].map((m) => m[1]!).join(' ');
    const row = rules(/\.tabs \{([^}]*)\}/g);
    expect(row).toContain('flex-wrap: nowrap');
    expect(row).toContain('overflow-x: auto');
    expect(rules(/\.tab \{([^}]*)\}/g)).toContain('flex: 0 0 auto');
  });

  test('the row scrolls so the selected tab is visible when the screen opens on a later tab, and follows a change', () => {
    // happy-dom has no layout: give each tab a fixed position so the scroll offset the component computes can be checked.
    const left: Record<string, number> = { A: 0, B: 140, C: 280 };
    const orig = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetLeft');
    Object.defineProperty(HTMLElement.prototype, 'offsetLeft', { configurable: true, get() { return left[(this as HTMLElement).textContent ?? ''] ?? 0; } });
    try {
      const tabs = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }];
      const { rerender } = render(<Tabs<string> label="x" value="c" onChange={() => undefined} tabs={tabs} />);
      const row = screen.getByRole('tablist');
      expect(row.scrollLeft).toBe(280 - 16); // opened on the 3rd tab: scrolled so it is in view
      rerender(<Tabs<string> label="x" value="b" onChange={() => undefined} tabs={tabs} />);
      expect(row.scrollLeft).toBe(140 - 16);
      rerender(<Tabs<string> label="x" value="a" onChange={() => undefined} tabs={tabs} />);
      expect(row.scrollLeft).toBe(0); // never negative
    } finally {
      if (orig) Object.defineProperty(HTMLElement.prototype, 'offsetLeft', orig); else delete (HTMLElement.prototype as unknown as Record<string, unknown>)['offsetLeft'];
    }
  });
});

describe('PM-07: the result card never shows a raw code or the wrong side', () => {
  test('flag fall reads from the player side', () => {
    expect(resultText('TIME_FORFEIT', '1-0', 'WHITE')).toBe('The opponent ran out of time');
    expect(resultText('TIME_FORFEIT', '0-1', 'WHITE')).toBe('You ran out of time');
    expect(resultText('TIME_FORFEIT', '0-1', 'BLACK')).toBe('The opponent ran out of time');
    expect(resultText('TIME_FORFEIT', '1-0', 'BLACK')).toBe('You ran out of time');
  });
  test('timeout against insufficient material is a plain sentence, unknown codes are made readable', () => {
    expect(resultText('TIMEOUT_VS_INSUFFICIENT_MATERIAL', '1/2-1/2', 'WHITE')).toMatch(/^Draw — time ran out/);
    expect(resultText('SOME_NEW_REASON', '1-0', 'WHITE')).toBe('Some new reason');
    expect(resultText(undefined, '1-0', 'WHITE')).toBe('');
    expect(resultText('RESIGNATION', '0-1', 'WHITE')).toBe('Resigned');
  });
});

describe('PM-09 / PM-21: back link and Done go where the player came from', () => {
  const nav = () => within(screen.getByRole('navigation', { name: 'Main' }));
  const offerStart = async () => fireEvent.click(within((await screen.findByText(/New here\? A 15-minute check/)).closest('p')!).getByRole('button', { name: 'Start check' }));

  test('Today > optional level check says "Today" and returns there', async () => {
    render(<App services={createDemoServices()} />);
    await offerStart();
    await waitFor(() => expect(document.querySelector('.back-link')?.textContent).toBe('Today'));
    fireEvent.click(document.querySelector('.back-link') as HTMLElement);
    expect(await screen.findByRole('heading', { level: 1, name: 'Today' })).toBeTruthy();
  });

  test('Level check opened from Progress still says "Progress", also after an earlier visit from Today (the origin does not leak)', async () => {
    render(<App services={createDemoServices()} />);
    await offerStart();
    await waitFor(() => expect(document.querySelector('.back-link')?.textContent).toBe('Today'));
    fireEvent.click(nav().getByRole('button', { name: 'Progress' }));
    fireEvent.click(await screen.findByRole('button', { name: /level check/i }));
    await waitFor(() => expect(document.querySelector('.back-link')?.textContent).toBe('Progress'));
    expect(useNav.getState().params.from).toBeUndefined();
  });

  test('Review: opening a game from a list and going back keeps where the player came from', async () => {
    const s = createDemoServices();
    const g = await s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'WHITE', timeControl: { initialSec: 900, incrementSec: 10, preset: '15+10' } });
    await s.gameService.resign(g.id);
    render(<App services={s} />);
    act(() => useNav.getState().go('review', { from: 'play' }));
    await waitFor(() => expect(document.querySelector('.back-link')?.textContent).toBe('Play'));
    fireEvent.click(await screen.findByRole('button', { name: /Club\+|White/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'All games' }));
    await screen.findByRole('heading', { level: 1, name: 'Game history' });
    expect(useNav.getState().params.from).toBe('play');
    expect(document.querySelector('.back-link')?.textContent).toBe('Play'); // the back link did not revert to Progress
  });

  test('Done after a game from a Train screen returns to that screen', () => {
    expect(doneDestination({ mode: 'ENDGAME', engineProfile: 'LADDER_HARD_APEX' })).toEqual({ route: 'endgames', params: {} });
    expect(doneDestination({ mode: 'CALIBRATION', engineProfile: 'LADDER_SPARRING_HUMANLIKE' })?.route).toBe('calibration');
    expect(doneDestination({ mode: 'LINE_TEST', engineProfile: 'LADDER_CLUB_PLUS' })).toEqual({ route: 'openings', params: { tab: 'debrief' } });
    expect(doneDestination({ mode: 'CHAOS', engineProfile: 'LADDER_CLUB_PLUS' })).toEqual({ route: 'middlegame', params: { tab: 'chaos' } });
    expect(doneDestination({ mode: 'SWINDLE', engineProfile: 'LADDER_CLUB_PLUS' })?.route).toBe('modes');
    expect(doneDestination({ mode: 'SPARRING', engineProfile: 'BOA' })?.route).toBe('modes');
    expect(doneDestination({ mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS' })).toBeNull(); // a normal game stays on Play
  });
});

describe('PM-11: a disabled step says why (lighter Level check, D-29)', () => {
  test('the puzzles are locked behind the speed test and say so; no games are asked for any more', async () => {
    renderUi(<CalibrationScreen />);
    expect(await screen.findByText('Run the speed test first.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Start puzzles' }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent ?? '').not.toMatch(/assessment game|Finish level check/i);
    fireEvent.click(screen.getByRole('button', { name: 'Run speed test' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start puzzles' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText('Run the speed test first.')).toBeNull();
  });
});

describe('PM-04: no readiness number until something is measured', () => {
  const data = (readiness: number | null): Promise<WarRoomData> => createDemoServices().analytics.warRoom(90).then((w) => ({ ...w, readiness }));
  const withReadiness = (r: number | null): AppServices => { const s = createDemoServices(); s.analytics.warRoom = () => data(r); return s; };
  test('Detailed stats: null readiness shows a quiet line instead of a gauge', async () => {
    renderUi(<WarRoomScreen />, { services: withReadiness(null) });
    expect(await screen.findByText(/How ready you are appears after your first games and drills/)).toBeTruthy();
    expect(screen.queryByLabelText(/How ready \d+ out of 100/)).toBeNull();
  });
  test('Progress: null readiness shows a dash, a number shows the number', async () => {
    const { unmount } = renderUi(<ProgressScreen />, { services: withReadiness(null) });
    const stat = async () => (await screen.findByText('Ready for a game')).parentElement!.querySelector('.stat-value')!.textContent;
    await waitFor(async () => expect(await stat()).toBe('—'));
    unmount();
    renderUi(<ProgressScreen />, { services: withReadiness(61) });
    await waitFor(async () => expect(await stat()).toBe('61'));
  });
  test('a real number still draws the gauge', async () => {
    renderUi(<WarRoomScreen />, { services: withReadiness(61) });
    expect(await screen.findByLabelText('How ready 61 out of 100')).toBeTruthy();
  });
  test('targets carry the same unit as the current value', async () => {
    renderUi(<WarRoomScreen />);
    const row = (await screen.findByText('Opening recall (first try)')).closest('tr')!;
    expect(within(row).getAllByRole('cell').map((c) => c.textContent)).toEqual(['Opening recall (first try)', '71%', '90%']);
  });
});

describe('PM-03: Repeat rounds can be played', () => {
  test('start round 1 in the screen, answer the puzzle on the board: the answer is sent for THAT round puzzle and the count moves', async () => {
    const s = createDemoServices();
    const submit = vi.spyOn(s.training.tactics, 'submit');
    const rec = recorder();
    renderUi(<TacticsScreen />, { services: s, adapter: rec.factory });
    fireEvent.click(await screen.findByRole('tab', { name: 'Repeat rounds' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create set' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start round 1' }));
    // The round shows its puzzle straight away; there is no "Start round 2" dead end while the round is open.
    expect(await screen.findByText(/Round 1: 0 of 300 puzzles tried/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Start round 2/ })).toBeNull();
    await waitFor(() => { expect(rec.last().fen).toBe('6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1'); expect(rec.last().movable?.events?.after).toBeTypeOf('function'); }, { timeout: 10000 }); // the round puzzle is on the board and playable
    // First round puzzle (demo set): White plays Rd8#. Move it on the board.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); }); // let the board's mount effects settle before the first move
    await act(async () => { rec.last().movable!.events!.after!('d1' as never, 'd8' as never, {} as never); });
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1), { timeout: 10000 }); // the async reply -> submit chain
    await screen.findByText(/Yes\. Rd8/, undefined, { timeout: 10000 });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]![0]).toBe('p1');
    expect(submit.mock.calls[0]![1]).toEqual(['d1d8']);
    fireEvent.click(screen.getByRole('button', { name: 'Next puzzle' }));
    expect(await screen.findByText(/Round 1: 1 of 300 puzzles tried/, undefined, { timeout: 10000 })).toBeTruthy();
    expect(screen.getByText('1/300')).toBeTruthy(); // Solved counter moved too
  });
});

describe('Warm-up: after the 15 minutes there is a way to go again', () => {
  test('Start another warm-up appears when the time is up', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      renderUi(<TacticsScreen />);
      fireEvent.click(await screen.findByRole('tab', { name: 'Warm-up' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Start warm-up' }));
      await act(async () => { vi.advanceTimersByTime(15 * 60_000 + 2000); });
      expect(await screen.findByText('Warm-up done')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Start another warm-up' })).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });
});

describe('PM-06: no instruction that cannot be followed', () => {
  test('openings screens never tell the player to import something there is no screen for', async () => {
    render(<App services={createDemoServices()} />);
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Train' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Openings/ }));
    await screen.findByText('Copy to a Lichess study');
    expect(document.body.textContent ?? '').not.toMatch(/import a pgn|import an arsenal|arsenal/i);
  });
});
