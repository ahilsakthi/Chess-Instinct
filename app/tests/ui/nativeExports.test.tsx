// C-1 / M-6 / L-4 / H-11 / C-3 on the UI with demo services (injected file hand-off, so each outcome can be forced).
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';
import { WarRoomScreen } from '../../src/screens/WarRoom/WarRoomScreen';
import { TacticsScreen } from '../../src/screens/Tactics/TacticsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { exportNotice } from '../../src/ui/hooks';
import { resetUiStores, useUi } from '../../src/ui/stores';
import type { ExportResult } from '../../src/platform/backupShare';
import type { AppServices, PuzzlePackProgress } from '../../src/ui/services';
import { renderUi } from './helpers';

beforeEach(() => { resetUiStores(); try { localStorage.clear(); } catch { /* ignore */ } });

const saved: ExportResult = { ok: true, via: 'saveAs' };
const cancelled: ExportResult = { ok: false, via: 'saveAs', cancelled: true };
const failed: ExportResult = { ok: false, via: 'saveAs', error: 'disk full' };

describe('exportNotice (C-1)', () => {
  it('says "saved" only for ok === true', () => {
    expect(exportNotice({ ok: true, via: 'saveAs', fileName: 'a.gfbak' }, 'Backup saved').tone).toBe('ok');
    expect(exportNotice({ ok: false, via: 'saveAs', fileName: 'a', cancelled: true }, 'Backup saved')).toMatchObject({ tone: 'note', text: expect.stringMatching(/not saved/i) });
    expect(exportNotice({ ok: false, via: 'saveAs', fileName: 'a', error: 'disk full' }, 'Backup saved')).toMatchObject({ tone: 'error', text: expect.stringMatching(/disk full/) });
    expect(exportNotice({ ok: false, via: 'saveAs', fileName: 'a' }, 'Backup saved').tone).toBe('error');
  });
});

describe('Settings export buttons go through services.files', () => {
  it('Export backup: success text only after the native layer confirmed', async () => {
    const exportFile = vi.fn(async () => saved);
    const s = createDemoServices({ exportFile });
    const spy = vi.spyOn(s.files, 'exportBackup');
    renderUi(<SettingsScreen />, { services: s });
    fireEvent.click(await screen.findByRole('button', { name: /export backup/i }));
    expect(await screen.findByText(/backup saved: chessboom-backup/i)).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(exportFile).toHaveBeenCalledWith(expect.any(Uint8Array), expect.stringMatching(/\.gfbak$/), expect.objectContaining({ via: 'saveAs' }));
  });

  it('Export backup: a cancelled picker says "not saved" and never "Backup saved"', async () => {
    const s = createDemoServices({ exportFile: async () => cancelled });
    renderUi(<SettingsScreen />, { services: s });
    fireEvent.click(await screen.findByRole('button', { name: /export backup/i }));
    expect(await screen.findByText(/not saved/i)).toBeTruthy();
    expect(screen.queryByText(/backup saved|backup ready/i)).toBeNull();
  });

  it('Export backup: an error shows its reason', async () => {
    const s = createDemoServices({ exportFile: async () => failed });
    renderUi(<SettingsScreen />, { services: s });
    fireEvent.click(await screen.findByRole('button', { name: /export backup/i }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/disk full/);
    expect(screen.queryByText(/backup saved|backup ready/i)).toBeNull();
  });

  it('Share reports uses files.exportExplanationReports (not coach.exportReports) and keeps reports when not shared', async () => {
    const results = [cancelled, { ok: true, via: 'share' } as ExportResult];
    const s = createDemoServices({ exportFile: async () => results.shift()! });
    const direct = vi.spyOn(s.coach, 'exportReports');
    await s.coach.reportExplanation({ templateIds: ['t1'], note: 'unclear' });
    renderUi(<SettingsScreen />, { services: s });
    const btn = await screen.findByRole('button', { name: /share reports/i });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);
    expect(await screen.findByText(/not saved/i)).toBeTruthy();
    expect(await s.coach.pendingReports()).toBe(1); // a cancelled share consumes nothing
    fireEvent.click(screen.getByRole('button', { name: /share reports/i }));
    expect(await screen.findByText(/shared 1 reports/i)).toBeTruthy();
    expect(await s.coach.pendingReports()).toBe(0);
    expect(direct).not.toHaveBeenCalled();
  });

  it('War Room self-report export uses files.exportSelfReport with the same honesty', async () => {
    const s = createDemoServices({ exportFile: async () => cancelled });
    const spy = vi.spyOn(s.files, 'exportSelfReport');
    renderUi(<WarRoomScreen />, { services: s });
    fireEvent.click(await screen.findByRole('button', { name: /save as text/i }));
    expect(await screen.findByText(/not saved/i)).toBeTruthy();
    expect(spy).toHaveBeenCalledWith('md');
    expect(screen.queryByText(/^saved /i)).toBeNull();
  });
});

describe('Delete all data (M-6, L-4)', () => {
  async function confirmDelete() {
    fireEvent.click(await screen.findByRole('button', { name: /delete all data/i }));
    fireEvent.change(screen.getByLabelText(/type delete to confirm/i), { target: { value: 'DELETE' } });
    fireEvent.click(screen.getByRole('button', { name: /delete everything/i }));
  }

  it('without a game in progress: no resign flag, and every gf.* key is cleared', async () => {
    localStorage.setItem('gf.example', '{"blunder":true}');
    localStorage.setItem('gf.other', '1');
    localStorage.setItem('unrelated', 'keep');
    useUi.getState().setSharedPgn('1. e4 *');
    const s = createDemoServices();
    const del = vi.spyOn(s.backup, 'deleteAllData');
    renderUi(<SettingsScreen />, { services: s });
    expect(screen.queryByText(/resigns your game/i)).toBeNull();
    await confirmDelete();
    expect(await screen.findByText(/all data deleted/i)).toBeTruthy();
    expect(del).toHaveBeenCalledWith(undefined);
    expect(localStorage.getItem('gf.example')).toBeNull();
    expect(localStorage.getItem('gf.other')).toBeNull();
    expect(localStorage.getItem('unrelated')).toBe('keep');
    expect(useUi.getState().sharedPgn).toBeNull();
  });

  it('with a game in progress: warns it resigns and records a loss, and passes resignActiveGame only after confirmation', async () => {
    const s = createDemoServices();
    await s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_MASTER', playerColor: 'WHITE', timeControl: { initialSec: 900, incrementSec: 10, preset: '15+10' } });
    const del = vi.spyOn(s.backup, 'deleteAllData');
    renderUi(<SettingsScreen />, { services: s });
    expect(await screen.findByText(/resigns it first and records a loss/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /delete all data/i }));
    expect(screen.getByRole('alertdialog').textContent).toMatch(/resigns your game in progress and records a loss/i);
    expect(del).not.toHaveBeenCalled(); // not before the confirmation
    fireEvent.change(screen.getByLabelText(/type delete to confirm/i), { target: { value: 'DELETE' } });
    fireEvent.click(screen.getByRole('button', { name: /delete everything/i }));
    await waitFor(() => expect(del).toHaveBeenCalledWith({ resignActiveGame: true }));
    expect(await screen.findByText(/all data deleted/i)).toBeTruthy();
    expect(await s.gameService.getActiveGame()).toBeNull();
  });

  it('ACTIVE_GAME_IN_PROGRESS from the service is explained and nothing is claimed deleted', async () => {
    const s = createDemoServices();
    s.backup.deleteAllData = vi.fn(async () => { throw Object.assign(new Error('Resign your game in progress first'), { code: 'ACTIVE_GAME_IN_PROGRESS' }); });
    localStorage.setItem('gf.example', '{"a":true}');
    renderUi(<SettingsScreen />, { services: s });
    await confirmDelete();
    expect((await screen.findByRole('alert')).textContent).toMatch(/nothing was deleted/i);
    expect(screen.queryByText(/all data deleted/i)).toBeNull();
    expect(localStorage.getItem('gf.example')).not.toBeNull(); // not wiped on failure
  });
});

describe('Day-30 KPI proposals in the War Room (H-5 / H-11)', () => {
  const pending = { day: 31, proposals: [{ kpiId: 'BO-01', baseline: 71, proposedTarget: 80, rule: '+10% bounded by 90' }, { kpiId: 'BO-09', baseline: 4, proposedTarget: 5, rule: 'FIXED_SPEC_TARGET' }] };

  it('shows the proposals and records ONE decision when accepted', async () => {
    const s = createDemoServices({ day30Pending: pending });
    const accept = vi.spyOn(s.analytics, 'acceptDay30');
    renderUi(<WarRoomScreen />, { services: s });
    expect(await screen.findByText(/day-30 targets: your decision/i)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/accept target for plan days per week/i)); // untick one
    const acceptBtn = screen.getByRole('button', { name: /accept selected targets/i });
    fireEvent.click(acceptBtn);
    fireEvent.click(acceptBtn);
    await waitFor(() => expect(accept).toHaveBeenCalledTimes(1));
    expect(accept).toHaveBeenCalledWith({ acceptedIds: ['BO-01'] });
    expect(await screen.findByText(/saved 1 new target/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /decline all/i })).toBeNull();
    expect(await s.analytics.day30Proposals()).toBeNull();
  });

  it('decline records the decision with no accepted ids', async () => {
    const s = createDemoServices({ day30Pending: pending });
    const accept = vi.spyOn(s.analytics, 'acceptDay30');
    renderUi(<WarRoomScreen />, { services: s });
    fireEvent.click(await screen.findByRole('button', { name: /decline all/i }));
    await waitFor(() => expect(accept).toHaveBeenCalledWith({ acceptedIds: [] }));
    expect(await screen.findByText(/declined: your current targets stay/i)).toBeTruthy();
  });

  it('shows nothing when there is no proposal', async () => {
    renderUi(<WarRoomScreen />, { services: createDemoServices() });
    await screen.findByText(/^targets$/i);
    expect(screen.queryByText(/day-30 targets/i)).toBeNull();
  });
});

describe('puzzle-pack import state on the Tactics screen (C-3)', () => {
  function withPack(initial: PuzzlePackProgress) {
    const base = createDemoServices();
    let current = initial;
    const listeners = new Set<(p: PuzzlePackProgress) => void>();
    const services: AppServices = { ...base, puzzlePack: { progress: () => current, subscribe: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; } } };
    return { services, set: (p: PuzzlePackProgress) => { current = p; listeners.forEach((l) => l(p)); } };
  }

  it('shows progress while importing, hides the runner, then opens when it finishes', async () => {
    const { services, set } = withPack({ status: 'IMPORTING', imported: 400, total: 1000 });
    renderUi(<TacticsScreen />, { services });
    expect(screen.getByRole('status', { name: /puzzle pack/i }).textContent).toMatch(/preparing puzzles… 40%/i);
    expect(screen.queryByText(/puzzle \d+ · you are/i)).toBeNull();
    set({ status: 'IMPORTING', imported: 900, total: 1000 });
    await waitFor(() => expect(screen.getByRole('status', { name: /puzzle pack/i }).textContent).toMatch(/90%/));
    set({ status: 'IMPORTED', imported: 1000, total: 1000 });
    await waitFor(() => expect(screen.queryByRole('status', { name: /puzzle pack/i })).toBeNull());
    expect(await screen.findByText(/puzzle \d+ · you are/i)).toBeTruthy();
  });

  it('does not report missing puzzles on a playable ladder or warm-up without the optional pack', async () => {
    const { services } = withPack({ status: 'NO_PACK', imported: 0, total: 0 });
    renderUi(<TacticsScreen />, { services });
    expect(await screen.findByText(/puzzle \d+ · you are/i)).toBeTruthy();
    expect(screen.queryByRole('status', { name: /puzzle pack/i })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /warm-up/i }));
    fireEvent.click(await screen.findByRole('button', { name: /start warm-up/i }));
    expect(await screen.findByText(/puzzle \d+ · you are/i)).toBeTruthy();
    expect(screen.queryByRole('status', { name: /puzzle pack/i })).toBeNull();
  });

  it('reports an empty mode only after its puzzle lookup and keeps the Mistake Journal usable', async () => {
    const { services } = withPack({ status: 'NO_PACK', imported: 0, total: 0 });
    services.training.tactics.nextPuzzle = async () => null;
    renderUi(<TacticsScreen />, { services });
    expect(screen.queryByRole('status', { name: /puzzle pack/i })).toBeNull();
    expect(await screen.findByText(/puzzles are not ready/i)).toBeTruthy();
    expect(screen.getByText('No puzzles are available in this mode yet.')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /my mistakes/i }));
    expect(screen.queryByRole('status', { name: /puzzle pack/i })).toBeNull();
  });

  it('a failed import is reported with its reason', () => {
    const { services } = withPack({ status: 'FAILED', imported: 0, total: 0, error: 'disk full' });
    renderUi(<TacticsScreen />, { services });
    expect(screen.getByRole('alert', { name: /puzzle pack/i }).textContent).toMatch(/could not be prepared \(disk full\)/i);
  });
});

test('problem report opens the share sheet only after a tap and respects cancellation', async () => {
  const s = createDemoServices();
  const send = vi.fn(async () => ({ ok: false, cancelled: true, via: 'share' as const, fileName: '' }));
  s.files.exportProblemReport = send;
  renderUi(<SettingsScreen />, { services: s });
  fireEvent.click(await screen.findByText('Report a problem'));
  const button = await screen.findByRole('button', { name: 'Share problem report' });
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await screen.findByText('Sharing cancelled.')).toBeTruthy();
  expect(send).toHaveBeenCalledOnce();
});

test('problem report failures display an error instead of a success confirmation', async () => {
  const s = createDemoServices();
  s.files.exportProblemReport = async () => ({ok:false,via:'share',fileName:'',error:'Sharing unavailable.'});
  renderUi(<SettingsScreen />, {services:s});
  fireEvent.click(await screen.findByText('Report a problem'));
  fireEvent.click(await screen.findByRole('button',{name:'Share problem report'}));
  expect((await screen.findByRole('alert')).textContent).toContain('Sharing unavailable.');
});
