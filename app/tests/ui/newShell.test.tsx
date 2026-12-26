// D-25: four tabs, no in-app guide text, Today's one-button session, adaptive Play, and every earlier feature still reachable.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../src/App';
import { createDemoServices } from '../../src/ui/demoServices';
import type { AppServices } from '../../src/ui/services';
import { resetUiStores, useNav } from '../../src/ui/stores';

beforeEach(() => resetUiStores());

const GUIDE_WORDS = /\b(tutorials?|guides?|how to|how-to|tips?:|walkthrough|onboarding|glossary|getting started|learn more)\b/i;

function boot(services: AppServices = createDemoServices()) {
  render(<App services={services} />);
  return {
    tab: async (name: string) => { fireEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name })); },
    tap: async (name: string | RegExp) => {
      fireEvent.click(await screen.findByRole('button', { name }));
      // Vitest transforms a deferred route on first navigation under load.
      await waitFor(() => expect(screen.queryByText('Opening screen…')).toBeNull(), { timeout: 5000 });
    },
  };
}

describe('no in-app guide text', () => {
  it.each(['Today', 'Play', 'Train', 'Progress'])('the %s tab has no tutorial / guide / how-to / tip wording and no glossary terms', async (name) => {
    const ui = boot();
    await ui.tab(name);
    await screen.findByRole('heading', { level: 1, name });
    await waitFor(() => expect(screen.queryByText(/^Loading/)).toBeNull());
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(GUIDE_WORDS);
    expect(document.querySelector('.term-word, .term-def, [role="tooltip"]')).toBeNull();
  });

  it.each([
    ['Openings', /^Openings/], ['Middlegames', /^Middlegames/], ['Puzzles', /^Puzzles/], ['Endgames', /^Endgames/], ['Special games', /^Special games/],
  ])('the Train > %s screen has no guide wording', async (heading, btn) => {
    const ui = boot();
    await ui.tab('Train');
    await ui.tap(btn);
    await screen.findByRole('heading', { level: 1, name: heading });
    await waitFor(() => expect(screen.queryByText(/^Loading/)).toBeNull());
    expect(document.body.textContent ?? '').not.toMatch(GUIDE_WORDS);
  });

  it('none of the old jargon is used as a navigation or card label', async () => {
    const ui = boot();
    for (const name of ['Today', 'Play', 'Train', 'Progress']) {
      await ui.tab(name);
      await screen.findByRole('heading', { level: 1, name });
      const labels = screen.getAllByRole('button').map((b) => b.textContent ?? '').join(' | ');
      expect(labels).not.toMatch(/war room|woodpecker|calibration|\bPCI\b|arsenal|syzygy|novelty/i);
    }
  });
});

describe('Today', () => {
  it('has one big primary button and at most three quiet lines', async () => {
    boot();
    const main = await screen.findByRole('main');
    await within(main).findAllByRole('button', { name: 'Start' });
    expect(main.querySelectorAll('.step').length).toBe(4);
    expect(main.querySelectorAll('.quiet-lines li').length).toBeLessThanOrEqual(3);
  });

  it('a brand-new player is never forced to "check your level": the big button goes to the plan on a provisional rating (D-29)', async () => {
    const ui = boot();
    expect(await screen.findByText(/Your rating is 1608\. It is not settled yet\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /check your level/i })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Start' })[0]!);
    expect(await screen.findByRole('heading', { level: 1, name: 'Puzzles' })).toBeTruthy(); // first plan step, not Level check
  });

  it('the level check is one quiet optional line: Start opens it; Hide removes the offer for good (Progress still lists it)', async () => {
    const s = createDemoServices();
    const ui = boot(s);
    const offer = (await screen.findByText(/New here\? A 15-minute check finds your level/)).closest('p')!;
    expect(within(offer).getAllByRole('button').map((b) => b.textContent)).toEqual(['Start check', 'Not now']);
    fireEvent.click(within(offer).getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByText(/New here\? A 15-minute check/)).toBeNull());
    expect((await s.training.calibration.status()).levelCheckSkipped).toBe(true);
    await ui.tab('Progress');
    expect(await screen.findByRole('button', { name: /level check/i })).toBeTruthy();
  });

  it('the button opens the picked step but does not tick it off (a step counts only when finished, PM-08)', async () => {
    const s = createDemoServices();
    await s.training.calibration.complete();
    const complete = vi.spyOn(s.plans, 'completeStep');
    boot(s);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Start' }))[0]!);
    await screen.findByRole('heading', { level: 1, name: 'Puzzles' });
    expect(useNav.getState().params).toMatchObject({ from: 'today', step: 'WARMUP' });
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('Play', () => {
  it('is one Play button with a collapsed Options row and no difficulty menu', async () => {
    const ui = boot();
    await ui.tab('Play');
    const main = screen.getByRole('main');
    await waitFor(() => expect((within(main).getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(false));
    expect(main.querySelectorAll('.btn-primary')).toHaveLength(1);
    expect(main.querySelector('details.options')?.hasAttribute('open')).toBe(false);
    expect(screen.queryByRole('radio', { name: /master|club\+|sparring|hard/i })).toBeNull();
    expect(main.textContent).toMatch(/opponent strength: about \d+/i);
  });

  it('starts a standard game against a strong adaptive opponent (above the player rating)', async () => {
    const s = createDemoServices();
    const create = vi.spyOn(s.gameService, 'createGame');
    const ui = boot(s);
    await ui.tab('Play');
    const main = screen.getByRole('main');
    await waitFor(() => expect((within(main).getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(main).getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    const o = create.mock.calls[0]![0];
    expect(o.mode).toBe('SPARRING');
    expect(o.engineProfile).toBe('LADDER_SPARRING_HUMANLIKE');
    expect(o.engineStrengthCap).toBeGreaterThan(1608);
  });

  it('softens only slightly after a loss', async () => {
    const s = createDemoServices();
    const g = await s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'WHITE', timeControl: { initialSec: 900, incrementSec: 10, preset: '15+10' } });
    await s.gameService.resign(g.id); // a loss softens only slightly
    const first = vi.spyOn(s.gameService, 'createGame');
    const ui = boot(s);
    await ui.tab('Play');
    const main = screen.getByRole('main');
    await waitFor(() => expect((within(main).getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(main).getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(first).toHaveBeenCalled());
    const cap = first.mock.calls[0]![0].engineStrengthCap!;
    expect(cap).toBeGreaterThan(1608); // still above the player's rating after one loss
    expect(cap).toBeLessThan(1608 + 500); // and a little softer than the start (D-27: start is +500)
  });
});

describe('every earlier feature is still reachable', () => {
  async function path(ui: ReturnType<typeof boot>, steps: [string, string | RegExp][]) {
    for (const [tab, btn] of steps) {
      if (tab) await ui.tab(tab);
      if (btn) await ui.tap(btn);
    }
  }

  it('Train: openings (with study sync, novelty, scouting), middlegame, puzzles, endgames', async () => {
    const ui = boot();
    await path(ui, [['Train', /^Openings/]]);
    for (const t of ['My openings', 'Practice', 'After games', 'New ideas', 'Opponent prep']) expect(await screen.findByRole('tab', { name: t })).toBeTruthy();
    await ui.tab('Train'); await ui.tap(/^Middlegames/);
    for (const t of ['Key skills', 'Without a board', 'Model games', 'Only move', 'Pawn structures', 'Unusual games', 'Weekly test']) expect(await screen.findByRole('tab', { name: t })).toBeTruthy();
    await ui.tab('Train'); await ui.tap(/^Puzzles/);
    for (const t of ['Solve', 'Warm-up', 'Repeat rounds', 'My mistakes', 'Missed puzzles']) expect(await screen.findByRole('tab', { name: t })).toBeTruthy();
    await ui.tab('Train'); await ui.tap(/^Endgames/);
    for (const t of ['Lessons', 'Perfect play', 'From your games', 'Your results']) expect(await screen.findByRole('tab', { name: t })).toBeTruthy();
  });

  it('Train > Special games: every specialist mode and the Lichess bot', async () => {
    const ui = boot();
    await path(ui, [['Train', /^Special games/]]);
    for (const n of ['Coached game', 'Slow squeeze', 'Tricky opponent', 'Down material', 'Lost position', 'Winning position', 'Long tournament day']) expect(await screen.findByRole('radio', { name: new RegExp(n) })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Challenge bot' })).toBeTruthy();
  });

  it('Progress: game history + OTB import, detailed stats, schedule + tournament, level check', async () => {
    const ui = boot();
    await path(ui, [['Progress', /^Game history/]]);
    expect(await screen.findByText('Import a game played away from the app')).toBeTruthy();
    await ui.tab('Progress'); await ui.tap(/^Detailed stats/);
    expect(await screen.findByRole('heading', { level: 1, name: 'Detailed stats' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: /save as text/i })).toBeTruthy();
    await ui.tab('Progress'); await ui.tap(/^Schedule/);
    expect(await screen.findByText('Tournament countdown')).toBeTruthy();
    await ui.tab('Progress'); await ui.tap(/^Level check/);
    expect(await screen.findByRole('heading', { level: 1, name: 'Level check' })).toBeTruthy();
  });

  it('Progress > gear > Settings: Lichess sign-in, backup, delete-all and About', async () => {
    const ui = boot();
    await ui.tab('Progress');
    await ui.tap('Settings');
    expect(await screen.findByRole('button', { name: /sign in with lichess/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /export backup/i })).toBeTruthy(); // manual backup removed in 1.0.9: updates keep data
    expect(screen.getByRole('button', { name: /restore from file/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /delete all data/i })).toBeTruthy();
    await ui.tap(/about chess boy/i);
    expect(await screen.findByRole('heading', { level: 1, name: 'About' })).toBeTruthy();
    await ui.tap('Settings'); // back link
    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeTruthy();
  });

  it('the live-game lock card is in Settings', async () => {
    const s = createDemoServices();
    s.lichess.liveGameLock = async () => ({ locked: true, reason: 'A Lichess game may still be running.' });
    const ui = boot(s);
    await ui.tab('Progress'); await ui.tap('Settings');
    expect(await screen.findByText('Analysis is locked')).toBeTruthy();
  });

  it('the Day-30 proposal card appears on Progress', async () => {
    const s = createDemoServices({ day30Pending: { day: 31, proposals: [{ kpiId: 'BO-01', baseline: 71, proposedTarget: 80, rule: 'FIXED_SPEC_TARGET' }] } });
    const ui = boot(s);
    await ui.tab('Progress');
    expect(await screen.findByText(/day-30 targets: your decision/i)).toBeTruthy();
  });

  it('Today and Puzzles do not call playable local puzzles missing when no optional pack ships', async () => {
    const base = createDemoServices();
    const s: AppServices = { ...base, puzzlePack: { progress: () => ({ status: 'NO_PACK', imported: 0, total: 0 }), subscribe: () => () => undefined } };
    const ui = boot(s);
    await screen.findByRole('heading', { name: 'Today' });
    expect(screen.queryByRole('status', { name: /puzzle pack/i })).toBeNull();
    await ui.tab('Train'); await ui.tap(/^Puzzles/);
    await screen.findByRole('heading', { name: 'Puzzles' });
    expect(screen.queryByRole('status', { name: /puzzle pack/i })).toBeNull();
  });

  it('a finished game can be reviewed and exported from Game history', async () => {
    useNav.setState({ route: 'review', params: { gameId: 'sample-1' } });
    boot();
    expect(await screen.findByRole('button', { name: /save the game as a file/i })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Progress' }).some((b) => b.classList.contains('back-link'))).toBe(true);
    cleanup();
  });
});

// ---- Widened scan: every screen, sub-tab and state must stay free of instruction-style wording (D-25) ----
const INSTRUCTION = /\b(tap|press|tapping|pressing)\s|\byou can\b|\bhow to\b|\btips?\b|\btutorials?\b|\bguides?\b|\bstep 1\b(?!\s+of)|\bhint:|\bplease\b|\bclick\b/i;
/** Documented allowlist: the update screen has to tell the player what to do in Android's own installer window (D-26). */
const ALLOWED_INSTRUCTIONS = [/Tap Update or Install in the Android window\./, /You can stop after any step\./];

function stripAllowed(text: string): string {
  return ALLOWED_INSTRUCTIONS.reduce((t, re) => t.replace(re, ''), text);
}

async function settle() {
  await waitFor(() => expect(screen.queryByText(/^Loading/)).toBeNull());
  await new Promise((r) => setTimeout(r, 20));
}

function assertPlain(where: string) {
  const text = stripAllowed(document.body.textContent ?? '');
  expect({ where, bad: text.match(INSTRUCTION)?.[0] ?? null }).toEqual({ where, bad: null });
  expect({ where, bad: text.match(GUIDE_WORDS)?.[0] ?? null }).toEqual({ where, bad: null });
  expect(document.querySelector('.term-word, .term-def, [role="tooltip"]')).toBeNull();
}

describe('no instruction wording anywhere', () => {
  it('scans every route and every sub-tab', async () => {
    const s = createDemoServices();
    await s.training.calibration.complete();
    const routes = ['today', 'play', 'train', 'progress', 'calibration', 'plan', 'openings', 'middlegame', 'tactics', 'endgames', 'modes', 'review', 'warroom', 'settings', 'about'] as const;
    for (const route of routes) {
      cleanup();
      useNav.setState({ route, params: {}, locked: false });
      render(<App services={s} />);
      await screen.findByRole('heading', { level: 1 });
      await settle();
      assertPlain(route);
      for (const tab of screen.queryAllByRole('tab')) {
        fireEvent.click(tab);
        await settle();
        assertPlain(`${route}/${tab.textContent}`);
      }
    }
    cleanup();
  }, 60_000);

  it('scans Play options, the game history import, the review screen and the result card', async () => {
    const s = createDemoServices();
    const ui = boot(s);
    await ui.tab('Play');
    await waitFor(() => expect(screen.getByRole('main').querySelector('details.options')).not.toBeNull());
    screen.getByRole('main').querySelector('details.options')!.setAttribute('open', '');
    assertPlain('play options');
    cleanup();
    useNav.setState({ route: 'review', params: { gameId: 'sample-1' }, locked: false });
    render(<App services={s} />);
    await screen.findByRole('button', { name: /save the game as a file/i });
    await settle();
    assertPlain('review');
    cleanup();
    useNav.setState({ route: 'review', params: {}, locked: false });
    render(<App services={s} />);
    await screen.findByRole('heading', { level: 1, name: 'Game history' });
    document.querySelector('details.options')?.setAttribute('open', '');
    assertPlain('game history');
    cleanup();
  }, 30_000);

  it('the update screen contains only its documented install instruction', async () => {
    const svc = {
      async check() { return { gate: 'BLOCK' as const, versionName: 'v1.2.0', notes: '## New\n- faster', sizeMb: 70 }; },
      async needsInstallPermission() { return false; },
      async openInstallPermission() { return undefined; },
      async start(onPhase: (p: { phase: 'CONFIRM' }) => void) { onPhase({ phase: 'CONFIRM' }); },
      async cancel() { return undefined; },
    };
    render(<App services={{ ...createDemoServices(), appUpdate: svc }} />);
    const dlg = await screen.findByRole('alertdialog');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Download update' }));
    await within(dlg).findByText('Install', { selector: 'strong', exact: true });
    expect(dlg.textContent).toMatch(/Tap Update or Install in the Android window\./);
    expect(stripAllowed(dlg.textContent ?? '')).not.toMatch(INSTRUCTION);
    cleanup();
  });
});

describe('an app start with a resumed Lichess bot game', () => {
  it('opens Play with the live bot game and the navigation hidden', async () => {
    const base = createDemoServices();
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const bot: AppServices['lichess']['bot'] = {
      ...base.lichess.bot,
      async current() { return { lichessGameId: 'abc123', botName: 'maia1', playerColor: 'WHITE', startingFen: START, fen: START, moves: [], whiteMs: 600_000, blackMs: 600_000, status: 'started', ongoing: true, result: '*' }; },
    };
    boot({ ...base, lichess: { ...base.lichess, bot } });
    expect(await screen.findByRole('button', { name: 'Resign' })).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
    expect(useNav.getState().route).toBe('play');
  });
});
