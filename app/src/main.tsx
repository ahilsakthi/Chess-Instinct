import { StrictMode, useState } from 'react';
import type { Root } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import '@lichess-org/chessground/assets/chessground.base.css';
import './styles.css';
import './styles/v15.css';
import './styles/board-brand.css';
import { APP_NAME } from './shared/branding';
import { TrainingContentLoadError } from './data/seedContent';
import type { AppServices } from './ui/services';
import { resolveServices } from './integration/resolveServices';

// Services: see integration/resolveServices.ts (native builds ignore an injected window.__GF_SERVICES__, L-3).
const getServices = (): Promise<AppServices> => resolveServices({
  native: Capacitor.isNativePlatform(),
  injected: (globalThis as { __GF_SERVICES__?: AppServices }).__GF_SERVICES__,
  createNative: async () => {
    const database = import('./integration/nativeStartup').then(module => module.openStartupDatabase());
    // Observe failures immediately, even if the larger module is still loading.
    const [, native] = await Promise.all([
      database,
      import('./integration/nativeBootstrap').then(module => module.createNativeServices(database)),
    ]);
    return native.services;
  },
  createDemo: async () => (await import('./ui/demoServices')).createDemoServices(),
});

const container = document.getElementById('root')!;
let root: Root;
let attempts = 0;

/**
 * Shown when the app cannot open its saved data. It used to be a dead end with no way out, which on the phone means
 * uninstalling - the one thing that really would lose his games. So: say plainly that nothing is deleted, offer a retry
 * (most failures here are the storage engine not being ready yet), and keep the technical detail available but folded away.
 */
function StartFailure({ message, attempts, onRetry }: { message: string; attempts: number; onRetry(): void }) {
  const [details, setDetails] = useState(false);
  return (
    <div role="alert" className="start-failure">
      <h1>{APP_NAME} could not open your saved data</h1>
      <p>Your games, opening sets and progress are still on this phone. Nothing has been deleted.</p>
      <p>This usually clears on its own. Tap Try again. If it does not work, close the app completely and open it again.</p>
      <button type="button" className="btn btn-primary btn-big" onClick={onRetry}>Try again</button>
      <p className="small muted">Tried {attempts} {attempts === 1 ? 'time' : 'times'} so far.</p>
      <button type="button" className="btn small" onClick={() => setDetails((d) => !d)}>{details ? 'Hide details' : 'Show details'}</button>
      {details && <p className="small muted" style={{ wordBreak: 'break-word' }}>{message}</p>}
    </div>
  );
}

function showApp(services: AppServices, App: typeof import('./App').App) {
  performance.mark('chess:services-ready');
  performance.measure('chess:services', 'chess:boot', 'chess:services-ready');
  // The account check can render a loading state first. Mark the first screen commit
  // (including sign-in or offline), without recording the route or any account data.
  const observer = new MutationObserver(() => {
    if (!container.querySelector('.app-main, .start-failure .screen')) return;
    observer.disconnect();
    performance.mark('chess:screen-ready');
    performance.measure('chess:startup', 'chess:boot', 'chess:screen-ready');
  });
  observer.observe(container, { childList: true, subtree: true });
  root.render(<StrictMode><App services={services} /></StrictMode>);
}

function startFailed(e: unknown) {
  performance.mark('chess:boot-failed');
  attempts += 1;
  // A failed module import can stay cached for the lifetime of this WebView document.
  if (e instanceof TrainingContentLoadError) {
    root.render(<main className="start-failure" role="alert">
      <p>{e.message}</p>
      <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>Try again</button>
    </main>);
    return;
  }
  root.render(<StartFailure message={e instanceof Error ? e.message : String(e)} attempts={attempts} onRetry={() => boot()} />);
}

// Load the screens alongside the platform services. A screen import failure can
// be retried without opening a second database or registering duplicate listeners.
let servicesReady: Promise<AppServices> | undefined;
function boot() {
  performance.mark('chess:boot');
  servicesReady ??= getServices().catch((error: unknown) => {
    servicesReady = undefined;
    throw error;
  });
  // Let SQLite start before parsing the renderer. A service failure still
  // needs the renderer for its normal retry screen.
  const renderer = import('react-dom/client').then(({ createRoot }) => {
    root ??= createRoot(container);
  });
  void Promise.all([servicesReady, import('./App'), renderer]).then(
    ([services, { App }]) => showApp(services, App),
    error => renderer.then(() => startFailed(error), () => {
      // A failed module import stays cached until the WebView reloads.
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-primary btn-big';
      retry.textContent = 'Could not open Chess Boy. Try again';
      retry.onclick = () => window.location.reload();
      container.replaceChildren(retry);
    }),
  );
}

boot();
