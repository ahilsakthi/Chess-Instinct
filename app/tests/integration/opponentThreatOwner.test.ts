import { expect, it, vi } from 'vitest';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { EngineBridge } from '../../src/engine/engineBridge';
import { createRealServices } from '../../src/integration/realServices';
import { importPgn } from '../../src/lichess/gamesSync';
import type { UciEngine } from '../../src/shared/types';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import { deferred } from '../lichess/helpers';
import { freshDb } from '../shared/testDb';

const STUDY = { kind: 'STUDY', studyId: 'study-a', nodeId: 'node-a' } as const;
const FEN = '4k3/8/8/8/8/1r6/1P6/4K3 w - - 0 1';
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const ENGINE: UciEngine = { impl: 'STOCKFISH_WASM', async init() {}, async setOption() {}, async newGame() {}, async stop() {}, async quit() {},
  async analyse() { throw new Error('Threat views use board rules, without an engine search.'); } };

async function fixture(isOnline: () => Promise<boolean> = async () => true) {
  const db = await freshDb(), time = new FakeTime(), now = time.nowIso();
  await db.run("INSERT INTO cloud_accounts(player_id,google_subject,name,last_seen_at) VALUES ('owner-a','subject-a','First',?),('owner-b','subject-b','Second',?)", [now, now]);
  await db.run("INSERT INTO cloud_session(id,player_id,signed_in) VALUES(1,'owner-a',1)");
  await db.run("INSERT INTO analysis_studies(id,title,root_fen,created_at,updated_at) VALUES('study-a','Saved board',?,?,?)", [FEN, now, now]);
  await db.run("INSERT INTO analysis_nodes(id,study_id,fen,created_at) VALUES('node-a','study-a',?,?)", [FEN, now]);
  const { gameIds: [gameId] } = await importPgn(db, '[White "First"]\n[Black "Opponent"]\n[Result "1-0"]\n\n1. e4 1-0', { playerName: 'First' });
  const handle = await createRealServices({ db, time, ids: seqIds('threat-owner'), engine: new EngineBridge({ wasm: async () => ENGINE }), secrets: new MemorySecretStore(),
    openBytes: openSqlJsDb, createTempDb: openSqlJsDb, beginnerFeatures: true, analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false,
    seedContent: async () => undefined, timers: { setInterval: () => 0, clearInterval: () => undefined },
    googleAuth: { async signIn() { return { subject: 'subject-a', name: 'First' }; }, async restore() { return { subject: 'subject-a', name: 'First' }; },
      async signOut() {}, async request() { throw new Error('No external requests'); } },
    http: { async request() { throw new Error('No external requests'); } }, connectivity: { isOnline } });
  const review = { kind: 'REVIEW', fen: START, context: { gameId: gameId!, fromPly: 0 } } as const;
  return { db, handle, threats: handle.services.positionThreats!, review };
}

it('withholds saved threats if ownership changes during the final fair-play check', async () => {
  const entered = deferred<void>(), resume = deferred<void>();
  let checks = 0;
  let probing = false;
  const f = await fixture(async () => {
    // A signed-in threat view checks the connection, then fair play before and after reading.
    if (probing && ++checks === 3) { entered.resolve(); await resume.promise; }
    return true;
  });
  try {
    await f.handle.idle();
    probing = true;
    const answer = f.threats(STUDY);
    await Promise.race([entered.promise, answer.then(() => { throw new Error('The final fair-play check did not run.'); })]);
    await f.db.run("UPDATE cloud_session SET player_id='owner-b' WHERE id=1");
    resume.resolve();
    await expect(answer).rejects.toThrow(/account changed/i);
  } finally { resume.resolve(); f.handle.dispose(); await f.db.close(); }
}, 30_000);

it('rechecks the persisted owner after an in-flight completed-game owner read', async () => {
  const f = await fixture();
  try {
    await expect(f.threats(f.review)).resolves.toMatchObject({ basis: 'IF_PASS' });
    const captured = deferred<void>(), resume = deferred<void>();
    const get = f.db.get.bind(f.db);
    let reads = 0;
    const readOwner = vi.spyOn(f.db, 'get').mockImplementation(async <T>(sql: string, params?: unknown[]) => {
      const row = await get<T>(sql, params);
      if (sql.startsWith('SELECT a.*, s.signed_in FROM cloud_session') && ++reads === 2) {
        captured.resolve();
        await resume.promise;
      }
      return row;
    });
    try {
      const answer = f.threats(f.review);
      await Promise.race([captured.promise, answer.then(() => { throw new Error('The final account read did not run.'); })]);
      await f.db.run('UPDATE cloud_session SET signed_in=0 WHERE id=1');
      resume.resolve();
      await expect(answer).rejects.toThrow(/account changed/i);
    } finally { resume.resolve(); readOwner.mockRestore(); }
  } finally { f.handle.dispose(); await f.db.close(); }
}, 30_000);
