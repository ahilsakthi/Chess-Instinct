// End-to-end in-memory flow over the REAL services adapter: sql.js + Node Stockfish + mock HTTP.
// calibrate (benchmark) → restart with stored budgets → sparring game → moves → pause/resume freezes the clock →
// backup refused mid-game → resign → background pipeline: autopsy + journal → backup allowed → restore round-trip.
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { createRealServices, type RealServicesDeps, type RealServicesHandle } from '../../src/integration/realServices';
import type { DeviceBudgets, UciEngine } from '../../src/shared/types';
import type { Db, HttpRequest } from '../../src/shared/platform';
import type { AppServices } from '../../src/ui/services';
import { freshDb } from '../shared/testDb';
import { FakeTime, MemorySecretStore, deepKeys, seqIds } from '../data/helpers';

const AFTER_NC6 = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
/** Fields that must never reach the live board in tournament modes (FR-RULE-04). */
const EVAL_KEYS = /^(eval|evalCp|cp|mate|lines|pv|bestMove|bestMoveSan|winProbDrop|tier|autopsy|coaching|feedback|analysis|engineLines|factSheet)$/i;

function harness(db: Db, eng: UciEngine, time: FakeTime) {
  const requests: HttpRequest[] = [];
  const beats: Array<() => void> = [];
  const life: { onPause?: () => Promise<void>; onResume?: () => Promise<void> } = {};
  const deps: RealServicesDeps = {
    db, engine: new EngineBridge({ wasm: async () => eng }), secrets: new MemorySecretStore(), time, ids: seqIds(`i${Math.random().toString(36).slice(2, 6)}`),
    http: { async request(r) { requests.push(r); return { status: 404, headers: {}, body: '' }; } }, // nothing in the Lichess cloud
    connectivity: { isOnline: async () => true },
    openBytes: (b) => openSqlJsDb(b),
    timers: { setInterval: (fn) => { beats.push(fn); return beats.length; }, clearInterval: () => undefined },
    watchLifecycle: (cb) => { life.onPause = cb.onPause; life.onResume = cb.onResume; return () => undefined; },
    benchmarkOptions: { nodes: 20_000, maxMs: 3000 },
  };
  return { deps, requests, beats, life };
}

const SMALL: DeviceBudgets['perMode'] = {
  SPARRING: { depth: 6, movetimeMs: 300 }, ANALYSIS: { depth: 8 }, COACH_LIVE: { depth: 6 }, COACHING: { depth: 6, movetimeMs: 300 },
};

describe('real services: full on-device flow', () => {
  let eng: UciEngine;
  beforeAll(async () => { eng = await createNodeEngine(); }, 60000);
  afterAll(async () => { await eng.quit(); });

  it('calibrate → play → pause/resume → backup guard → resign → autopsy + journal → backup → restore', async () => {
    const db = await freshDb();
    const time = new FakeTime();

    // 1. Calibrate: device benchmark stores budgets in player_profile.device_budgets.
    const a = harness(db, eng, time);
    const A = await createRealServices({ ...a.deps, analyseOnStart: false });
    const budgets = await A.services.training.calibration.runBenchmark();
    expect(budgets.perMode.ANALYSIS).toBeTruthy();
    expect((await A.services.training.calibration.status()).benchmarkDone).toBe(true);
    const stored = JSON.parse((await db.get<{ device_budgets: string }>('SELECT device_budgets FROM player_profile WHERE id = 1'))!.device_budgets) as DeviceBudgets;
    expect(stored.benchmarkNps).toBe(budgets.benchmarkNps);
    A.dispose();

    // Test speed: shrink the stored budgets, then "restart" — the new instance must load them from the profile.
    await db.run('UPDATE player_profile SET device_budgets = ? WHERE id = 1', [JSON.stringify({ ...stored, perMode: SMALL })]);
    const h = harness(db, eng, time);
    const H: RealServicesHandle = await createRealServices(h.deps);
    const s: AppServices = H.services;
    expect((await s.settings.engineStatus()).benchmarkNps).toBe(budgets.benchmarkNps);

    // 2. Sparring game from a fixed opening position (player = White).
    const g0 = await s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE',
      timeControl: { initialSec: 900, incrementSec: 10, preset: '15+10' }, startingFen: AFTER_NC6, touchMoveStrict: true });
    expect(g0).toMatchObject({ status: 'ACTIVE', mode: 'SPARRING', touchMoveStrict: true, opponentName: 'Sparring' });
    expect(h.beats).toHaveLength(1); // 5 s heartbeat armed for the live game

    // 3. A clear mistake (3.Nxe5?: a piece for a pawn). Tournament mode: reply + clocks only — no evaluation anywhere.
    time.advance(4_000);
    const r1 = await s.gameService.commitMove({ gameId: g0.id, uci: 'f3e5', clientMoveId: 'm1', clientTimeSpentMs: 4000 });
    expect(r1.game.moves).toHaveLength(2);
    expect(r1.coaching).toBeUndefined();
    expect(deepKeys(r1).filter((k) => EVAL_KEYS.test(k))).toEqual([]);
    expect(r1.game.clock.whiteMs).toBe(900_000 - 4_000 + 10_000);

    // 4. Backup is refused mid-game (backup + restore would be a takeback).
    await expect(s.backup.export()).rejects.toThrow(/finish or resign the game first/i);

    // 5. App backgrounded: the clock freezes (D-17) and an interruption is logged; resume restarts it.
    time.advance(2_000);
    await h.life.onPause!();
    const paused = (await s.gameService.getActiveGame())!;
    expect(paused.clock.runningSince).toBeNull();
    const frozenWhite = paused.clock.whiteMs;
    time.advance(10 * 60_000); // ten minutes in the background cost nothing
    await h.life.onResume!();
    const resumed = (await s.gameService.getActiveGame())!;
    expect(resumed.clock.whiteMs).toBe(frozenWhite);
    expect(resumed.clock.runningSince).not.toBeNull();
    expect(Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM game_interruptions WHERE game_id = ? AND resumed_at IS NOT NULL', [g0.id]))!.c)).toBe(1);
    h.beats[0]!(); // heartbeat checkpoint runs without error

    // 6. Resign.
    time.advance(1_000);
    const done = await s.gameService.resign(g0.id);
    expect(done).toMatchObject({ status: 'COMPLETED', result: '0-1', terminationReason: 'RESIGNATION' });

    // 7. Background analysis: autopsy + journal for the mistake, analysis DONE, review shows it.
    await H.idle();
    const summary = (await s.gameService.listGames()).find((x) => x.id === g0.id)!;
    expect(summary.analysisStatus).toBe('DONE');
    const review = await s.gameService.getReview(g0.id);
    const nxe5 = review.moves.find((m) => m.uci === 'f3e5')!;
    expect(['INACCURACY', 'MISTAKE', 'BLUNDER']).toContain(nxe5.tier);
    expect(review.autopsies.some((x) => x.moveId === nxe5.id)).toBe(true);
    // New BRD: mistakes become practice the following day, after time to reflect on the game.
    expect(await s.training.journal.due()).toEqual([]);
    time.advance(24 * 60 * 60 * 1000);
    const due = await s.training.journal.due();
    expect(due.some((j) => j.fen === AFTER_NC6 && j.playerColor === 'WHITE')).toBe(true);
    const card = await s.coach.autopsy(nxe5.id);
    expect(card.factSheet.played_move_san).toBe('Nxe5');
    expect(h.requests.every((r) => r.url.startsWith('https://lichess.org/api/cloud-eval'))).toBe(true); // cloud first, 404 → device

    // 8. Backup allowed after the game; restore round-trip on a "new phone".
    const file = await s.backup.export();
    expect(file.bytes.byteLength).toBeGreaterThan(1000);
    const db2 = await freshDb();
    const n = harness(db2, eng, new FakeTime(time.t));
    const N = await createRealServices({ ...n.deps, analyseOnStart: false });
    expect(await N.services.backup.restore(file.bytes)).toMatchObject({ ok: true });
    const restored = await N.services.gameService.getReview(g0.id);
    expect(restored.moves.map((m) => m.uci)).toEqual(review.moves.map((m) => m.uci));
    expect(restored.autopsies).toHaveLength(review.autopsies.length);
    expect((await N.services.training.journal.due()).length).toBe(due.length);
    expect((await N.services.settings.engineStatus()).benchmarkNps).toBe(budgets.benchmarkNps);

    // Restore is refused while a game is active on the target phone.
    await N.services.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'BLACK', timeControl: { initialSec: 600, incrementSec: 5 } });
    expect(await N.services.backup.restore(file.bytes)).toMatchObject({ ok: false, message: expect.stringMatching(/finish or resign/i) });
    H.dispose(); N.dispose();
  }, 180000);

  it('COACHING mode: a flagged move returns the autopsy pause; the clock holds until resume()', async () => {
    const db = await freshDb();
    await db.run('INSERT INTO player_profile (id, display_name, device_budgets) VALUES (1, ?, ?)',
      ['Me', JSON.stringify({ perMode: SMALL, threads: 1, hashMb: 16, lc0Enabled: false, measuredAt: '2026-11-21T00:00:00Z' })]);
    const time = new FakeTime();
    const { deps } = harness(db, eng, time);
    const feedback = vi.spyOn(deps.engine, 'analyse');
    const H = await createRealServices({ ...deps, analyseOnStart: false });
    const s = H.services;
    const g = await s.gameService.createGame({ mode: 'COACHING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE',
      timeControl: { initialSec: 900, incrementSec: 10 }, startingFen: AFTER_NC6 });
    const activeReads = vi.spyOn(H.core.games, 'getActiveGame');
    const r = await s.gameService.commitMove({ gameId: g.id, uci: 'f3e5', clientMoveId: 'c1', clientTimeSpentMs: 0 });
    expect(feedback.mock.calls.length).toBeGreaterThanOrEqual(2);
    const allowances = feedback.mock.calls.map(([, limits]) => limits.movetimeMs ?? Infinity);
    expect(allowances.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1500);
    expect(activeReads).not.toHaveBeenCalled();
    expect(r.coaching).toBeTruthy();
    expect(r.coaching!.fenBefore).toBe(AFTER_NC6);
    expect(r.coaching!.autopsy.factSheet.played_move_san).toBe('Nxe5');
    expect(r.game.clock.runningSince).toBeNull();
    expect(r.game.coachingHold).toBe(true);
    time.advance(60_000);
    const after = await s.gameService.resume(g.id);
    expect(after.clock.runningSince).not.toBeNull();
    expect(after.clock.whiteMs).toBe(r.game.clock.whiteMs);
    await s.gameService.resign(g.id);
    H.dispose();
  }, 120000);

  it('seeded content backs middlegame, endgames, openings and the PDF report', async () => {
    const db = await freshDb();
    const H = await createRealServices({ ...harness(db, eng, new FakeTime()).deps, analyseOnStart: false });
    const s = H.services;
    // Content seeded on first launch (only verified, published items).
    expect((await s.training.middlegame.pillars()).every((p) => p.total > 0)).toBe(true);
    expect((await s.training.middlegame.list('BLIND')).length).toBeGreaterThan(0);
    const curriculum = await s.training.endgames.curriculum();
    expect(curriculum.length).toBeGreaterThan(0);
    // FR-END-01: a position may claim TABLEBASE exactness only when a stored Syzygy row backs it.
    const tbRows = Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM tablebase_verified'))?.c ?? 0);
    expect(curriculum.some((p) => p.verification === 'TABLEBASE')).toBe(tbRows > 0);
    // Strict release builds (GF_STRICT_RELEASE=1, set by the release workflow after verify_endgames) must ship tablebase rows.
    if (process.env.GF_STRICT_RELEASE) {
      expect(tbRows).toBeGreaterThan(0);
      expect(curriculum.some((p) => p.verification === 'TABLEBASE')).toBe(true);
    }
    // A fresh install is no longer empty here: the eight default sets ship with the app (the "four empty sets" bug).
    const seededLines = await s.training.openings.lineTestOptions();
    expect(seededLines.length).toBeGreaterThan(0);
    expect(seededLines.every((l) => l.name.length > 0 && l.playerColor === 'WHITE' || l.playerColor === 'BLACK')).toBe(true);
    await expect(s.training.openings.noveltyScan('C50')).rejects.toThrow(/Sign in with Lichess/); // online but signed out
    expect(await s.training.endgames.decompositionNext()).toBeNull();
    const pdf = await s.analytics.selfReport('pdf');
    expect(pdf.mime).toBe('application/pdf');
    expect(new TextDecoder('latin1').decode((pdf.data as Uint8Array).slice(0, 8))).toBe('%PDF-1.4');
    // Markdown self-report and the War Room work on an empty database.
    expect((await s.analytics.selfReport('md')).mime).toBe('text/markdown');
    expect((await s.analytics.warRoom(30)).kpis.length).toBeGreaterThan(0);
    expect((await s.plans.today()).steps.length).toBeGreaterThanOrEqual(0);
    // Delete all data wipes the shipped tables and re-seeds them.
    await s.backup.deleteAllData();
    expect((await s.training.endgames.curriculum()).length).toBe(curriculum.length);
    H.dispose();
  }, 60000);
});
