import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';
import { ResearchScreen } from '../../src/screens/Research/ResearchScreen';
import { PlanScreen } from '../../src/screens/Plan/PlanScreen';
import { TodayScreen } from '../../src/screens/Today/TodayScreen';
import { TrainScreen } from '../../src/screens/Train/TrainScreen';
import { App } from '../../src/App';
import { pickFile } from '../../src/platform/backupShare';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { recorder, renderUi } from './helpers';
import { playUci } from '../../src/domain/drawRules';
import { START_FEN } from '../../src/ui/chess';
import { DEFAULT_ANALYSIS_LAB_SETTINGS } from '../../src/domain/analysisLab';
import type { StudyTree } from '../../src/services/studyService';

vi.mock('../../src/platform/backupShare',async (original) => ({ ...await original<typeof import('../../src/platform/backupShare')>(),pickFile: vi.fn() }));
beforeEach(() => { resetUiStores(); vi.mocked(pickFile).mockReset(); });

test('BLUE-01 selecting a backup only stages it; cancelling writes nothing', async () => {
  const s = createDemoServices(); s.backup.restore = vi.fn(async () => ({ ok: true,message: 'Restored.' }));
  const copy = vi.spyOn(s.files, 'exportBackup').mockResolvedValue({ ok: true, via: 'saveAs', fileName: 'recovery.gfbak' });
  vi.mocked(pickFile).mockResolvedValue({ name: 'family-games.gfbak',bytes: new Uint8Array([1,2]) });
  renderUi(<SettingsScreen />, { services: s });
  fireEvent.click(await screen.findByRole('button',{ name: 'Restore from file' }));
  await screen.findByText('family-games.gfbak');
  fireEvent.click(screen.getByRole('button',{ name: 'Save a copy first' }));
  await screen.findByText('Backup saved: recovery.gfbak');
  expect(copy).toHaveBeenCalledOnce();
  expect(s.backup.restore).not.toHaveBeenCalled();
  expect(screen.getByText(/replace the games, training progress and settings/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{ name: 'Cancel restore' }));
  expect(s.backup.restore).not.toHaveBeenCalled();
  expect(screen.queryByRole('button',{ name: 'Replace with this backup' })).toBeNull();
});

test('BLUE-01 replacement needs its own explicit confirmation', async () => {
  const s = createDemoServices(), bytes = new Uint8Array([4,5]);
  s.backup.restore = vi.fn(async () => ({ ok: true,message: 'Restored safely.' }));
  vi.mocked(pickFile).mockResolvedValue({ name: 'chosen.gfbak',bytes });
  renderUi(<SettingsScreen />, { services: s });
  fireEvent.click(await screen.findByRole('button',{ name: 'Restore from file' }));
  fireEvent.click(await screen.findByRole('button',{ name: 'Replace with this backup' }));
  expect(await screen.findByText('Restored safely.')).toBeTruthy();
  expect(s.backup.restore).toHaveBeenCalledWith(bytes);
});

test('BLUE-01 legacy adoption is never preselected and a failed restore keeps the staged file', async () => {
  const s = createDemoServices(), bytes = new Uint8Array([7,8]);
  s.account = { status: async () => ({ player: { subject: 'x',playerId: 'p',name: 'Player' },cloud: { phase: 'IDLE',pending: 0,savedAt: null,sheetUrl: null } }),subscribe: () => () => undefined,signIn: async () => undefined,signOut: async () => undefined,sync: async () => undefined,resolveConflict: async () => undefined };
  s.backup.restore = vi.fn(async () => ({ ok: false,message: 'This backup needs an explicit choice to keep old games with this account.' }));
  vi.mocked(pickFile).mockResolvedValue({ name: 'legacy.gfbak',bytes });
  renderUi(<SettingsScreen />, { services: s });
  fireEvent.click(await screen.findByRole('button',{ name: 'Restore from file' }));
  const adoption = await screen.findByRole('checkbox',{ name: /This backup is from before Google sign-in/ });
  expect((adoption as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByRole('button',{ name: 'Replace with this backup' }));
  await screen.findByText('This backup needs an explicit choice to keep old games with this account.');
  expect(s.backup.restore).toHaveBeenLastCalledWith(bytes);
  fireEvent.click(adoption);
  fireEvent.click(screen.getByRole('button',{ name: 'Replace with this backup' }));
  await waitFor(() => expect(s.backup.restore).toHaveBeenLastCalledWith(bytes,{ adoptLegacyData: true }));
  expect(screen.getByText('legacy.gfbak')).toBeTruthy();
});

test('BLUE-07 backup status uses the canonical confirmation and never advances for cancelled export', async () => {
  const s = createDemoServices(); let savedAt: string | null = null;
  s.backup.lastSuccessfulExport = vi.fn(async () => savedAt ? { savedAt } : null);
  let saved = false;
  s.files.exportBackup = async () => {
    if (saved) { savedAt = new Date(Date.now() - 3 * 86_400_000).toISOString(); return { ok: true,via: 'saveAs',fileName: 'confirmed.gfbak' }; }
    return { ok: false,via: 'saveAs',cancelled: true,fileName: 'generated.gfbak' };
  };
  renderUi(<SettingsScreen />, { services: s });
  await screen.findByText('No saved backup is recorded on this phone.');
  fireEvent.click(screen.getByRole('button',{ name: 'Export backup' }));
  await screen.findByText(/not saved/i);
  expect(s.backup.lastSuccessfulExport).toHaveBeenCalledTimes(1);
  expect(screen.getByText('No saved backup is recorded on this phone.')).toBeTruthy();
  saved = true; fireEvent.click(screen.getByRole('button',{ name: 'Export backup' }));
  expect(await screen.findByText(/3 days ago/)).toBeTruthy();
  expect(s.backup.lastSuccessfulExport).toHaveBeenCalledTimes(2);
});

test('BLUE-02 saved study stays White-oriented through e4/e5 and navigation', async () => {
  const s = createDemoServices(), now = '2026-12-11T00:00:00Z';
  const tree: StudyTree = { study: { id: 's',title: 'Study',rootFen: START_FEN,sourceGameId: null,createdAt: now,updatedAt: now },nodes: [{ id: 'root',studyId: 's',parentId: null,uci: null,san: null,fen: START_FEN,comment: '',evaluations: [] }] };
  s.study = { tree: async () => tree, sources: () => [], analysisSettings: async () => ({ ...DEFAULT_ANALYSIS_LAB_SETTINGS }), addMove: async (_s: string,parentId: string,uci: string) => {
    const parent = tree.nodes.find((n) => n.id === parentId)!;
    const next = { id: uci,studyId: 's',parentId,uci,san: uci === 'e2e4' ? 'e4' : 'e5',fen: playUci(parent.fen,uci),comment: '',evaluations: [] }; tree.nodes.push(next); return next;
  } } as unknown as NonNullable<typeof s.study>;
  useNav.setState({ params: { studyId: 's' } }); const r = recorder(); renderUi(<ResearchScreen />, { services: s,adapter: r.factory });
  await screen.findByRole('button',{ name: 'Analyse position' });
  const e4 = playUci(START_FEN, 'e2e4');
  await waitFor(() => expect(r.last()?.fen).toBe(START_FEN));
  await act(async () => { r.last().movable!.events!.after!('e2','e4',{} as never); });
  await waitFor(() => expect(r.last().fen).toBe(e4));
  expect(r.last().orientation).toBe('white');
  await act(async () => { r.last().movable!.events!.after!('e7','e5',{} as never); });
  await waitFor(() => expect(r.last().fen).toBe(playUci(e4, 'e7e5')));
  expect(r.last().orientation).toBe('white');
  fireEvent.click(screen.getByRole('button',{ name: 'Previous position' }));
  await waitFor(() => expect(r.last().fen).toBe(e4));
  expect(r.last().orientation).toBe('white');
});

test('BLUE-03 mandatory update places and traps focus while the underlying app is inert', async () => {
  const s = createDemoServices(); s.appUpdate = { check: async () => ({ gate: 'BLOCK' }),needsInstallPermission: async () => true,openInstallPermission: async () => undefined,start: async () => undefined,cancel: async () => undefined };
  renderUi(<App services={s} />);
  const dialog = await screen.findByRole('alertdialog'), buttons = within(dialog).getAllByRole('button');
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  expect(document.querySelector('.app-main')?.hasAttribute('inert')).toBe(true);
  expect(document.querySelector('.bottom-nav')?.hasAttribute('inert')).toBe(true);
  buttons.at(-1)!.focus(); fireEvent.keyDown(dialog,{ key: 'Tab' }); expect(document.activeElement).toBe(buttons[0]);
  fireEvent.keyDown(dialog,{ key: 'Tab',shiftKey: true }); expect(document.activeElement).toBe(buttons.at(-1));
});

test('BLUE-04 Lichess status error is visible and retries rather than showing a signed-out state', async () => {
  const s = createDemoServices(), status = s.lichess.status;
  s.lichess.status = vi.fn().mockRejectedValueOnce(new Error('Account status unavailable')).mockImplementation(status);
  renderUi(<SettingsScreen />, { services: s });
  expect(await screen.findByText('Account status unavailable')).toBeTruthy();
  expect(screen.queryByRole('button',{ name: 'Sign in with Lichess' })).toBeNull();
  fireEvent.click(screen.getByRole('button',{ name: 'Retry Lichess status' }));
  expect(await screen.findByRole('button',{ name: 'Sign in with Lichess' })).toBeTruthy();
});

test('BLUE-05 rejected Plan completion keeps the step open and shows its error', async () => {
  const s = createDemoServices(); s.plans.completeStep = vi.fn(async () => { throw new Error('Could not save the step'); });
  renderUi(<PlanScreen />, { services: s });
  fireEvent.click((await screen.findAllByRole('button',{ name: 'Mark done' }))[0]!);
  expect(await screen.findByText('Could not save the step')).toBeTruthy();
  expect(screen.getAllByRole('button',{ name: 'Mark done' }).length).toBeGreaterThan(0);
});

test('BLUE-05 rejected legacy Skip remains visible and shows its error', async () => {
  const s = createDemoServices(); s.training.calibration.skip = vi.fn(async () => { throw new Error('Could not save that choice'); });
  renderUi(<TodayScreen />, { services: s });
  fireEvent.click(await screen.findByRole('button',{ name: 'Not now' }));
  expect(await screen.findByText('Could not save that choice')).toBeTruthy();
  expect(screen.getByRole('button',{ name: 'Not now' })).toBeTruthy();
});

test.each([['My openings','openings','srs'],['After games','tactics','journal'],['New ideas','openings','arsenals']])('BLUE-06 %s targets the exact counted legacy data with beginner services enabled',async (label,route,tab) => {
  const s = createDemoServices(); s.practice = {} as NonNullable<typeof s.practice>;
  renderUi(<TrainScreen />, { services: s });
  fireEvent.click(screen.getByText(/^Reviews due/));
  fireEvent.click(await screen.findByRole('button',{ name: new RegExp(`^${label}`) }));
  expect(useNav.getState().route).toBe(route); expect(useNav.getState().params.tab).toBe(tab);
});
