// BRD D-26: the mandatory in-app update screen (UI) and the real-services update service (policy wiring).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../src/App';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';
import type { AppUpdatePhase, AppUpdateService, AppUpdateStatus } from '../../src/ui/services';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { migrate } from '../../src/data/migrate';
import { createRealServices } from '../../src/integration/realServices';
import { createAppUpdater } from '../../src/platform/appUpdate';
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { EngineBridge } from '../../src/engine/engineBridge';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import type { UciEngine } from '../../src/shared/types';

beforeEach(() => resetUiStores());

function fake(status: AppUpdateStatus, opts: { permission?: boolean } = {}) {
  const calls: string[] = [];
  let emit: (p: AppUpdatePhase) => void = () => undefined;
  const svc: AppUpdateService = {
    async check() { calls.push('check'); return status; },
    async needsInstallPermission() { return opts.permission ?? false; },
    async openInstallPermission() { calls.push('permission'); },
    async start(onPhase) { calls.push('start'); emit = onPhase; onPhase({ phase: 'DOWNLOADING', fraction: 0.4 }); },
    async cancel() { calls.push('cancel'); },
  };
  return { svc, calls, emit: (p: AppUpdatePhase) => emit(p) };
}
const withUpdate = (svc: AppUpdateService) => ({ ...createDemoServices(), appUpdate: svc });

test('no update service (browser demo): no update screen', async () => {
  render(<App services={createDemoServices()} />);
  await screen.findByRole('heading', { level: 1, name: 'Today' });
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

test('newer version, online, idle: full-screen Update now that cannot be dismissed', async () => {
  const f = fake({ gate: 'BLOCK', versionName: 'v1.2.0', notes: '## New\n- faster', sizeMb: 70 });
  render(<App services={withUpdate(f.svc)} />);
  const dlg = await screen.findByRole('alertdialog');
  expect(dlg.textContent).toMatch(/Version v1\.2\.0 · 70 MB/);
  expect(dlg.textContent).not.toMatch(/[#*]/);
  // The gate itself offers no way out (the Today screen behind it has its own "Not now", so scope the check to the dialog).
  expect(within(dlg).queryByRole('button', { name: /later|skip|close|not now/i })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Update now' }));
  await waitFor(() => expect(f.calls).toContain('start'));
  expect(await screen.findByText(/Downloading… 40%/)).toBeTruthy();
  act(() => f.emit({ phase: 'CONFIRM' }));
  expect(await screen.findByText(/Install/)).toBeTruthy();
  act(() => f.emit({ phase: 'FAILED', message: 'The download stopped.' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/stopped/);
  expect(screen.getByRole('button', { name: 'Update now' })).toBeTruthy(); // try again; the gate stays
});

test('the update screen shows the what-is-new bullets only: no sideload text, source link or checksums', async () => {
  // What v1.0.16 published, plus the bullets v1.0.17 will carry: only the bullets may reach the screen.
  const notes = [
    'Install the **arm64-v8a** APK on your phone (see docs/SIDELOAD.md), then run docs/SMOKE_TEST.md.',
    'Source code (GPLv3, includes Stockfish): https://github.com/ahilsakthi/Chess-Instinct/tree/v1.0.16',
    'SHA-256 checksums are in SHA256SUMS.txt.',
    '- Review names the move that cost you the game, and what to play instead.',
    '- Four tabs: Play, Today, Train, Progress.',
    'android-floor: 34',
  ].join('\n');
  const f = fake({ gate: 'BLOCK', versionName: 'v1.0.16', notes });
  render(<App services={withUpdate(f.svc)} />);
  const dlg = await screen.findByRole('alertdialog');
  const list = dlg.querySelector('.update-notes') as HTMLElement;
  const items = within(list).getAllByRole('listitem').map((li) => li.textContent);
  expect(items).toEqual([
    'Review names the move that cost you the game, and what to play instead.',
    'Four tabs: Play, Today, Train, Progress.',
  ]);
  expect(dlg.textContent).not.toMatch(/arm64|APK|SIDELOAD|SMOKE_TEST|docs\/|https?:|android-floor|Source code|SHA-256|GPLv3/);
});

test('a release body with no bullets shows no list at all, and the dialog still installs', async () => {
  const notes = 'Install the **arm64-v8a** APK on your phone (see docs/SIDELOAD.md), then run docs/SMOKE_TEST.md.\nandroid-floor: 34';
  const f = fake({ gate: 'BLOCK', versionName: 'v1.0.16', notes });
  render(<App services={withUpdate(f.svc)} />);
  const dlg = await screen.findByRole('alertdialog');
  expect(dlg.querySelector('.update-notes')).toBeNull();
  fireEvent.click(within(dlg).getByRole('button', { name: 'Update now' }));
  await waitFor(() => expect(f.calls).toContain('start'));
});

test('first update asks for the one-time install permission before Update now', async () => {
  const f = fake({ gate: 'BLOCK', versionName: 'v1.2.0' }, { permission: true });
  render(<App services={withUpdate(f.svc)} />);
  expect(screen.queryByRole('button', { name: 'Update now' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'Allow updates' }));
  expect(f.calls).toContain('permission');
});

test('offline or mid-game: a quiet banner only, the app keeps working', async () => {
  const f = fake({ gate: 'ASK_LATER', versionName: 'v1.2.0' });
  render(<App services={withUpdate(f.svc)} />);
  expect(await screen.findByText(/Update ready.*Needs internet/)).toBeTruthy();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.getByRole('navigation', { name: 'Main' })).toBeTruthy();
});

test('a BLOCK result that arrives after a game started never covers the live game', async () => {
  const f = fake({ gate: 'BLOCK', versionName: 'v1.2.0' });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => { release = r; });
  const slow: AppUpdateService = { ...f.svc, async check() { await gate; return { gate: 'BLOCK', versionName: 'v1.2.0' }; } };
  const s = withUpdate(slow);
  render(<App services={s} />);
  const nav = screen.getByRole('navigation', { name: 'Main' });
  fireEvent.click(within(nav).getByRole('button', { name: 'Play' }));
  const main = screen.getByRole('main');
  await waitFor(() => expect((within(main).getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(within(main).getByRole('button', { name: 'Play' }));
  await screen.findByRole('button', { name: /resign/i });
  await act(async () => { release(); await gate; });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.getByRole('button', { name: /resign/i })).toBeTruthy();
});

test('the Android confirmation step has a way out', async () => {
  const f = fake({ gate: 'BLOCK', versionName: 'v1.2.0' });
  render(<App services={withUpdate(f.svc)} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Update now' }));
  act(() => f.emit({ phase: 'CONFIRM' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Show it again' }));
  await waitFor(() => expect(f.calls.filter((c) => c === 'start')).toHaveLength(2));
});

// ---- real services wiring (policy inputs come from the real game / lock / connectivity state) ----
let eng: UciEngine;
beforeAll(async () => { eng = await createNodeEngine(); }, 60000);
afterAll(async () => { await eng.quit(); });

const releaseJson = (tag: string) => JSON.stringify({
  tag_name: tag, draft: false, prerelease: false, body: 'Notes',
  assets: [
    { name: `chessboom-${tag}-arm64-v8a.apk`, size: 73_400_320, browser_download_url: `https://github.com/ahilsakthi/Chess-Instinct/releases/download/${tag}/chessboom-${tag}-arm64-v8a.apk` },
    { name: 'SHA256SUMS.txt', size: 200, browser_download_url: `https://github.com/ahilsakthi/Chess-Instinct/releases/download/${tag}/SHA256SUMS.txt` },
  ],
});

async function realWith(opts: { online: boolean; installed: number; tag: string }) {
  const db = await openSqlJsDb();
  await migrate(db);
  const sha = 'a'.repeat(64);
  const events: string[] = [];
  const plugin = {
    async getInstalledVersion() { return { versionCode: opts.installed, versionName: 'v1.0.0' }; },
    async canInstall() { return { allowed: true }; },
    async openInstallSettings() { events.push('settings'); },
    async download() { events.push('download'); return { size: 1, sha256: sha, host: 'x' }; },
    async install() { events.push('install'); return { started: true, sessionId: 1 }; },
    async cancelDownload() { events.push('cancel'); },
    async addListener(_e: string, fn: (x: never) => void) { (plugin as { fn?: unknown }).fn = fn; return { remove: async () => undefined }; },
  };
  const H = await createRealServices({
    db, engine: new EngineBridge({ wasm: async () => eng }), secrets: new MemorySecretStore(), time: new FakeTime(), ids: seqIds(`v${Math.random().toString(36).slice(2, 6)}`),
    http: { async request(r) {
      if (r.url.endsWith('/releases/latest')) return { status: 200, headers: {}, body: releaseJson(opts.tag) };
      return { status: 200, headers: {}, body: `${sha}  chessboom-${opts.tag}-arm64-v8a.apk\n` };
    } },
    connectivity: { isOnline: async () => opts.online },
    openBytes: (b) => openSqlJsDb(b), timers: { setInterval: () => 1, clearInterval: () => undefined },
    benchmarkOptions: { nodes: 20_000, maxMs: 2000 }, analyseOnStart: false, maintenanceOnStart: false,
    updater: createAppUpdater(plugin as never, () => true),
  });
  return { H, events, plugin };
}

describe('real services: update policy wiring', () => {
  it('online, idle, newer -> BLOCK, with version and size', async () => {
    const { H } = await realWith({ online: true, installed: 1_000_000, tag: 'v1.1.0' });
    const st = await H.services.appUpdate!.check();
    expect(st).toMatchObject({ gate: 'BLOCK', versionName: 'v1.1.0', sizeMb: 70 });
  });
  it('offline -> ASK_LATER (never blocks without a network)', async () => {
    const { H } = await realWith({ online: false, installed: 1_000_000, tag: 'v1.1.0' });
    expect((await H.services.appUpdate!.check()).gate).toBe('ASK_LATER');
  });
  it('a game in progress -> ASK_LATER', async () => {
    const { H } = await realWith({ online: true, installed: 1_000_000, tag: 'v1.1.0' });
    await H.services.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_MASTER', playerColor: 'WHITE', timeControl: { initialSec: 900, incrementSec: 10, preset: '15+10' } });
    expect((await H.services.appUpdate!.check()).gate).toBe('ASK_LATER');
  });
  it('same version -> NONE', async () => {
    const { H } = await realWith({ online: true, installed: 1_001_000, tag: 'v1.1.0' });
    expect((await H.services.appUpdate!.check()).gate).toBe('NONE');
  });
  it('start downloads (hash verified natively), then installs, and reports Install confirmation', async () => {
    const { H, events, plugin } = await realWith({ online: true, installed: 1_000_000, tag: 'v1.1.0' });
    const u = H.services.appUpdate!;
    await u.check();
    const seen: string[] = [];
    await u.start((p) => seen.push(p.phase));
    expect(events).toEqual(['download', 'install']);
    (plugin as unknown as { fn: (r: unknown) => void }).fn({ status: 'pending_user_action', code: 0, message: '' });
    expect(seen).toContain('CONFIRM');
  });
  it('without the native plugin there is no update service', async () => {
    const db = await openSqlJsDb(); await migrate(db);
    const H = await createRealServices({
      db, engine: new EngineBridge({ wasm: async () => eng }), secrets: new MemorySecretStore(), time: new FakeTime(), ids: seqIds('w1'),
      http: { async request() { return { status: 404, headers: {}, body: '' }; } }, connectivity: { isOnline: async () => true },
      openBytes: (b) => openSqlJsDb(b), timers: { setInterval: () => 1, clearInterval: () => undefined },
      benchmarkOptions: { nodes: 20_000, maxMs: 2000 }, analyseOnStart: false, maintenanceOnStart: false,
      updater: createAppUpdater({} as never, () => false),
    });
    expect(H.services.appUpdate).toBeUndefined();
  });
});
