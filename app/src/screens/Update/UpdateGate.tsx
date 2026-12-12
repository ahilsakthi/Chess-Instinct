// Mandatory in-app update (BRD D-26). A confirmed update gates the next game. The check repeats when a game ends,
// the phone comes online or the app returns to the foreground.
import { useCallback, useEffect, useRef, useState } from 'react';
import { androidReleaseName, plainNotes } from '../../platform/appUpdate';
import { APP_NAME } from '../../shared/branding';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import type { AppUpdatePhase, AppUpdateStatus } from '../../ui/services';

const preparingUpdate = (phase: AppUpdatePhase['phase'] | null) => phase === 'BACKING_UP' || phase === 'BACKUP_SAVED' || phase === 'DOWNLOADING';

export function UpdateGate() {
  const { appUpdate } = useServices();
  const locked = useNav((n) => n.locked);
  const [status, setStatus] = useState<AppUpdateStatus>({ gate: 'NONE' });
  const [phase, setPhase] = useState<AppUpdatePhase | null>(null);
  const [backupSaved, setBackupSaved] = useState(false);
  const [permission, setPermission] = useState<'CHECKING' | 'NEEDED' | 'GRANTED' | 'FAILED'>('CHECKING');
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const checkedStatus = useRef<AppUpdateStatus>({ gate: 'NONE' });
  const checkSequence = useRef(0);
  const attemptSequence = useRef(0);
  const currentPhase = useRef<AppUpdatePhase['phase'] | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const blocking = !!appUpdate && status.gate === 'BLOCK' && !locked;
  useEffect(() => {
    if (!blocking || !dialog.current) return;
    const modal = dialog.current, previousFocus = document.activeElement as HTMLElement | null;
    const previousInert = new Map<HTMLElement,boolean>();
    // Only siblings are isolated: an inert ancestor would also disable the update itself.
    for (let branch: HTMLElement | null = modal; branch?.parentElement; branch = branch.parentElement) {
      for (const sibling of branch.parentElement.children) if (sibling !== branch && sibling instanceof HTMLElement) {
        previousInert.set(sibling,sibling.hasAttribute('inert')); sibling.setAttribute('inert','');
      }
      if (branch.parentElement === document.body) break;
    }
    const controls = () => [...modal.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])')];
    const first = () => controls()[0] ?? modal;
    first().focus();
    const trap = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return; }
      if (e.key !== 'Tab') return;
      const items = controls(), start = items[0] ?? modal, end = items.at(-1) ?? modal;
      if (!modal.contains(document.activeElement) || e.shiftKey && document.activeElement === start) { e.preventDefault(); (e.shiftKey ? end : start).focus(); }
      else if (!e.shiftKey && document.activeElement === end) { e.preventDefault(); start.focus(); }
    };
    const keepInside = (e: FocusEvent) => { if (!modal.contains(e.target as Node)) first().focus(); };
    document.addEventListener('keydown',trap); document.addEventListener('focusin',keepInside);
    return () => {
      document.removeEventListener('keydown',trap); document.removeEventListener('focusin',keepInside);
      previousInert.forEach((wasInert,element) => { if (!wasInert) element.removeAttribute('inert'); });
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [blocking]);
  useEffect(() => {
    const modal = dialog.current;
    if (!blocking || !modal) return;
    const focused = document.activeElement;
    if (focused === modal || !modal.contains(focused)) (modal.querySelector<HTMLElement>('button:not(:disabled)') ?? modal).focus();
  }, [blocking, phase?.phase, permission]);

  const applyStatus = useCallback(async (next: AppUpdateStatus, mine: number) => {
    if (!appUpdate || mine !== checkSequence.current) return;
    // An ambiguous response can describe a failed check. Only the service can confirm that play may resume.
    const previous = checkedStatus.current;
    const effective = previous.gate === 'BLOCK' && next.gate !== 'BLOCK' && !next.policyResolved ? previous : next;
    checkedStatus.current = effective;
    setStatus(effective);
    if (effective.gate !== 'BLOCK') {
      if (effective.policyResolved) {
        currentPhase.current = null;
        setPhase(null);
        setBackupSaved(false);
        setActionError(null);
        setPermission('CHECKING');
      }
      return;
    }
    const needed = await appUpdate.needsInstallPermission().catch(() => null);
    if (mine === checkSequence.current) setPermission(needed === null ? 'FAILED' : needed ? 'NEEDED' : 'GRANTED');
  }, [appUpdate]);

  const recheck = useCallback(async () => {
    if (!appUpdate || preparingUpdate(currentPhase.current) || currentPhase.current === 'CONFIRM') return;
    const mine = ++checkSequence.current;
    const next = await appUpdate.check().catch((): AppUpdateStatus => ({ gate: 'NONE' }));
    await applyStatus(next, mine);
  }, [appUpdate, applyStatus]);

  useEffect(() => {
    const unsubscribe = appUpdate?.subscribe?.((next) => { void applyStatus(next, ++checkSequence.current); });
    return () => {
      unsubscribe?.();
      checkSequence.current += 1;
      attemptSequence.current += 1;
    };
  }, [appUpdate, applyStatus]);
  // On start, whenever a game ends (the lock lifts) and whenever the phone comes back online or the app returns to the front.
  useEffect(() => { if (!locked) void recheck(); }, [locked, recheck]);
  useEffect(() => {
    const again = () => { if (!useNav.getState().locked) void recheck(); };
    const onVisible = () => { if (document.visibilityState === 'visible') again(); };
    globalThis.addEventListener?.('online', again);
    document.addEventListener('visibilitychange', onVisible);
    return () => { globalThis.removeEventListener?.('online', again); document.removeEventListener('visibilitychange', onVisible); };
  }, [recheck]);

  if (!appUpdate || locked) return null;

  // A release this phone is too old to install: one plain line the person can dismiss, never a blocking screen. The
  // install would fail with INSTALL_FAILED_OLDER_SDK, so a modal here could never be cleared.
  if (status.gate === 'NONE') {
    const notice = status.androidNotice;
    if (!notice || noticeDismissed) return null;
    return (
      <div className="update-banner" role="status">
        <span>{APP_NAME} now needs {androidReleaseName(notice.requiredSdk)}. You are on {androidReleaseName(notice.deviceSdk)}, so you can keep using this version.</span>
        <button type="button" className="btn btn-small" onClick={() => setNoticeDismissed(true)}>OK</button>
      </div>
    );
  }

  if (status.gate === 'ASK_LATER') {
    return (
      <div className="update-banner" role="status">
        <span>Update ready{status.versionName ? ` (${status.versionName})` : ''}. Needs internet.</span>
        <button type="button" className="btn btn-small" onClick={() => void recheck()}>Check now</button>
      </div>
    );
  }

  const start = () => {
    if (useNav.getState().locked || preparingUpdate(currentPhase.current) || currentPhase.current === 'DONE') return;
    const attempt = ++attemptSequence.current;
    checkSequence.current += 1;
    const first: AppUpdatePhase = status.requiresBackup ? { phase: 'BACKING_UP' } : { phase: 'DOWNLOADING', fraction: null };
    currentPhase.current = first.phase;
    setActionError(null);
    setBackupSaved(false);
    setPhase(first);
    const onPhase = (next: AppUpdatePhase) => {
      const active = currentPhase.current;
      if (attempt !== attemptSequence.current || (!preparingUpdate(active) && active !== 'CONFIRM')) return;
      if (active === 'CONFIRM' && preparingUpdate(next.phase)) return;
      currentPhase.current = next.phase;
      setActionError(null);
      setPhase(next);
      if (next.phase === 'BACKUP_SAVED') setBackupSaved(true);
      if (next.phase === 'DONE') void recheck();
    };
    void appUpdate.start(onPhase).catch(() => onPhase({ phase: 'FAILED', message: 'Could not start the update. Try again.' }));
  };
  const allow = () => {
    setActionError(null);
    const check = checkSequence.current;
    void appUpdate.openInstallPermission().catch(() => {
      if (check === checkSequence.current) setActionError('Could not open Android settings. Try again.');
    });
  };
  const cancel = () => {
    const attempt = attemptSequence.current;
    void appUpdate.cancel().catch(() => {
      if (attempt === attemptSequence.current && currentPhase.current === 'DOWNLOADING') setActionError('Could not cancel the download. Try again.');
    });
  };

  const downloading = phase?.phase === 'DOWNLOADING';
  const confirming = phase?.phase === 'CONFIRM';
  const installed = phase?.phase === 'DONE';
  const canStart = !preparingUpdate(phase?.phase ?? null) && !confirming && !installed;
  const pct = phase?.phase === 'DOWNLOADING' && phase.fraction !== null ? Math.round(phase.fraction * 100) : null;
  const notes = plainNotes(status.notes);

  return (
    <div className="update-gate" ref={dialog} tabIndex={-1} role="alertdialog" aria-modal="true" aria-labelledby="update-title" aria-describedby="update-requirement">
      <div className="update-gate-body">
        <h1 id="update-title">Update required</h1>
        <p id="update-requirement">Install this {APP_NAME} update before starting another game.</p>
        <p className="muted">{status.versionName ? `Version ${status.versionName}` : 'A new version'}{status.sizeMb ? ` · ${status.sizeMb} MB` : ''}</p>
        {notes.length > 0 && <ul className="update-notes">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
        {status.requiresBackup && !phase && <p>Choose where to save a complete backup before installing.</p>}
        {phase?.phase === 'BACKING_UP' && <p role="status">Choose where to save your backup in the Android window.</p>}
        {backupSaved && <p role="status">Backup saved.</p>}
        {downloading && (
          <div className="update-progress" role="progressbar" aria-label="Downloading update" {...(pct !== null ? { 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 } : {})}>
            <div className="update-progress-bar" style={{ width: `${pct ?? 8}%` }} />
          </div>
        )}
        {downloading && <p className="muted">{pct !== null ? `Downloading… ${pct}%` : 'Downloading…'}</p>}
        {confirming && <p>Tap <strong>Install</strong> in the Android window.</p>}
        {confirming && <button type="button" className="btn btn-block" onClick={start}>Show it again</button>}
        {installed && <>
          <p role="status">Checking that Android installed the update.</p>
          <button type="button" className="btn btn-block" onClick={() => void recheck()}>Check installation</button>
        </>}
        {phase?.phase === 'FAILED' && <p role="alert" className="update-error">{phase.message}</p>}
        {phase?.phase === 'BACKUP_CANCELLED' && <p role="alert">Backup cancelled. Tap Update now to choose a save location and try again.</p>}
        {phase?.phase === 'CANCELLED' && <p role="alert">The update was cancelled. Tap Update now to try again.</p>}
        {actionError && <p role="alert" className="update-error">{actionError}</p>}
        {canStart && permission === 'CHECKING' && <p role="status">Checking Android install permission.</p>}
        {canStart && permission === 'FAILED' && <>
          <p role="alert" className="update-error">Could not check Android install permission.</p>
          <button type="button" className="btn btn-block" onClick={() => void recheck()}>Check permission again</button>
        </>}
        {canStart && permission === 'NEEDED' && (
          <>
            <p>Allow {APP_NAME} to install updates in Android settings.</p>
            <button type="button" className="btn btn-primary btn-big btn-block" onClick={allow}>Allow updates</button>
            <button type="button" className="btn btn-block" onClick={() => void recheck()}>I have allowed it</button>
          </>
        )}
        {canStart && permission === 'GRANTED' && (
          <button type="button" className="btn btn-primary btn-big btn-block" onClick={start}>Update now</button>
        )}
        {downloading && <button type="button" className="btn btn-block" onClick={cancel}>Cancel download</button>}
      </div>
    </div>
  );
}
