// Mandatory in-app update (BRD D-26). Full-screen "Update now" when a newer version exists, the phone is online and no game
// is running. Offline or mid-game the app keeps working; the check repeats when the game ends or the phone comes online.
import { useCallback, useEffect, useRef, useState } from 'react';
import { androidReleaseName, plainNotes } from '../../platform/appUpdate';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import type { AppUpdatePhase, AppUpdateStatus } from '../../ui/services';

export function UpdateGate() {
  const { appUpdate } = useServices();
  const locked = useNav((n) => n.locked);
  const [status, setStatus] = useState<AppUpdateStatus>({ gate: 'NONE' });
  const [phase, setPhase] = useState<AppUpdatePhase | null>(null);
  const [needsPermission, setNeedsPermission] = useState(false);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const busy = useRef(false);
  const seq = useRef(0);

  const recheck = useCallback(async () => {
    if (!appUpdate || busy.current) return;
    const mine = ++seq.current;
    const next = await appUpdate.check();
    // A newer check superseded this one, or a game started while it was in flight: never show the blocking screen then.
    if (mine !== seq.current) return;
    setStatus(useNav.getState().locked && next.gate === 'BLOCK' ? { ...next, gate: 'ASK_LATER' } : next);
    if (next.gate !== 'NONE') setNeedsPermission(await appUpdate.needsInstallPermission());
  }, [appUpdate]);

  // On start, whenever a game ends (the lock lifts) and whenever the phone comes back online or the app returns to the front.
  useEffect(() => { if (!locked) void recheck(); }, [locked, recheck]);
  useEffect(() => {
    const again = () => { if (!useNav.getState().locked) void recheck(); };
    const onVisible = () => { if (document.visibilityState === 'visible') again(); };
    globalThis.addEventListener?.('online', again);
    document.addEventListener('visibilitychange', onVisible);
    return () => { globalThis.removeEventListener?.('online', again); document.removeEventListener('visibilitychange', onVisible); };
  }, [recheck]);

  if (!appUpdate) return null;

  // A release this phone is too old to install: one plain line the person can dismiss, never a blocking screen. The
  // install would fail with INSTALL_FAILED_OLDER_SDK, so a modal here could never be cleared.
  if (status.gate === 'NONE') {
    const notice = status.androidNotice;
    if (!notice || noticeDismissed) return null;
    return (
      <div className="update-banner" role="status">
        <span>This app now needs {androidReleaseName(notice.requiredSdk)}. You are on {androidReleaseName(notice.deviceSdk)}, so you can keep using this version.</span>
        <button type="button" className="btn btn-small" onClick={() => setNoticeDismissed(true)}>OK</button>
      </div>
    );
  }

  // Never over a live game, whatever an earlier check said.
  if (locked && status.gate === 'BLOCK') return null;

  const start = () => {
    busy.current = true;
    setPhase({ phase: 'DOWNLOADING', fraction: null });
    void appUpdate.start((p) => {
      setPhase(p);
      if (p.phase === 'FAILED' || p.phase === 'CANCELLED' || p.phase === 'DONE') busy.current = false;
    });
  };
  const allow = () => { void appUpdate.openInstallPermission(); };

  if (status.gate === 'ASK_LATER') {
    if (locked) return null;
    return (
      <div className="update-banner" role="status">
        <span>Update ready{status.versionName ? ` (${status.versionName})` : ''}. Needs internet.</span>
        <button type="button" className="btn btn-small" onClick={() => void recheck()}>Check now</button>
      </div>
    );
  }

  const downloading = phase?.phase === 'DOWNLOADING';
  const confirming = phase?.phase === 'CONFIRM';
  const pct = phase?.phase === 'DOWNLOADING' && phase.fraction !== null ? Math.round(phase.fraction * 100) : null;
  const notes = plainNotes(status.notes);

  return (
    <div className="update-gate" role="alertdialog" aria-modal="true" aria-labelledby="update-title">
      <div className="update-gate-body">
        <h1 id="update-title">Update available</h1>
        <p className="muted">{status.versionName ? `Version ${status.versionName}` : 'A new version'}{status.sizeMb ? ` · ${status.sizeMb} MB` : ''}</p>
        {notes.length > 0 && <ul className="update-notes">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
        {downloading && (
          <div className="update-progress" role="progressbar" aria-label="Downloading update" {...(pct !== null ? { 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 } : {})}>
            <div className="update-progress-bar" style={{ width: `${pct ?? 8}%` }} />
          </div>
        )}
        {downloading && <p className="muted">{pct !== null ? `Downloading… ${pct}%` : 'Downloading…'}</p>}
        {confirming && <p>Tap <strong>Install</strong> in the Android window.</p>}
        {confirming && <button type="button" className="btn btn-block" onClick={start}>Show it again</button>}
        {phase?.phase === 'FAILED' && <p role="alert" className="update-error">{phase.message}</p>}
        {phase?.phase === 'CANCELLED' && <p role="alert">The update was cancelled. It is needed to keep using the app.</p>}
        {!downloading && !confirming && needsPermission && (
          <>
            <p>One quick step: allow Chess Instinct to install its own updates. You only do this once.</p>
            <button type="button" className="btn btn-primary btn-big btn-block" onClick={allow}>Allow updates</button>
            <button type="button" className="btn btn-block" onClick={() => void recheck()}>I have allowed it</button>
          </>
        )}
        {!downloading && !confirming && !needsPermission && (
          <button type="button" className="btn btn-primary btn-big btn-block" onClick={start}>Update now</button>
        )}
        {downloading && <button type="button" className="btn btn-block" onClick={() => void appUpdate.cancel()}>Cancel</button>}
      </div>
    </div>
  );
}
