// Audit round 3 (Invariant 5): the analysis lock rests on Lichess too (H2: GET /api/account/playing before any engine
// output) and on the persisted bot-game audit row (M2: held from before the challenge request until an ENDED row exists).
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { EngineBridge } from '../../src/engine/engineBridge';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { createRealServices, type RealServicesDeps } from '../../src/integration/realServices';
import type { DeviceBudgets, UciEngine } from '../../src/shared/types';
import type { Db, NdjsonStreamClient, HttpRequest, LineStream } from '../../src/shared/platform';
import { freshDb } from '../shared/testDb';
import { MemorySecretStore, seqIds } from '../data/helpers';
import { FakeClock, MockHttp, deferred, json } from '../lichess/helpers';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const SMALL: DeviceBudgets['perMode'] = { SPARRING: { depth: 4, movetimeMs: 100 }, ANALYSIS: { depth: 6 }, COACH_LIVE: { depth: 6 }, COACHING: { depth: 4, movetimeMs: 100 }, ENDGAME: { depth: 4, movetimeMs: 100 }, LINE_TEST: { depth: 4, movetimeMs: 100 } };
const SCOPES = ['study:read', 'study:write', 'board:play', 'challenge:write'];
const PLAYING = { nowPlaying: [{ gameId: 'abcd1234', fullId: 'abcd1234wxyz' }] };

class Stream implements LineStream {
  done = new Promise<void>(() => undefined);
  constructor(readonly req: HttpRequest) {}
  close() { /* never ends in these tests */ }
}
class Streams implements NdjsonStreamClient {
  opens: Stream[] = [];
  open(req: HttpRequest) { const s = new Stream(req); this.opens.push(s); return s; }
}

describe('live-game lock (Invariant 5, audit round 3)', () => {
  let eng: UciEngine;
  beforeAll(async () => { eng = await createNodeEngine(); }, 60000);
  afterAll(async () => { await eng.quit(); });

  async function newDb() {
    const db = await freshDb();
    await db.run('INSERT INTO player_profile (id, display_name, device_budgets) VALUES (1, ?, ?)',
      ['Me', JSON.stringify({ perMode: SMALL, threads: 1, hashMb: 16, lc0Enabled: false, measuredAt: '2026-11-21T00:00:00Z' })]);
    return db;
  }
  async function boot(db: Db, o: { signedIn?: boolean; online?: () => boolean; http?: MockHttp; clock?: FakeClock; stream?: NdjsonStreamClient; beginnerFeatures?: boolean } = {}) {
    const secrets = new MemorySecretStore();
    if (o.signedIn) {
      await secrets.set('lichess_token', 'tok');
      if (!(await db.get('SELECT 1 FROM lichess_link WHERE id = 1'))) {
        await db.run("INSERT INTO lichess_link (id, lichess_username, scopes, last_game_sync_ms, linked_at) VALUES (1, 'Ahil', ?, 0, '2026-11-21T00:00:00Z')", [JSON.stringify(SCOPES)]);
      }
    }
    const clock = o.clock ?? new FakeClock();
    const http = o.http ?? new MockHttp();
    const deps: RealServicesDeps = {
      db, engine: new EngineBridge({ wasm: async () => eng }), secrets, time: clock, scheduler: clock, ids: seqIds(`l${Math.random().toString(36).slice(2, 6)}`),
      http, connectivity: { isOnline: async () => (o.online ? o.online() : true) }, openBytes: (b) => openSqlJsDb(b),
      timers: { setInterval: () => 1, clearInterval: () => undefined }, analyseOnStart: false, maintenanceOnStart: false,
      ...(o.beginnerFeatures ? { beginnerFeatures: true } : {}),
      ...(o.stream ? { stream: o.stream } : {}),
    };
    const H = await createRealServices(deps);
    return { H, s: H.services, db, clock, http };
  }
  const ended = async (db: Db) => Number((await db.get<{ c: number }>("SELECT COUNT(*) c FROM audit_log WHERE event = 'LICHESS_BOT_GAME_ENDED'"))!.c);
  const plantStart = (db: Db, id: string, detail: object) =>
    db.run("INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, 'LICHESS_BOT_GAME', ?, '2026-11-21T00:00:00Z')", [id, JSON.stringify(detail)]);

  // ----------------------------------------------------------------------------------------------------- H2
  describe('H2: a game on the Lichess account locks engine output', () => {
    it('limits opponent threats to saved positions and withholds both routes during live play', async () => {
      let playing = false;
      const http = new MockHttp().on('https://lichess.org/api/account/playing', () => json(200, playing ? PLAYING : { nowPlaying: [] }));
      const a = await boot(await newDb(), { signedIn: true, http, beginnerFeatures: true });
      const gameOptions = { mode: 'SPARRING' as const, engineProfile: 'LADDER_SPARRING_HUMANLIKE' as const, playerColor: 'WHITE' as const,
        timeControl: { initialSec: 600, incrementSec: 0 } };
      try {
        const game = await a.s.gameService.createGame(gameOptions);
        await a.s.gameService.resign(game.id);
        const study = a.s.study!;
        const saved = await study.createStudy({ title: 'Threat checks', fen: '5k2/8/8/8/1b6/2R5/8/4K3 w - - 0 1' });
        const node = (await study.tree(saved.id)).nodes[0]!;
        const reviewed = { kind: 'REVIEW' as const, fen: START, context: { gameId: game.id, fromPly: 0 } };
        const studied = { kind: 'STUDY' as const, studyId: saved.id, nodeId: node.id };
        const threats = a.s.positionThreats!;
        await expect(threats(reviewed)).resolves.toMatchObject({ basis: 'IF_PASS', moves: [] });
        await expect(threats(studied)).resolves.toMatchObject({ basis: 'IF_PASS', moves: expect.arrayContaining([expect.objectContaining({ uci: 'b4c3' })]) });
        await expect(threats({ ...reviewed, fen: node.fen })).rejects.toThrow(/position from a finished game or saved analysis/i);
        await expect(threats({ ...studied, studyId: 'a-different-study' })).rejects.toThrow(/position from a finished game or saved analysis/i);

        const active = await a.s.gameService.createGame(gameOptions);
        await expect(threats(reviewed)).rejects.toThrow(/locked while a game/i);
        await expect(threats(studied)).rejects.toThrow(/locked while a game/i);
        await a.s.gameService.resign(active.id);

        playing = true;
        await a.clock.advance(11_000);
        await expect(threats(reviewed)).rejects.toThrow(/playing a game on Lichess/i);
        await expect(threats(studied)).rejects.toThrow(/playing a game on Lichess/i);
      } finally {
        await a.H.idle();
        a.H.dispose();
        await a.db.close();
      }
    });

    it('withholds a Lab result if local play begins during the final remote check', async () => {
      const checkStarted = deferred<void>(), checkResult = deferred<ReturnType<typeof json>>();
      let waitForFinalCheck = false;
      const clear = json(200, { nowPlaying: [] });
      const http = new MockHttp().on('https://lichess.org/api/account/playing', async () => {
        if (!waitForFinalCheck) return clear;
        checkStarted.resolve();
        return checkResult.promise;
      });
      const a = await boot(await newDb(), { signedIn: true, http, beginnerFeatures: true });
      const study = a.s.study!;
      const saved = await study.createStudy({ title: 'Fair play during Lab review' });
      const root = (await study.tree(saved.id)).nodes[0]!;
      const run = a.db.run.bind(a.db);
      const afterInsert = vi.spyOn(a.db, 'run').mockImplementation(async (sql, params) => {
        const result = await run(sql, params);
        if (sql.startsWith('INSERT INTO study_evaluations')) {
          a.clock.now += 11_000; // expire the cleared remote probe only after the engine result has been saved
          waitForFinalCheck = true;
        }
        return result;
      });
      try {
        const evaluated = study.evaluate(saved.id, root.id, { depth: 6, movetimeMs: 500 });
        const checked = expect(evaluated).rejects.toThrow(/locked while a game/i);
        await checkStarted.promise;
        await a.s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE',
          playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } });
        checkResult.resolve(clear);
        await checked;
      } finally {
        checkResult.resolve(clear);
        afterInsert.mockRestore();
        a.H.dispose();
        await a.db.close();
      }
    });

    it('signed in + online + a game in progress: analysis is refused; Lichess says clear: the normal review-only rule applies', async () => {
      let answer: 'playing' | 'clear' | 'down' = 'playing';
      const http = new MockHttp().on('https://lichess.org/api/account/playing', () =>
        (answer === 'playing' ? json(200, PLAYING) : answer === 'clear' ? json(200, { nowPlaying: [] }) : json(503, {})));
      const a = await boot(await newDb(), { signedIn: true, http });
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/playing a game on Lichess/);
      await expect(a.s.training.openings.noveltyScan('C50')).rejects.toThrow(/playing a game on Lichess/);
      answer = 'down';
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/could not confirm/); // online but unconfirmable: fail closed
      answer = 'clear';
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/own finished games/); // lock passed; free-FEN rule still applies
      expect(http.calls.every((c) => c.url !== 'https://lichess.org/api/account/playing' || c.headers?.Authorization === 'Bearer tok')).toBe(true);
      a.H.dispose();
    });

    it('a clear answer is reused for a few seconds only, then Lichess is asked again', async () => {
      let n = 0;
      const http = new MockHttp().on('https://lichess.org/api/account/playing', () => { n++; return json(200, { nowPlaying: [] }); });
      const a = await boot(await newDb(), { signedIn: true, http });
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/own finished games/);
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/own finished games/);
      expect(n).toBe(1);
      await a.clock.advance(11_000);
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/own finished games/);
      expect(n).toBe(2);
      a.H.dispose();
    });

    it('residual risk: offline or signed out the app cannot know, so it does not block (and does not call Lichess)', async () => {
      const http = new MockHttp().on('https://lichess.org/api/account/playing', json(200, PLAYING));
      const offline = await boot(await newDb(), { signedIn: true, http, online: () => false });
      await expect(offline.s.gameService.analysePosition(START)).rejects.toThrow(/own finished games/);
      const out = await boot(await newDb(), { signedIn: false, http });
      await expect(out.s.gameService.analysePosition(START)).rejects.toThrow(/own finished games/);
      expect(http.calls).toHaveLength(0);
      offline.H.dispose(); out.H.dispose();
    });
  });

  // ----------------------------------------------------------------------------------------------------- M2
  describe('M2: the persisted bot-game row holds the lock until an ENDED row exists', () => {
    it('an intent row written before the challenge (crash before the game id was stored) locks, signed out too', async () => {
      const db = await newDb();
      await plantStart(db, 'botgame-intent-x1', { lichessGameId: null, intent: true, botName: 'maia1', botId: 'maia1', initialSec: 600, incrementSec: 0, startedAtMs: 1 });
      const a = await boot(db, { signedIn: false });
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/not been confirmed as finished/);
      await expect(a.s.gameService.getReview('any')).rejects.toThrow(/locked/i);
      expect(await a.s.lichess.liveGameLock()).toMatchObject({ locked: true });
      expect(await ended(db)).toBe(0);
      a.H.dispose();
    });

    it('a game row whose stream cannot start (signed out / token discarded) still locks; the end row appears only on release', async () => {
      const db = await newDb();
      await plantStart(db, 'botgame-bot00001', { lichessGameId: 'bot00001', botName: 'maia1', botId: 'maia1', initialSec: 600, incrementSec: 0, startedAtMs: 1 });
      const a = await boot(db, { signedIn: false, stream: new Streams() });
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/not been confirmed as finished/);
      await expect(a.s.gameService.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } })).rejects.toThrow(/Lichess bot game/);
      await expect(a.s.backup.deleteAllData()).rejects.toThrow(/bot game/);
      // Lichess cannot be asked (signed out) and the player has not confirmed: refused
      expect(await a.s.lichess.clearLiveGameLock()).toMatchObject({ cleared: false });
      expect((await a.s.lichess.liveGameLock()).locked).toBe(true);
      // explicit "my game is over" lifts it and records the end
      expect(await a.s.lichess.clearLiveGameLock({ confirmedGameOver: true })).toMatchObject({ cleared: true });
      expect((await a.s.lichess.liveGameLock()).locked).toBe(false);
      expect(await ended(db)).toBe(1);
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/own finished games/);
      a.H.dispose();
      // and it stays lifted after a restart
      const b = await boot(db, { signedIn: false, stream: new Streams() });
      expect((await b.s.lichess.liveGameLock()).locked).toBe(false);
      b.H.dispose();
    });

    it('the player cannot override a game Lichess reports as running; Lichess saying "no game" lifts the lock by itself', async () => {
      const db = await newDb();
      await plantStart(db, 'botgame-intent-x2', { lichessGameId: null, intent: true, botName: 'maia1', botId: 'maia1', initialSec: 600, incrementSec: 0, startedAtMs: 1 });
      let playing = true;
      const http = new MockHttp().on('https://lichess.org/api/account/playing', () => json(200, playing ? PLAYING : { nowPlaying: [] }));
      const a = await boot(db, { signedIn: true, http });
      expect(await a.s.lichess.clearLiveGameLock({ confirmedGameOver: true })).toMatchObject({ cleared: false, message: expect.stringMatching(/still playing/) });
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/not been confirmed as finished/);
      playing = false;
      await a.clock.advance(11_000);
      await expect(a.s.gameService.analysePosition(START)).rejects.toThrow(/own finished games/); // lock lifted by Lichess's answer
      expect(await ended(db)).toBe(1);
      a.H.dispose();
    });

    it('the lock row is written BEFORE the challenge request leaves the phone; a dropped request keeps the lock, a 4xx refusal does not', async () => {
      const db = await newDb();
      const rowsAtRequest: number[] = [];
      let challenge: 'drop' | 'refuse' = 'drop';
      const http = new MockHttp()
        .on('https://lichess.org/api/user/maia1', json(200, { id: 'maia1', username: 'maia1', title: 'BOT' }))
        .on('https://lichess.org/api/challenge/maia1', async () => {
          rowsAtRequest.push(Number((await db.get<{ c: number }>("SELECT COUNT(*) c FROM audit_log WHERE event = 'LICHESS_BOT_GAME'"))!.c));
          if (challenge === 'drop') throw new Error('connection reset');
          return json(400, { error: 'refused' });
        })
        .on('https://lichess.org/api/account/playing', () => json(200, PLAYING));
      const a = await boot(db, { signedIn: true, http, stream: new Streams() });
      await a.s.settings.update({ botSparring: true });
      await expect(a.s.lichess.bot.challenge({ botUsername: 'maia1', initialSec: 600, incrementSec: 0 })).rejects.toBeTruthy();
      expect(rowsAtRequest).toEqual([1]);
      expect(await a.s.lichess.liveGameLock()).toMatchObject({ locked: true }); // the game may exist: lock stays
      expect(await ended(db)).toBe(0);
      a.H.dispose();

      const db2 = await newDb();
      challenge = 'refuse';
      const b = await boot(db2, { signedIn: true, http, stream: new Streams() });
      await b.s.settings.update({ botSparring: true });
      await expect(b.s.lichess.bot.challenge({ botUsername: 'maia1', initialSec: 600, incrementSec: 0 })).rejects.toThrow(/400/);
      expect((await b.s.lichess.liveGameLock()).locked).toBe(false); // definite refusal: no game exists
      expect(await ended(db2)).toBe(1);
      b.H.dispose();
    });
  });

  // ------------------------------------------------------------------------------------------- M2 (re-audit)
  describe('M2 re-audit: an empty /api/account/playing cannot release a lock inside the challenge round trip', () => {
    it('a young intent row survives an empty Lichess answer; it is released only after 60 s', async () => {
      const db = await newDb();
      const clock = new FakeClock();
      await plantStart(db, 'botgame-intent-young', { lichessGameId: null, intent: true, botName: 'maia1', botId: 'maia1', initialSec: 600, incrementSec: 0, startedAtMs: clock.nowMs() });
      const http = new MockHttp().on('https://lichess.org/api/account/playing', json(200, { nowPlaying: [] }));
      const a = await boot(db, { signedIn: true, http, clock });
      expect(await a.s.lichess.liveGameLock()).toMatchObject({ locked: true });
      expect(await a.s.lichess.clearLiveGameLock()).toMatchObject({ cleared: false });
      expect(await ended(db)).toBe(0);
      await clock.advance(61_000);
      expect(await a.s.lichess.liveGameLock()).toMatchObject({ locked: false });
      expect(await ended(db)).toBe(1);
      a.H.dispose();
    });

    it('concurrent lock check with an empty answer during the challenge does not release; after attach and a restart the lock holds until an ENDED row', async () => {
      const db = await newDb();
      const clock = new FakeClock();
      let concurrent: Promise<unknown> | null = null;
      let a: Awaited<ReturnType<typeof boot>>;
      const http = new MockHttp()
        .on('https://lichess.org/api/user/maia1', json(200, { id: 'maia1', username: 'maia1', title: 'BOT' }))
        .on('https://lichess.org/api/challenge/maia1', () => {
          // intent row is persisted; a second caller asks Lichess, which (not yet listing the game) answers "clear"
          concurrent = a.s.lichess.liveGameLock();
          return json(200, { id: 'bot00001', status: 'created' });
        })
        .on('https://lichess.org/api/account/playing', json(200, { nowPlaying: [] }));
      a = await boot(db, { signedIn: true, http, stream: new Streams(), clock });
      await a.s.settings.update({ botSparring: true });
      await a.s.lichess.bot.challenge({ botUsername: 'maia1', initialSec: 600, incrementSec: 0 });
      await concurrent;
      expect(await ended(db)).toBe(0);
      expect(await a.s.lichess.liveGameLock()).toMatchObject({ locked: true });
      const row = await db.get<{ detail: string }>("SELECT detail FROM audit_log WHERE event = 'LICHESS_BOT_GAME'");
      expect(JSON.parse(row!.detail).lichessGameId).toBe('bot00001');
      a.H.dispose();
      // restart offline and signed out (no stream to resume, Lichess cannot be asked): the persisted row alone holds the lock
      const b = await boot(db, { signedIn: false, http, online: () => false, clock });
      expect(await b.s.lichess.liveGameLock()).toMatchObject({ locked: true });
      expect(await ended(db)).toBe(0);
      expect(await b.s.lichess.clearLiveGameLock({ confirmedGameOver: true })).toMatchObject({ cleared: true });
      expect(await ended(db)).toBe(1);
      expect((await b.s.lichess.liveGameLock()).locked).toBe(false);
      b.H.dispose();
    });
  });
});
