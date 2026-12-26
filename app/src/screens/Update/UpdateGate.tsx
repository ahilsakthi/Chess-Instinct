// Mandatory in-app update (BRD D-26). A confirmed update gates the next game. The check repeats when a game ends,
// the phone comes online or the app returns to the foreground.
import { useCallback, useEffect, useRef, useState } from 'react';
import { androidReleaseName, plainNotes } from '../../platform/appUpdate';
import { APP_NAME } from '../../shared/branding';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import type { AppUpdatePhase, AppUpdateStatus } from '../../ui/services';

type DisplayPhase = AppUpdatePhase | { phase: 'PREFLIGHT' };
const progressLabels = {
  PREFLIGHT: 'Checking update',
  BACKING_UP: 'Preparing your backup',
  CHOOSING_BACKUP: 'Choose a folder and tap Save in Android',
  SAVING_BACKUP: 'Saving your backup',
  BACKUP_SAVED: 'Starting download',
  DOWNLOADING: 'Downloading',
  VERIFYING: 'Checking the download',
  PREPARING_INSTALL: 'Opening the Android installer',
} as const;
const preparingUpdate = (phase: DisplayPhase['phase'] | null): phase is keyof typeof progressLabels =>
  phase !== null && Object.hasOwn(progressLabels, phase);

function Progress({ phase }: { phase: DisplayPhase }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    // Show guidance after a noticeable wait without interrupting a large backup.
    const timer = setTimeout(() => setSlow(true), 10_000);
    return () => clearTimeout(timer);
  }, []);
  if (!preparingUpdate(phase.phase)) return null;
  const fraction = phase.phase === 'DOWNLOADING' || phase.phase === 'BACKING_UP' ? phase.fraction : null;
  const pct = typeof fraction === 'number' && Number.isFinite(fraction)
    ? Math.floor(Math.max(0, Math.min(1, fraction)) * 100) : null;
  const label = phase.phase === 'BACKING_UP' && pct !== null ? 'Sending backup to Android' : progressLabels[phase.phase];
  return <>
    <p role="status">{label}{phase.phase === 'CHOOSING_BACKUP' ? '.' : '…'}{pct !== null ? ` ${pct}%` : ''}</p>
    {pct === null
      ? <div className="update-progress-indeterminate" role="progressbar" aria-label={label} />
      : <div className="update-progress" role="progressbar" aria-label={phase.phase === 'DOWNLOADING' ? 'Downloading update' : label}
          aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div className="update-progress-bar" style={{ width: `${pct}%` }} />
        </div>}
    {slow && <p className="small muted" role="status">{phase.phase === 'CHOOSING_BACKUP'
      ? 'If you can’t see the save window, check your recent apps for Files.'
      : phase.phase === 'DOWNLOADING' ? 'Check your internet connection if the download stops.'
      : 'Keep Chess Boy open while this finishes.'}</p>}
  </>;
}

export function UpdateGate() {
  const { appUpdate } = useServices();
  const locked = useNav((n) => n.locked);
  const [status, setStatus] = useState<AppUpdateStatus>({ gate: 'NONE' });
  const [phase, setPhase] = useState<DisplayPhase | null>(null);
  const [backupSaved, setBackupSaved] = useState(false);
  const [permission, setPermission] = useState<'CHECKING' | 'NEEDED' | 'GRANTED' | 'FAILED'>('CHECKING');
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const checkedStatus = useRef<AppUpdateStatus>({ gate: 'NONE' });
  const checkSequence = useRef(0);
  const permissionSequence = useRef(0);
  const attemptSequence = useRef(0);
  const currentPhase = useRef<DisplayPhase['phase'] | null>(null);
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
    modal.scrollTop = 0;
    const focused = document.activeElement;
    if (focused === modal || !modal.contains(focused)) (modal.querySelector<HTMLElement>('button:not(:disabled)') ?? modal).focus();
  }, [blocking, phase?.phase, permission]);

  // Android settings can return before the remote release check completes.
  // Read the local permission independently, without starting an install.
  const refreshPermission = useCallback(async () => {
    if (!appUpdate || checkedStatus.current.gate !== 'BLOCK') return;
    const mine = ++permissionSequence.current;
    // This is a local package-manager lookup. Offer retry if Android never
    // answers, without treating an unknown permission as permission to install.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const needed = await Promise.race([
      appUpdate.needsInstallPermission().catch(() => null),
      new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 5000); }),
    ]).finally(() => clearTimeout(timeout));
    if (mine !== permissionSequence.current || checkedStatus.current.gate !== 'BLOCK') return;
    setPermission(needed === null ? 'FAILED' : needed ? 'NEEDED' : 'GRANTED');
    if (needed === false) setActionError(null);
  }, [appUpdate]);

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
    await refreshPermission();
  }, [appUpdate, refreshPermission]);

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
      permissionSequence.current += 1;
      attemptSequence.current += 1;
    };
  }, [appUpdate, applyStatus]);
  // On start, whenever a game ends (the lock lifts) and whenever the phone comes back online or the app returns to the front.
  useEffect(() => { if (!locked) void recheck(); }, [locked, recheck]);
  useEffect(() => {
    const again = () => { if (!useNav.getState().locked) void recheck(); };
    const onFocus = () => {
      if (!useNav.getState().locked && !preparingUpdate(currentPhase.current) && currentPhase.current !== 'CONFIRM') void refreshPermission();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') { onFocus(); again(); } };
    globalThis.addEventListener?.('online', again);
    globalThis.addEventListener?.('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      globalThis.removeEventListener?.('online', again);
      globalThis.removeEventListener?.('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [recheck, refreshPermission]);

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
    permissionSequence.current += 1;
    const first: DisplayPhase = { phase: 'PREFLIGHT' };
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
      if (next.phase === 'FAILED') void refreshPermission();
      if (next.phase === 'BACKUP_SAVED') setBackupSaved(true);
      if (next.phase === 'DONE') void recheck();
    };
    void appUpdate.start(onPhase).catch(() => onPhase({ phase: 'FAILED', message: 'Could not start the update. Try again.' }));
  };
  const allow = () => {
    setActionError(null);
    const check = checkSequence.current;
    const attempt = attemptSequence.current;
    void appUpdate.openInstallPermission().then(() => {
      // The native callback also covers phones that skip WebView focus events.
      if (attempt === attemptSequence.current && !useNav.getState().locked) void refreshPermission();
    }).catch(() => {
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
  const notes = plainNotes(status.notes);

  return (
    <div className="update-gate" ref={dialog} tabIndex={-1} role="alertdialog" aria-modal="true" aria-labelledby="update-title" aria-describedby="update-requirement">
      <div className="update-gate-body">
        <h1 id="update-title">Update required</h1>
        <p id="update-requirement">Install this {APP_NAME} update before starting another game.</p>
        {(status.versionName || !!status.sizeMb) && <p className="muted">{[status.versionName && `Version ${status.versionName}`, status.sizeMb && `${status.sizeMb} MB`].filter(Boolean).join(' · ')}</p>}
        {status.requiresBackup && !phase && permission === 'GRANTED' && <p>Choose a folder for your backup. Select <strong>Save</strong> to start the download.</p>}
        {phase && preparingUpdate(phase.phase) && <Progress key={phase.phase} phase={phase} />}
        {backupSaved && <p role="status">Backup saved.</p>}
        {confirming && <p>Tap <strong>Update</strong> or <strong>Install</strong> in the Android window.</p>}
        {confirming && <button type="button" className="btn btn-block" onClick={start}>Show it again</button>}
        {installed && <>
          <p role="status">Checking that Android installed the update.</p>
          <button type="button" className="btn btn-block" onClick={() => void recheck()}>Check installation</button>
        </>}
        {phase?.phase === 'FAILED' && <p role="alert" className="update-error">{phase.message}</p>}
        {phase?.phase === 'BACKUP_CANCELLED' && <p role="alert">Backup cancelled. Choose a folder and select Save to start the download.</p>}
        {phase?.phase === 'CANCELLED' && <p role="alert">Update cancelled. Try again.</p>}
        {actionError && <p role="alert" className="update-error">{actionError}</p>}
        {canStart && permission === 'CHECKING' && <p role="status">Checking Android install permission.</p>}
        {canStart && permission === 'FAILED' && <>
          <p role="alert" className="update-error">Could not check Android install permission.</p>
          <button type="button" className="btn btn-block" onClick={() => void refreshPermission()}>Check permission again</button>
        </>}
        {canStart && permission === 'NEEDED' && (
          <>
            <p>To install updates, turn on <strong>Allow from this source</strong> for {APP_NAME} in Android settings, then come back.</p>
            <button type="button" className="btn btn-primary btn-big btn-block" onClick={allow}>Allow update download</button>
            <button type="button" className="btn btn-block" onClick={() => void refreshPermission()}>Check permission again</button>
          </>
        )}
        {canStart && permission === 'GRANTED' && (
          <button type="button" className="btn btn-primary btn-big btn-block" onClick={start}>Download update</button>
        )}
        {downloading && <button type="button" className="btn btn-block" onClick={cancel}>Cancel download</button>}
        {notes.length > 0 && <ul className="update-notes">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      </div>
    </div>
  );
}
