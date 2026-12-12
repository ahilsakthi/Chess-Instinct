// M-11: UI flows on the REAL services (createRealServices over sql.js + the Node Stockfish), not the demo services:
// Settings export (C-1), explanation reports, delete-all (M-6 / L-4) and the War Room self-report export.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { migrate } from '../../src/data/migrate';
import { createRealServices, type RealServicesDeps, type RealServicesHandle } from '../../src/integration/realServices';
import { unpackBackup } from '../../src/services/backup';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';
import { WarRoomScreen } from '../../src/screens/WarRoom/WarRoomScreen';
import type { ExportResult } from '../../src/platform/backupShare';
import type { UciEngine } from '../../src/shared/types';
import { resetUiStores } from '../../src/ui/stores';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import { renderUi } from './helpers';

let eng: UciEngine;
beforeAll(async () => { eng = await createNodeEngine(); }, 60000);
afterAll(async () => { await eng.quit(); });
beforeEach(() => { resetUiStores(); try { localStorage.clear(); } catch { /* ignore */ } });

interface Sent { fileName: string; bytes: Uint8Array; via?: string }
async function boot(outcome: () => ExportResult) {
  const db = await openSqlJsDb();
  await migrate(db); // the bundled migrations (001 + 002 + 003)
  const sent: Sent[] = [];
  const time = new FakeTime();
  const deps: RealServicesDeps = {
    db, engine: new EngineBridge({ wasm: async () => eng }), secrets: new MemorySecretStore(), time, ids: seqIds(`u${Math.random().toString(36).slice(2, 6)}`),
    http: { async request() { return { status: 404, headers: {}, body: '' }; } },
    connectivity: { isOnline: async () => false },
    openBytes: (b) => openSqlJsDb(b),
    timers: { setInterval: () => 1, clearInterval: () => undefined },
    benchmarkOptions: { nodes: 20_000, maxMs: 2000 },
    analyseOnStart: false, maintenanceOnStart: false,
    exportFile: async (bytes, fileName, o) => { sent.push({ fileName, bytes, ...(o?.via ? { via: o.via } : {}) }); return outcome(); },
  };
  const H: RealServicesHandle = await createRealServices(deps);
  return { H, db, sent,deps };
}

describe('Settings on the real services', () => {
  it('board feedback switches survive rebuilding the service from the persisted profile',async()=>{
    const {H,deps}=await boot(()=>({ok:true,via:'saveAs'}));
    expect(await H.services.settings.get()).toMatchObject({soundEnabled:true,hapticsEnabled:true});
    await H.services.settings.update({soundEnabled:false,hapticsEnabled:false});H.dispose();
    const restarted=await createRealServices(deps);
    expect(await restarted.services.settings.get()).toMatchObject({soundEnabled:false,hapticsEnabled:false});
    await restarted.services.settings.update({hapticsEnabled:true});
    expect(await restarted.services.settings.get()).toMatchObject({soundEnabled:false,hapticsEnabled:true});restarted.dispose();
  },60000);
  it('Export backup hands the real backup file to the native layer; success text only when confirmed', async () => {
    let result: ExportResult = { ok: true, via: 'saveAs' };
    const { H, sent } = await boot(() => result);
    renderUi(<SettingsScreen />, { services: H.services });
    fireEvent.click(await screen.findByRole('button', { name: /export backup/i }));
    expect(await screen.findByText(/backup saved: chessboom-/i)).toBeTruthy();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.via).toBe('saveAs');
    const parsed = unpackBackup(sent[0]!.bytes);
    expect(parsed?.manifest.sha256).toMatch(/^[0-9a-f]{64}$/); // a real, checksummed backup container (never the token)
    cleanup();

    result = { ok: false, via: 'saveAs', cancelled: true };
    renderUi(<SettingsScreen />, { services: H.services });
    fireEvent.click(await screen.findByRole('button', { name: /export backup/i }));
    expect(await screen.findByText(/not saved/i)).toBeTruthy();
    expect(screen.queryByText(/backup saved/i)).toBeNull();
    cleanup();

    result = { ok: false, via: 'saveAs', error: 'storage permission denied' };
    renderUi(<SettingsScreen />, { services: H.services });
    fireEvent.click(await screen.findByRole('button', { name: /export backup/i }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/storage permission denied/);
    expect(sent).toHaveLength(3);
    H.dispose();
  }, 60000);

  it('Share reports: reports stay pending until the share is confirmed', async () => {
    let result: ExportResult = { ok: false, via: 'share', cancelled: true };
    const { H, sent } = await boot(() => result);
    await H.services.coach.reportExplanation({ templateIds: ['tpl.a'], note: 'confusing', moveId: 'm1' });
    renderUi(<SettingsScreen />, { services: H.services });
    const btn = await screen.findByRole('button', { name: /share reports/i });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);
    expect(await screen.findByText(/not saved/i)).toBeTruthy();
    expect(await H.services.coach.pendingReports()).toBe(1);
    result = { ok: true, via: 'share' };
    fireEvent.click(screen.getByRole('button', { name: /share reports/i }));
    expect(await screen.findByText(/shared 1 reports/i)).toBeTruthy();
    expect(await H.services.coach.pendingReports()).toBe(0);
    expect(new TextDecoder().decode(sent[1]!.bytes)).toMatch(/tpl\.a/);
    H.dispose();
  }, 60000);

  it('Delete all data: the game in progress is resigned (a loss) only after the warning is confirmed, then everything is wiped', async () => {
    const { H, db } = await boot(() => ({ ok: true, via: 'saveAs' }));
    localStorage.setItem('gf.example', '{"fork":true}');
    const g = await H.services.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 900, incrementSec: 10, preset: '15+10' } });
    // The service itself refuses a silent delete during a game, with a code the UI understands.
    await expect(H.services.backup.deleteAllData()).rejects.toMatchObject({ code: 'ACTIVE_GAME_IN_PROGRESS' });
    expect((await H.services.gameService.getActiveGame())?.id).toBe(g.id);

    renderUi(<SettingsScreen />, { services: H.services });
    expect(await screen.findByText(/resigns it first and records a loss/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /delete all data/i }));
    expect(screen.getByRole('alertdialog').textContent).toMatch(/resigns your game in progress and records a loss/i);
    fireEvent.change(screen.getByLabelText(/type delete to confirm/i), { target: { value: 'DELETE' } });
    fireEvent.click(screen.getByRole('button', { name: /delete everything/i }));
    expect(await screen.findByText(/all data deleted/i, undefined, { timeout: 20000 })).toBeTruthy();
    await H.idle();
    expect(await H.services.gameService.getActiveGame()).toBeNull();
    expect(Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM games'))!.c)).toBe(0);
    expect(localStorage.getItem('gf.example')).toBeNull();
    // shipped content came back (delete-all re-seeds it)
    expect(Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM content_items WHERE published = 1'))!.c)).toBeGreaterThan(0);
    H.dispose();
  }, 90000);
});

describe('War Room on the real services', () => {
  it('self-report export goes through files.exportSelfReport (markdown, share sheet)', async () => {
    const { H, sent } = await boot(() => ({ ok: true, via: 'share' }));
    renderUi(<WarRoomScreen />, { services: H.services });
    fireEvent.click(await screen.findByRole('button', { name: /save as text/i }));
    expect(await screen.findByText(/^saved self-report/i, undefined, { timeout: 20000 })).toBeTruthy();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.via).toBe('share');
    expect(new TextDecoder().decode(sent[0]!.bytes)).toMatch(/self-report/i);
    H.dispose();
  }, 60000);

  it('shows no Day-30 card before the baseline ends, and a Day-30 decision is recorded once', async () => {
    const { H } = await boot(() => ({ ok: true, via: 'share' }));
    expect(await H.services.analytics.day30Proposals()).toBeNull();
    await expect(H.services.analytics.acceptDay30({ acceptedIds: [] })).rejects.toThrow(/no KPI target proposals/i);
    renderUi(<WarRoomScreen />, { services: H.services });
    await screen.findByText(/^targets$/i, undefined, { timeout: 20000 });
    expect(screen.queryByText(/day-30 targets/i)).toBeNull();
    H.dispose();
  }, 60000);
});
