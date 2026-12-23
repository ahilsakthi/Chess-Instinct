import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Card, ErrorNote, Loading, Screen } from '../common/ui';
import { errorText, useAsync, useOnline } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { APP_NAME } from '../../shared/branding';
import { TrainingContentLoadError } from '../../data/seedContent';
import { useNav } from '../../ui/stores';

// Android can signal WebView connectivity before the native network is ready.
// Back off over 15 seconds, then leave manual retry available.
const reconnectDelays = [1000, 2000, 4000, 8000];

/** An account must be restored before mounting any screen that can read player data. */
export function AccountBoundary({ children }: { children: ReactNode }) {
  const { account, gameService, trainingRecovery } = useServices();
  const online = useOnline();
  const locked = useNav(state => state.locked);
  const [trainingError, setTrainingError] = useState(trainingRecovery?.message);
  const [reloadSafe, setReloadSafe] = useState(false);
  // The navigation lock is set by the board after mounting. Check the game
  // service first and fail closed when game state is still unknown.
  useEffect(() => {
    setReloadSafe(false);
    if (!trainingError || locked || !trainingRecovery) return;
    let current = true;
    void trainingRecovery.gameActive().then(active => {
      if (current) setReloadSafe(!active);
    }, () => { if (current) setReloadSafe(false); });
    return () => { current = false; };
  }, [trainingError, locked, trainingRecovery]);
  const data = useAsync(async () => account ? account.status() : null, [account, online]);
  const [operation, setOperation] = useState<'sign-in' | 'sync' | null>(null);
  const busy = operation !== null;
  const [error, setError] = useState<string | null>(null);
  const [legacyChoice, setLegacyChoice] = useState<{ playerId: string; label: string; changed: boolean; activeGame: boolean } | null>(null);
  const conflictDialog = useRef<HTMLDivElement>(null);
  const connected = online && data.data?.online !== false;
  const reconnectAttempt = useRef(0);
  useEffect(() => {
    if (!account || !online || connected) {
      reconnectAttempt.current = 0;
      return;
    }
    const delay = reconnectDelays[reconnectAttempt.current];
    if (data.loading || delay === undefined) return;
    const timer = window.setTimeout(() => {
      reconnectAttempt.current++;
      data.reload();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [account, online, connected, data.loading, data.reload]);
  const pauseForConnection = async () => {
    try {
      const game = await gameService.getActiveGame();
      if (game && game.clock.runningSince) await gameService.pause(game.id, 'BACKGROUNDED');
    } catch (e) { setError(`Your game could not pause. ${errorText(e)}`); }
  };
  useEffect(() => account?.subscribe(data.reload), [account, data.reload]);
  useEffect(() => { if (account && data.data?.player && !connected) void pauseForConnection(); }, [account, data.data?.player?.playerId, connected]); // eslint-disable-line react-hooks/exhaustive-deps
  // A conflict may arrive while the sign-in gate still hides its choices.
  useEffect(() => {
    if (connected && !busy && data.data?.cloud.phase === 'CONFLICT') {
      conflictDialog.current?.querySelector<HTMLButtonElement>('button')?.focus();
    }
  }, [data.data?.cloud.phase, busy, connected]);
  if (!account) return <>{children}</>;
  const act = async (fn: () => Promise<void>) => {
    if (busy) return;
    setOperation(data.data?.player ? 'sync' : 'sign-in'); setError(null);
    try { await fn(); setLegacyChoice(null); data.reload(); } catch (e) {
      if (e instanceof TrainingContentLoadError) { setTrainingError(e.message); return; }
      const choice = e as { code?: string; playerId?: string; accountLabel?: string; activeGame?: boolean } | null;
      if (choice?.code === 'LEGACY_ACCOUNT_CHOICE' && choice.playerId && choice.accountLabel) {
        setLegacyChoice({ playerId: choice.playerId, label: choice.accountLabel, changed: !!legacyChoice && legacyChoice.playerId !== choice.playerId, activeGame: choice.activeGame === true });
      } else {
        setLegacyChoice(null);
        setError(choice?.code === 'GOOGLE_PROVIDER_UNAVAILABLE'
          ? 'Check Google Play services. If this phone has no Google account, add one in Android Settings. Then try again.'
          : errorText(e));
      }
    } finally { setOperation(null); }
  };
  // Sign-in can publish the player before catalogue loading completes. Keep the
  // recovery action visible after that transition, without interrupting a live game.
  if (trainingError && !locked && (!trainingRecovery || reloadSafe)) return <main className="start-failure" role="alert">
    <p>{trainingError}</p>
    <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>Try again</button>
  </main>;
  if (data.loading && !data.data) return <main className="start-failure"><Loading what="Opening your account" /></main>;
  if (!data.data || !data.data.player) return <main className="start-failure sign-in">
    <img src="/favicon.svg" alt="" width="64" height="64" />
    <Screen title={APP_NAME}>
      {!connected ? <p role="status">Connect to the internet to sign in.</p>
        : error || data.error ? <ErrorNote error={error || data.error} />
        : !legacyChoice && <p>Sign in to the game.</p>}
      {legacyChoice ? <Card title="Keep the games on this phone?">
        <p role="status">{legacyChoice.changed ? 'Account changed. Choose again for ' : 'Selected account · '}<strong>{legacyChoice.label}</strong></p>
        <p>{legacyChoice.activeGame
          ? 'You have an unfinished game. Keep it with this account or choose another account.'
          : 'There are games here from before sign-in. Use them now or keep a copy for this account in Settings → Backup.'}</p>
        <div className="choice-list"><button type="button" className="btn" disabled={busy || !online} onClick={() => void act(() => account.signIn({ expectedPlayerId: legacyChoice.playerId, adoptLocalData: true }))}>Keep this phone’s games</button>
          {legacyChoice.activeGame
            ? <button type="button" className="btn" disabled={busy || !online} onClick={() => void act(() => account.signIn())}>Choose another account</button>
            : <button type="button" className="btn" disabled={busy || !online} onClick={() => void act(() => account.signIn({ expectedPlayerId: legacyChoice.playerId, adoptLocalData: false }))}>Use this account’s saved games</button>}</div>
      </Card> : <button type="button" className="btn btn-primary" disabled={busy || !online} onClick={() => void act(() => account.signIn())}>{busy ? 'Signing in…' : 'Sign in with Google'}</button>}
      {data.error && <button type="button" className="btn" onClick={data.reload}>Try again</button>}
    </Screen>
  </main>;
  // Identity arrives before Drive recovery finishes. Mount readers only after
  // sign-in settles, without interrupting an existing game for ordinary saves.
  if (operation === 'sign-in') {
    const { preview } = data.data.cloud;
    const games = preview?.playerId === data.data.player.playerId ? preview.games : [];
    if (!games.length) return <main className="start-failure"><Loading what="Restoring your games" /></main>;
    return <main className="restore-preview">
      <Screen title="Recent games">
        <p role="status">Restoring your games…</p>
        <ul>{games.map((game, i) => {
          const white = game.color === 'WHITE';
          const result = game.result === '*' ? 'No result' : game.result === '1/2-1/2' ? 'Draw'
            : (game.result === '1-0') === white ? 'Win' : 'Loss';
          return <li key={i}><div><strong><bdi>{game.opponent}</bdi></strong>
            <small>{white ? 'White' : 'Black'} · {game.date}</small></div><span>{result}</span></li>;
        })}</ul>
      </Screen>
    </main>;
  }
  if (!connected) return <main className="start-failure"><Screen title="Connect to keep playing">
    <p>Your games and progress are safe on this phone.</p>
    <ErrorNote error={error} />
    <button type="button" className="btn btn-primary" onClick={() => { setError(null); data.reload(); void pauseForConnection(); }}>Try again</button>
  </Screen></main>;
  const { player, cloud } = data.data;
  const saveError = cloud.message || error || 'Your games are safe on this phone. Saving to Drive failed.';
  return <div className="account-shell">
    <header className="account-header" style={cloud.phase === 'ERROR' ? { flexWrap: 'wrap', rowGap: 0 } : undefined}>
      {player.photoUrl && <img src={player.photoUrl} alt={player.name} referrerPolicy="no-referrer" />}
      <span style={{ flex: 1 }}>{player.name}</span>
      {cloud.phase === 'ERROR' ? <>
        <span id="account-save-warning" role="alert"
          style={{ order: 1, flexBasis: '100%', overflowWrap: 'anywhere', paddingBottom: '0.5em' }}>{saveError}</span>
        <button type="button" className="account-retry" aria-describedby="account-save-warning" title={saveError}
          disabled={busy || !online} onClick={() => void act(account.sync)}>Try saving again</button>
      </> : <span className="small muted" role="status">{cloud.phase === 'CHECKING' ? 'Checking Drive…' : cloud.phase === 'SYNCING' ? 'Saving your games…' : cloud.phase === 'PENDING' ? 'Waiting to save' : cloud.savedAt ? '✓ Saved' : ''}</span>}
    </header>
    <div className="account-content" inert={cloud.phase === 'CONFLICT'}>{children}</div>
    {cloud.phase === 'CONFLICT' && cloud.conflict && <div className="account-conflict" ref={conflictDialog} role="dialog" aria-modal="true" aria-labelledby="conflict-title" onKeyDown={(e) => {
      if (e.key !== 'Tab') return;
      const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
      const first = buttons[0], last = buttons.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    }}>
      <Card><h1 id="conflict-title">Choose your games</h1>
        <p>Two phones have different games. This phone has {cloud.conflict.phone.gameCount} games, the other has {cloud.conflict.cloud.gameCount}. Which one should I keep?</p>
        <p className="small muted">This phone saved {cloud.conflict.phone.savedAt}. The other saved {cloud.conflict.cloud.savedAt}.</p>
        <div className="choice-list"><button type="button" className="btn" disabled={busy} onClick={() => void act(() => account.resolveConflict('LOCAL'))}>Keep this phone’s {cloud.conflict.phone.gameCount} games</button>
          <button type="button" className="btn" disabled={busy} onClick={() => void act(() => account.resolveConflict('CLOUD'))}>Keep the other phone’s {cloud.conflict.cloud.gameCount} games</button></div>
        <ErrorNote error={error} />
      </Card>
    </div>}
  </div>;
}

export function AccountSettings() {
  const { account } = useServices();
  const data = useAsync(async () => account ? account.status() : null, [account]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => account?.subscribe(data.reload), [account, data.reload]);
  if (!account) return null;
  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); data.reload(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return <Card title="Your account">
    {data.loading && <Loading />}
    {data.data?.player && <p>{data.data.player.name}</p>}
    {data.data?.cloud.sheetUrl && <p><a href={data.data.cloud.sheetUrl} target="_blank" rel="noreferrer">Open your game log</a></p>}
    {data.data?.cloud.phase === 'ERROR' && <>
      <p className="error">Your last save did not finish. Your games are still on this phone.</p>
      {data.data.cloud.message && <p className="small">{data.data.cloud.message}</p>}
    </>}
    <ErrorNote error={error ?? data.error} />
    <div className="row"><button type="button" className="btn" disabled={busy} onClick={() => void act(account.sync)}>Save now</button>
      <button type="button" className="btn" disabled={busy} onClick={() => void act(account.signOut)}>Sign out of Google</button></div>
  </Card>;
}
