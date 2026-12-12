import { LichessQueue } from '../../src/lichess/queue';
import { LichessStudies, StudySyncConflictError, computeSyncState, repertoireToPgn, studyContentHash } from '../../src/lichess/studies';
import type { HttpRequest } from '../../src/shared/platform';
import { freshDb } from '../shared/testDb';
import { FakeClock, MockHttp, json, seqIds } from './helpers';

const S0 = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const S1 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const S2 = 'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
const S2b = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';

/** In-memory fake of the study endpoints. */
class FakeStudy {
  chapters: Array<{ id: string; name: string; pgn: string }> = [];
  failDelete = false;
  private n = 0;
  handler = (req: HttpRequest) => {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/api/study/STUDY1.pgn') {
      return { status: 200, headers: {}, body: this.chapters.map((c) => c.pgn).join('\n\n') };
    }
    if (req.method === 'POST' && url.pathname === '/api/study/STUDY1/import-pgn') {
      const form = new URLSearchParams(req.body);
      const c = { id: `ch${++this.n}`, name: form.get('name')!, pgn: `[Event "${form.get('name')}"]\n[UTCDate "2026.11.${this.n}"]\n\n${form.get('pgn')!.replace(/^\[.*\]\n/gm, '').trim()}` };
      this.chapters.push(c);
      return json(200, { chapters: [{ id: c.id, name: c.name }] });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/study/STUDY1/')) {
      if (this.failDelete) return json(403, {});
      const id = url.pathname.split('/').pop();
      this.chapters = this.chapters.filter((c) => c.id !== id);
      return { status: 204, headers: {}, body: '' };
    }
    return json(404, {});
  };
}

async function setup() {
  const clock = new FakeClock();
  const db = await freshDb();
  await db.run("INSERT INTO repertoires (id, name, color, coverage, arsenal_type) VALUES ('rep1', 'Sicilian Najdorf', 'BLACK', 'BLACK_VS_E4', 'SHARP_MUST_WIN')");
  await db.run(`INSERT INTO repertoire_nodes (id, repertoire_id, parent_id, fen_before, fen_after, uci, san, ply, is_player_move) VALUES
    ('n1', 'rep1', NULL, ?, ?, 'e2e4', 'e4', 1, 0),
    ('n2', 'rep1', 'n1', ?, ?, 'c7c5', 'c5', 2, 1)`, [S0, S1, S1, S2]);
  const study = new FakeStudy();
  const http = new MockHttp().on('https://lichess.org/api/study/', study.handler);
  const queue = new LichessQueue({ http, time: clock, scheduler: clock });
  const studies = new LichessStudies({ queue, db, getToken: async () => 'tok', time: clock, ids: seqIds('s') });
  return { db, http, study, studies, clock };
}

describe('Studies sync (FR-LICH-08)', () => {
  test('starting-position edits change the content hash even when the SAN text is identical', async () => {
    const normal = await studyContentHash('1. e4 *');
    const setup = await studyContentHash('[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]\n[SetUp "1"]\n\n1. e4 *');
    expect(setup.hash).not.toBe(normal.hash);
  });
  test('simultaneous pushes share one mutation lease and never create duplicate chapters', async () => {
    const { study,studies } = await setup();
    const results = await Promise.all([studies.pushRepertoire('rep1','STUDY1'),studies.pushRepertoire('rep1','STUDY1')]);
    expect(study.chapters).toHaveLength(1);
    expect(results.map((result) => result.pushed)).toEqual([true,false]);
  });
  test('a recorded conflict without a common base stays a conflict at local version zero', async () => {
    const { db, study, studies } = await setup();
    await db.run("UPDATE repertoires SET version=0 WHERE id='rep1'");
    study.chapters.push({ id: 'external', name: 'Other', pgn: '1. d4 d5 *' });
    expect((await studies.getSyncStatus('rep1', 'STUDY1')).state).toBe('CONFLICT');
    expect((await studies.getSyncStatus('rep1', 'STUDY1')).state).toBe('CONFLICT');
  });

  test('restarts an interrupted replacement without importing another chapter', async () => {
    const { db, study, studies, http, clock } = await setup();
    await studies.pushRepertoire('rep1', 'STUDY1');
    await db.run("UPDATE repertoires SET version=2 WHERE id='rep1'");
    study.failDelete = true;
    await expect(studies.pushRepertoire('rep1', 'STUDY1')).rejects.toThrow();
    expect(study.chapters).toHaveLength(2);
    study.failDelete = false;
    const restarted = new LichessStudies({ queue: new LichessQueue({ http, time: clock, scheduler: clock }), db, getToken: async () => 'tok', time: clock });
    expect(await restarted.pushRepertoire('rep1', 'STUDY1')).toMatchObject({ pushed: true, state: 'IN_SYNC' });
    expect(http.calls.filter((c) => c.method === 'POST')).toHaveLength(2);
    expect(study.chapters.map((c) => c.id)).toEqual(['ch2']);
  });

  test('annotated game export does not create a false repertoire conflict or hide a real edit', async () => {
    const { studies, study } = await setup();
    await studies.pushRepertoire('rep1', 'STUDY1');
    await studies.pushGamePgn('STUDY1', '1. d4 d5 *', 'My game');
    expect((await studies.getSyncStatus('rep1', 'STUDY1')).state).toBe('IN_SYNC');
    study.chapters[0]!.pgn += ' { genuine external edit }';
    await studies.pushGamePgn('STUDY1', '1. c4 e5 *', 'Another game');
    expect((await studies.getSyncStatus('rep1', 'STUDY1')).state).toBe('REMOTE_AHEAD');
  });

  test('computeSyncState covers all four states', () => {
    const base = { localVersion: 2, localEmpty: false, remoteHash: 'h1', remoteEmpty: false };
    expect(computeSyncState({ ...base, record: { repertoireVersion: 2, remoteHash: 'h1' } })).toBe('IN_SYNC');
    expect(computeSyncState({ ...base, localVersion: 3, record: { repertoireVersion: 2, remoteHash: 'h1' } })).toBe('LOCAL_AHEAD');
    expect(computeSyncState({ ...base, remoteHash: 'h2', record: { repertoireVersion: 2, remoteHash: 'h1' } })).toBe('REMOTE_AHEAD');
    expect(computeSyncState({ ...base, localVersion: 3, remoteHash: 'h2', record: { repertoireVersion: 2, remoteHash: 'h1' } })).toBe('CONFLICT');
    expect(computeSyncState({ ...base, record: null })).toBe('CONFLICT');
    expect(computeSyncState({ ...base, remoteEmpty: true, record: null })).toBe('LOCAL_AHEAD');
  });

  test('content hash ignores headers Lichess rewrites', async () => {
    const a = await studyContentHash('[Event "x"]\n[UTCDate "2026.01.01"]\n\n1. e4 c5 *');
    const b = await studyContentHash('[Event "y"]\n[UTCDate "2026.02.02"]\n\n1. e4 c5 *');
    expect(a.hash).toBe(b.hash);
    expect((await studyContentHash('')).empty).toBe(true);
  });

  test('repertoire → PGN with variations', async () => {
    const { db } = await setup();
    await db.run("INSERT INTO repertoire_nodes (id, repertoire_id, parent_id, fen_before, fen_after, uci, san, ply, is_player_move) VALUES ('n3', 'rep1', 'n1', ?, ?, 'e7e5', 'e5', 2, 1)", [S1, S2b]);
    const { pgn } = await repertoireToPgn(db, 'rep1');
    expect(pgn).toContain('[Event "Sicilian Najdorf"]');
    expect(pgn).toMatch(/1\. e4 c5 \( 1\.\.\. e5 \)/);
  });

  test('push → IN_SYNC; remote edit + local edit → CONFLICT; push refused without force; never auto-overwrites', async () => {
    const { db, study, studies, http } = await setup();
    const first = await studies.pushRepertoire('rep1', 'STUDY1');
    expect(first).toEqual({ pushed: true, state: 'IN_SYNC' });
    expect(study.chapters).toHaveLength(1);
    const importCall = http.calls.find((c) => c.method === 'POST')!;
    expect(importCall.headers!.Authorization).toBe('Bearer tok');
    expect(new URLSearchParams(importCall.body).get('orientation')).toBe('black');
    let rec = await db.get<{ sync_state: string; repertoire_version: number; chapter_map: string; last_push_at: string }>('SELECT * FROM study_sync_records');
    expect(rec).toMatchObject({ sync_state: 'IN_SYNC', repertoire_version: 1 });
    expect(JSON.parse(rec!.chapter_map).chapters).toEqual({ 'Sicilian Najdorf': 'ch1' });
    expect((await studies.getSyncStatus('rep1', 'STUDY1')).state).toBe('IN_SYNC');

    // Local edit only → LOCAL_AHEAD → push replaces our own chapter.
    await db.run("UPDATE repertoires SET version = 2 WHERE id = 'rep1'");
    expect((await studies.pushRepertoire('rep1', 'STUDY1')).pushed).toBe(true);
    expect(study.chapters.map((c) => c.id)).toEqual(['ch2']);

    // Both sides change → CONFLICT.
    study.chapters[0]!.pgn += ' { added on Lichess }';
    await db.run("UPDATE repertoires SET version = 3 WHERE id = 'rep1'");
    const pullsBefore = study.chapters.map((c) => c.pgn);
    await expect(studies.pushRepertoire('rep1', 'STUDY1')).rejects.toBeInstanceOf(StudySyncConflictError);
    expect(study.chapters.map((c) => c.pgn)).toEqual(pullsBefore); // remote untouched
    rec = await db.get('SELECT * FROM study_sync_records');
    expect(rec!.sync_state).toBe('CONFLICT');
    const pull = await studies.pullStudy('rep1', 'STUDY1');
    expect(pull).toMatchObject({ state: 'CONFLICT', canApply: false });
    expect(pull.remotePgn).toContain('added on Lichess');
    const nodes = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM repertoire_nodes WHERE repertoire_id = 'rep1'");
    expect(nodes!.n).toBe(2); // pull never writes the repertoire

    // Explicit "keep mine" resolves it.
    expect(await studies.pushRepertoire('rep1', 'STUDY1', { force: true })).toEqual({ pushed: true, state: 'IN_SYNC' });
  });

  test('remote-only change → REMOTE_AHEAD → pull can apply → confirmPull → IN_SYNC', async () => {
    const { db, study, studies } = await setup();
    await studies.pushRepertoire('rep1', 'STUDY1');
    study.chapters[0]!.pgn = study.chapters[0]!.pgn.replace('*', '2. Nf3 *');
    const pull = await studies.pullStudy('rep1', 'STUDY1');
    expect(pull).toMatchObject({ state: 'REMOTE_AHEAD', canApply: true });
    await expect(studies.pushRepertoire('rep1', 'STUDY1')).rejects.toBeInstanceOf(StudySyncConflictError);
    await db.run("UPDATE repertoires SET version = 2 WHERE id = 'rep1'"); // caller merged the line
    await studies.confirmPull('rep1', 'STUDY1', pull.remoteHash, 2);
    expect((await studies.getSyncStatus('rep1', 'STUDY1')).state).toBe('IN_SYNC');
    expect((await db.get<{ last_pull_at: string | null }>('SELECT last_pull_at FROM study_sync_records'))!.last_pull_at).not.toBeNull();
  });
});
