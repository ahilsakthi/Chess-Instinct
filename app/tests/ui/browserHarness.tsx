// Local-only visual verification entry. Real SQLite, training and engine; no Google sign-in or external HTTP.
import { createRoot } from 'react-dom/client';
import { App } from '../../src/App';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { migrate } from '../../src/data/migrate';
import { createRealServices } from '../../src/integration/realServices';
import { EngineBridge } from '../../src/engine/engineBridge';
import { exportFile } from '../../src/platform/backupShare';
import { wasmEngineFactory, type WorkerLike } from '../../src/engine/wasmEngine';
import sqlWasm from 'sql.js/dist/sql-wasm-browser.wasm?url';
import stockfishJs from 'stockfish/bin/stockfish-19-lite-single.js?url';
import stockfishWasm from 'stockfish/bin/stockfish-19-lite-single.wasm?url';
import '@lichess-org/chessground/assets/chessground.base.css';
import '../../src/styles.css';
import '../../src/styles/v15.css';
import '../../src/styles/board-brand.css';

async function start(): Promise<void> {
  const db = await openSqlJsDb(undefined, { locateFile: () => sqlWasm });
  await migrate(db);
  const secrets = new Map<string, string>();
  const engine = new EngineBridge({ wasm: wasmEngineFactory(() => new Worker(`${stockfishJs}#${encodeURIComponent(stockfishWasm)}`) as unknown as WorkerLike) });
  const h = await createRealServices({ db, engine, beginnerFeatures: true, exportFile,
    secrets: { get: async (key) => secrets.get(key) ?? null, set: async (key, value) => { secrets.set(key, value); }, remove: async (key) => { secrets.delete(key); } },
    http: { request: async () => ({ status: 404, headers: {}, body: 'External HTTP is disabled in this local UI test.' }) },
    connectivity: { isOnline: async () => true }, openBytes: (bytes) => openSqlJsDb(bytes, { locateFile: () => sqlWasm }),
    analyseOnStart: false, maintenanceOnStart: false,
  });
  h.services.isDemo = true;
  // Explicit browser-only fixture for mandatory-dialog focus/keyboard checks; not a production entry.
  if (new URLSearchParams(location.search).get('mode') === 'update') h.services.appUpdate = {
    check: async () => ({ gate: 'BLOCK',versionName: 'Verification' }),needsInstallPermission: async () => true,
    openInstallPermission: async () => undefined,start: async () => undefined,cancel: async () => undefined,
  };
  const dark = new URLSearchParams(location.search).get('theme') === 'dark';
  await h.services.settings.update({ theme: dark ? 'dark' : 'light' });
  createRoot(document.getElementById('root')!).render(<App services={h.services} />);
}
void start().catch((error: unknown) => { document.getElementById('root')!.textContent = `Local verification could not start: ${error instanceof Error ? error.message : String(error)}`; });
