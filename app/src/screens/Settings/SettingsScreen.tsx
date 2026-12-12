// Settings: Lichess sign-in/out, backup & restore (FR-DATA-01/02), explanation reports, delete all data (FR-DATA-03),
// engine / Lc0 status, preferences and About.
import { useState } from 'react';
import { pickFile, type PickedFile } from '../../platform/backupShare';
import { errorText, exportNotice, useAsync, useOnline, type ExportNotice } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { clearLocalAppData, useNav, useUi } from '../../ui/stores';
import type { AppSettings } from '../../ui/services';
import { Card, ConfirmButton, ErrorNote, Loading, OfflineBanner, RowLink, Screen } from '../../components/common/ui';
import { AccountSettings } from '../../components/account/AccountBoundary';
import { BackupSavedStatus } from '../../components/common/BackupSavedStatus';
import { DailyPracticeSettings } from './DailyPracticeSettings';
import { BlindTacticsSettings } from './BlindTacticsSettings';
import { RepeatRoundSettings } from './RepeatRoundSettings';
import { APP_NAME } from '../../shared/branding';

export function SettingsScreen() {
  const s = useServices();
  const online = useOnline();
  const go = useNav((n) => n.go);
  const setTheme = useUi((u) => u.setTheme);
  const lichess = useAsync(() => s.lichess.status(), []);
  const engine = useAsync(() => s.settings.engineStatus(), []);
  const prefs = useAsync(() => s.settings.get(), []);
  const reports = useAsync(() => s.coach.pendingReports(), []);
  const activeGame = useAsync(() => s.gameService.getActiveGame(), []);
  const gameLock = useAsync(() => s.lichess.liveGameLock(), []);
  const olderGames = useAsync(() => s.backup.hasLegacyGames?.() ?? Promise.resolve(false), []);
  const savedBackup = useAsync(() => s.backup.lastSuccessfulExport ? s.backup.lastSuccessfulExport() : Promise.resolve(null), []);
  const [msg, setMsg] = useState<ExportNotice | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Anything that waits on the network or the disk says so: sign-in, import, share, backup.
  const [busy, setBusy] = useState<string | null>(null);
  const [restoreFile,setRestoreFile] = useState<PickedFile | null>(null);
  const [adoptLegacy,setAdoptLegacy] = useState(false);

  /** A string result is a success message; an ExportNotice carries its own tone (saved / not saved / failed). */
  const act = async (fn: () => Promise<string | ExportNotice | void>, busyWith?: string) => {
    setError(null); setMsg(null);
    if (busyWith) setBusy(busyWith);
    try {
      const m = await fn();
      if (typeof m === 'string') setMsg({ tone: 'ok', text: m });
      else if (m) { if (m.tone === 'error') setError(m.text); else setMsg(m); }
    } catch (e) { setError(errorText(e)); }
    finally { if (busyWith) setBusy(null); }
  };
  const update = (patch: Partial<AppSettings>) => act(async () => {
    const next = await s.settings.update(patch);
    prefs.setData(next);
    if (patch.theme) setTheme(patch.theme);
    // Board and pieces change on the spot: the next board you open uses them.
    if (patch.boardTheme) document.documentElement.dataset.board = patch.boardTheme;
    if (patch.pieceTheme) document.documentElement.dataset.pieces = patch.pieceTheme;
    if (patch.soundEnabled !== undefined) document.documentElement.dataset.sound = patch.soundEnabled ? 'on' : 'off';
    if (patch.hapticsEnabled !== undefined) document.documentElement.dataset.haptics = patch.hapticsEnabled ? 'on' : 'off';
  });

  return (
    <Screen title="Settings">
      <AccountSettings />
      <LearningSettings />
      {prefs.data && <DailyPracticeSettings settings={prefs.data} onSaved={prefs.setData} />}
      {prefs.data?.blindSubmissionThreshold !== undefined && <BlindTacticsSettings threshold={prefs.data.blindSubmissionThreshold} onSaved={prefs.setData} />}
      {prefs.data?.woodpeckerCooldownHours !== undefined && <RepeatRoundSettings hours={prefs.data.woodpeckerCooldownHours} onSaved={prefs.setData} />}
      {msg && <p className={msg.tone === 'ok' ? 'ok' : 'muted'} role="status">{msg.text}</p>}
      <ErrorNote error={error} />

      <Card title="Backup">
        <p className="small">Back up before switching phones or reinstalling.</p>
        {s.backup.lastSuccessfulExport && (savedBackup.loading ? <Loading what="Reading last backup" /> : savedBackup.error ? <><ErrorNote error={savedBackup.error} /><button type="button" className="btn btn-small" onClick={savedBackup.reload}>Retry backup status</button></> : <BackupSavedStatus savedAt={savedBackup.data?.savedAt ?? null} />)}
        <div className="row">
          <button type="button" className="btn" disabled={busy !== null || !!restoreFile} onClick={() => void act(async () => {
            const r = await s.files.exportBackup();
            if (r.ok) savedBackup.reload();
            return exportNotice(r, `Backup saved: ${r.fileName}`);
          }, 'backup')}>{busy === 'backup' ? 'Saving…' : 'Export backup'}</button>
          <button type="button" className="btn" disabled={busy !== null || !!restoreFile} onClick={() => void act(async () => {
            const file = await pickFile(['application/octet-stream', '.gfbak']);
            if (!file) return { tone: 'note', text: 'No file selected. Nothing was restored.' };
            setRestoreFile(file); setAdoptLegacy(false);
          }, 'restore-pick')}>{busy === 'restore-pick' ? 'Choosing…' : 'Restore from file'}</button>
        </div>
        {olderGames.data && s.backup.legacyBackup && !restoreFile && <button type="button" className="btn" disabled={busy !== null} onClick={() => void act(async () => {
          const bytes = await s.backup.legacyBackup!();
          setRestoreFile({ name: 'Games from before Google sign-in', bytes });
          setAdoptLegacy(false);
        }, 'older-games')}>{busy === 'older-games' ? 'Loading…' : 'Recover games from before sign-in'}</button>}
        {olderGames.error && <><ErrorNote error={olderGames.error} /><button type="button" className="btn btn-small" onClick={olderGames.reload}>Retry older games</button></>}
        {restoreFile && <div className="card card-warn" role="region" aria-label="Confirm backup replacement">
          <h3>Restore this backup?</h3><p>{restoreFile.name ?? 'Selected backup file'}</p>
          <p>This will replace the games, training progress and settings on this phone. Changes made since this backup may be lost.</p>
          <button type="button" className="btn" disabled={busy !== null} onClick={() => void act(async () => {
            const saved = await s.files.exportBackup();
            if (saved.ok) savedBackup.reload();
            return exportNotice(saved, `Backup saved: ${saved.fileName}`);
          }, 'recovery')}>{busy === 'recovery' ? 'Saving…' : 'Save a copy first'}</button>
          {s.account && <label className="toggle"><input type="checkbox" checked={adoptLegacy} disabled={busy !== null} onChange={(e) => setAdoptLegacy(e.target.checked)} /> This backup is from before Google sign-in. Keep it with this account.</label>}
          <div className="row"><button type="button" className="btn btn-danger" disabled={busy !== null} onClick={() => void act(async () => {
            const result = adoptLegacy ? await s.backup.restore(restoreFile.bytes,{ adoptLegacyData: true }) : await s.backup.restore(restoreFile.bytes);
            if (!result.ok) throw new Error(result.message);
            setRestoreFile(null); setAdoptLegacy(false);
            prefs.reload(); engine.reload(); lichess.reload(); reports.reload(); activeGame.reload(); olderGames.reload();
            return result.message;
          },'restore')}>{busy === 'restore' ? 'Restoring…' : 'Replace with this backup'}</button>
          <button type="button" className="btn" disabled={busy !== null} onClick={() => { setRestoreFile(null); setAdoptLegacy(false); setError(null); }}>Cancel restore</button></div>
        </div>}
        <ErrorNote error={prefs.error} />
        {prefs.data && <label className="toggle"><input type="checkbox" checked={prefs.data.backupReminderWeekly} onChange={(e) => void update({ backupReminderWeekly: e.target.checked })} /> Remind me to back up weekly</label>}
      </Card>

      <Card title="Lichess account">
        <OfflineBanner online={online} feature="Lichess sign-in and game import" />
        {lichess.loading ? <Loading /> : lichess.error ? <><ErrorNote error={lichess.error} /><button type="button" className="btn" onClick={lichess.reload}>Retry Lichess status</button></> : lichess.data?.signedIn ? (
          <>
            <p>Signed in as <strong>{lichess.data.username}</strong>.{lichess.data.lastSyncAt && <span className="small muted"> Last import {lichess.data.lastSyncAt.slice(0, 16).replace('T', ' ')}</span>}</p>
            <div className="row">
              <button type="button" className="btn" disabled={!online} onClick={() => void act(async () => { const r = await s.lichess.syncGames(); lichess.reload(); return `Imported ${r.imported} games.`; }, 'import')}>{busy === 'import' ? 'Importing…' : 'Import games now'}</button>
              <button type="button" className="btn" onClick={() => void act(async () => { lichess.setData(await s.lichess.signOut()); return 'Signed out. The saved login was erased from this phone.'; })}>Sign out</button>
            </div>
          </>
        ) : (
          <>
            <p className="small">Import games and opening stats.</p>
            <button type="button" className="btn btn-primary" disabled={!online || busy === 'signin'} onClick={() => void act(async () => { lichess.setData(await s.lichess.signIn()); }, 'signin')}>Sign in with Lichess</button>
            {busy === 'signin' && <Loading what="Waiting for you to finish signing in" />}
          </>
        )}
        {prefs.data && (
          <label className="toggle"><input type="checkbox" checked={prefs.data.botSparring} onChange={(e) => void update({ botSparring: e.target.checked })} /> Lichess bot sparring</label>
        )}
      </Card>

      {gameLock.data?.locked && (
        <Card title="Analysis is locked">
          <p className="small">{gameLock.data.reason}</p>
          <div className="row">
            <button type="button" className="btn" onClick={() => void act(async () => { const r = await s.lichess.clearLiveGameLock(); gameLock.reload(); return r.message; })}>Ask Lichess if my game is over</button>
            <ConfirmButton label="My game is over" confirmLabel="Yes, my game is over" prompt="Only confirm if your Lichess game has really finished. Playing on while analysis is open breaks fair play." onConfirm={() => void act(async () => { const r = await s.lichess.clearLiveGameLock({ confirmedGameOver: true }); gameLock.reload(); return r.message; })} />
          </div>
        </Card>
      )}

      <Card title="Explanation reports">
        <p className="small">Reports to share: {reports.data ?? 0}.</p>
        <button type="button" className="btn" disabled={!reports.data} onClick={() => void act(async () => { const r = await s.files.exportExplanationReports(); reports.reload(); return exportNotice(r, `Shared ${r.count} reports.`); }, 'share')}>{busy === 'share' ? 'Sharing…' : 'Share reports'}</button>
      </Card>

      <Card title="Preferences">
        {prefs.data && (
          <>
            <label className="field">Theme
              <select aria-label="Theme" value={prefs.data.theme} onChange={(e) => void update({ theme: e.target.value as AppSettings['theme'] })}>
                <option value="system">Follow phone</option><option value="light">Light</option><option value="dark">Dark</option>
              </select>
            </label>
            <label className="toggle"><input type="checkbox" checked={prefs.data.touchMoveDefault} onChange={(e) => void update({ touchMoveDefault: e.target.checked })} /> Touch-move · Move the piece you touch</label>
            <label className="toggle"><input type="checkbox" checked={prefs.data.fadingBoardDefault} onChange={(e) => void update({ fadingBoardDefault: e.target.checked })} /> Fading board by default</label>
            <label className="toggle"><input type="checkbox" checked={prefs.data.keepAwake} onChange={(e) => void update({ keepAwake: e.target.checked })} /> Keep screen awake during games</label>
            <label className="field">Board
              <select aria-label="Board" value={prefs.data.boardTheme} onChange={(e) => void update({ boardTheme: e.target.value as AppSettings['boardTheme'] })}>
                <option value="classic">Cream and orange</option><option value="paper">White and mist</option><option value="green">Teal</option>
                <option value="blue">Cream and slate</option>
              </select>
            </label>
            <label className="field">Pieces
              <select aria-label="Pieces" value={prefs.data.pieceTheme} onChange={(e) => void update({ pieceTheme: e.target.value as AppSettings['pieceTheme'] })}>
                <option value="classic">Classic</option><option value="bold">Bold edge</option>
              </select>
            </label>
            <label className="toggle"><input type="checkbox" checked={prefs.data.soundEnabled ?? true} onChange={(e) => void update({ soundEnabled: e.target.checked })} /> Move sounds</label>
            <label className="toggle"><input type="checkbox" checked={prefs.data.hapticsEnabled ?? true} onChange={(e) => void update({ hapticsEnabled: e.target.checked })} /> Vibration</label>
            <label className="field">Surprise moves in practice: {prefs.data.shockPct}%
              <input type="range" min={0} max={50} value={prefs.data.shockPct} onChange={(e) => void update({ shockPct: Number(e.target.value) })} />
            </label>
          </>
        )}
      </Card>

      <Card title="Engine">
        {engine.data ? (
          <ul className="plain">
            <li>Main engine: {engine.data.nativeOk ? 'Stockfish, running on this phone ✓' : 'not available'}</li>
            <li>Backup engine (used only if the main one fails): {engine.data.wasmFallbackActive ? 'in use' : 'standing by'}</li>
            {engine.data.benchmarkNps && <li className="small muted">Speed: about {Math.round(engine.data.benchmarkNps / 1000)} thousand positions a second · measured {engine.data.measuredAt?.slice(0, 10)}</li>}
          </ul>
        ) : engine.loading ? <Loading /> : <><ErrorNote error={engine.error} /><button type="button" className="btn" onClick={engine.reload}>Retry engine status</button></>}
        <button type="button" className="btn" disabled={busy !== null} aria-busy={busy === 'benchmark'} onClick={() => void act(async () => {
          await s.training.calibration.runBenchmark();
          engine.reload();
          return 'Speed test finished.';
        }, 'benchmark')}>{busy === 'benchmark' ? 'Measuring…' : 'Re-run phone speed test'}</button>
      </Card>

      {s.files.exportProblemReport && <details className="options">
        <summary>Report a problem</summary>
        <p className="small muted">Share recent error dates, app versions and actions. Names and games stay private.</p>
        <button type="button" className="btn" disabled={!!busy} onClick={() => void act(async () => {
          const result = await s.files.exportProblemReport!();
          if (result.ok) return 'Report opened for sharing.';
          if (result.cancelled) return { tone: 'note', text: 'Sharing cancelled.' };
          return { tone: 'error', text: result.error ?? 'Could not share the report. Try again.' };
        }, 'problem')}>Share problem report</button>
      </details>}
      <RowLink title={`About ${APP_NAME}`} onClick={() => go('about')} />

      <Card title="Delete all data" tone="danger">
        <p className="small">Erases every game, every practice result and every setting on this phone. This cannot be undone.</p>
        {activeGame.data && <p className="error small" role="alert">You have a game in progress. Deleting everything resigns it first and records a loss.</p>}
        <ConfirmButton label="Delete all data…" confirmLabel="Delete everything" danger requireText="DELETE"
          prompt={activeGame.data ? 'Delete all training data from this phone? This resigns your game in progress and records a loss.' : 'Delete all training data from this phone?'}
          onConfirm={() => act(async () => {
            // M-6: the game in progress is resigned (a recorded loss) ONLY because the player confirmed the warning above.
            const live = await s.gameService.getActiveGame();
            if (live && !activeGame.data) { activeGame.reload(); throw new Error('A game is in progress. Press Delete all data again and confirm that it is resigned (recorded as a loss).'); }
            try { await s.backup.deleteAllData(live ? { resignActiveGame: true } : undefined); } catch (e) {
              if ((e as { code?: string }).code === 'ACTIVE_GAME_IN_PROGRESS') { activeGame.reload(); throw new Error('Your game in progress is still running, so nothing was deleted. Resign it, then try again.'); }
              throw e;
            }
            clearLocalAppData(); // L-4: every gf.* key
            setTheme('system');
            lichess.reload(); reports.reload(); activeGame.reload();
            return 'All data deleted.';
          })} />
      </Card>
    </Screen>
  );
}

function LearningSettings() {
  const { learning } = useServices();
  const data = useAsync(async () => learning ? { status: await learning.status(), levels: await learning.levels() } : null, [learning]);
  const [level, setLevel] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!learning) return null;
  return <Card title="Your lessons">
    {data.loading && <Loading />}
    <ErrorNote error={error ?? data.error} />
    {data.error && <button type="button" className="btn" onClick={data.reload}>Try again</button>}
    {data.data && <><label className="field">Learning level<select value={level ?? data.data.status.currentLevel} onChange={(e) => setLevel(Number(e.target.value))}>
      {data.data.levels.map((l) => <option key={l.number} value={l.number}>Level {l.number}: {l.name}</option>)}
    </select></label><p className="small muted">Finished lessons stay saved.</p>
      <button type="button" className="btn" disabled={busy} onClick={() => {
        setBusy(true); setError(null); setMessage(null);
        void learning.changeLevel(level ?? data.data!.status.currentLevel).then(() => { setMessage('Level changed. Your finished lessons are still saved.'); data.reload(); }, (e: unknown) => setError(errorText(e))).finally(() => setBusy(false));
      }}>Change level</button></>}
    {message && <p role="status">{message}</p>}
  </Card>;
}
