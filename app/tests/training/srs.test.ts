// FR-OPEN-01, FR-OPEN-04, FR-OPEN-06, FR-STAT-03, BRD §3.6
import { describe, expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertGame, seqIds } from './helpers';
import { updateSettings, DEFAULT_ARSENAL_WEIGHTS, type ArsenalType } from '../../src/domain/calibration';
import {
  addShockToRepertoire, buildSession, buildSessionItems, createRepertoire, debriefGame, explorerBands, fenOf, findShockSideline, firstDeviation, getNode, playUci, positionFromFen,
  getRepertoireNodes, importRepertoirePgn as importRawPgn, interleaveByWeights, lineRetention, mainlinePlies, openingDebrief, parsePgnGames,
  reviewNode, scheduleReview, submitShockReply, recheckPendingShocks, winProb, type SrsFields, type SrsShockItem, type TreeNode,
} from '../../src/domain/srsScheduler';
import type { AnalysisProvider, ExplorerPort, ExplorerResult } from '../../src/shared/ports';
import type { AnalysisResult } from '../../src/shared/types';

const ITALIAN = '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. c3 Nf6 5. d3 d6 6. O-O O-O 7. Re1 a6 8. a4 *';
const WHITE_FIRST = ['e4', 'd4', 'c4', 'Nf3', 'g3', 'b3', 'f4', 'Nc3', 'e3', 'd3', 'c3', 'b4', 'a3', 'h3', 'g4', 'a4', 'h4', 'f3', 'Na3', 'Nh3'];

// Scheduling and recall fixtures represent already-taught lines; unseen instruction is covered separately.
async function importRepertoirePgn(...args: Parameters<typeof importRawPgn>) {
 const result = await importRawPgn(...args);
 await args[0].run('UPDATE repertoire_nodes SET last_reviewed_at = ? WHERE repertoire_id = ? AND last_reviewed_at IS NULL', [args[2].nowIso(), args[3]]);
 return result;
}
async function setup() {
  const db = await freshDb();
  const time = new FakeTime();
  const ids = seqIds();
  return { db, time, ids };
}

function plies(pgn: string) { return mainlinePlies(parsePgnGames(pgn)[0]!); }

describe('weighted interleave', () => {
  it('pure: 20 picks at .40/.25/.20/.15 give 8/5/4/3 and interleave', () => {
    const q = (t: string) => Array.from({ length: 20 }, (_, i) => `${t}${i}`);
    const out = interleaveByWeights({ CLASSICAL_PRIMARY: q('C'), BULLETPROOF_SOLID: q('B'), SHARP_MUST_WIN: q('S'), SURPRISE_SIDELINE: q('X') }, DEFAULT_ARSENAL_WEIGHTS, 20);
    const count = (p: string) => out.filter((x) => x.startsWith(p)).length;
    expect([count('C'), count('B'), count('S'), count('X')]).toEqual([8, 5, 4, 3]);
    expect(out.slice(0, 4).map((x) => x[0]).sort()).toEqual(['B', 'C', 'C', 'S'].sort()); // not blocked by arsenal
  });

  it('renormalises when an arsenal is empty / exhausted', () => {
    const out = interleaveByWeights({ CLASSICAL_PRIMARY: ['c1', 'c2'], SURPRISE_SIDELINE: ['x1', 'x2', 'x3', 'x4'] }, DEFAULT_ARSENAL_WEIGHTS);
    expect(out).toHaveLength(6);
    expect(out.filter((x) => x.startsWith('c'))).toEqual(['c1', 'c2']);
  });

  it('DB session interleaves due cards across all active arsenals by settings weights', async () => {
    const { db, time, ids } = await setup();
    await updateSettings(db, time, { shock_injection_rate: 0 });
    const types: ArsenalType[] = ['CLASSICAL_PRIMARY', 'BULLETPROOF_SOLID', 'SHARP_MUST_WIN', 'SURPRISE_SIDELINE'];
    for (const t of types) {
      const rep = await createRepertoire(db, ids, time, { name: t, color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: t });
      // Ten different board positions, rather than ten alternative answers to the same starting board.
      const pgn = ITALIAN.replace(' *', ' h6 9. Bb3 Be6 10. Bxe6 fxe6 *');
      const r = await importRepertoirePgn(db, ids, time, rep, pgn);
      expect(r.nodesAdded).toBe(20);
    }
    // an inactive arsenal is ignored
    const off = await createRepertoire(db, ids, time, { name: 'off', color: 'BLACK', coverage: 'BLACK_VS_E4', arsenalType: 'CLASSICAL_PRIMARY' });
    await importRepertoirePgn(db, ids, time, off, '1. e4 c5 *');
    await db.run('UPDATE repertoires SET is_active = 0 WHERE id = ?', [off]);
    const items = await buildSessionItems(db, time, { limit: 20 });
    const by = (t: ArsenalType) => items.filter((i) => i.kind === 'CARD' && i.arsenalType === t).length;
    expect(types.map(by)).toEqual([8, 5, 4, 3]);
  });
});

describe('drilling one set (the set card a player taps)', () => {
  it('repertoireId scopes the session to that set; without it the session is still mixed', async () => {
    const { db, time, ids } = await setup();
    await updateSettings(db, time, { shock_injection_rate: 0 });
    const classical = await createRepertoire(db, ids, time, { name: 'Main (Classical)', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
    await importRepertoirePgn(db, ids, time, classical, '1. e4 e5 2. Nf3 Nc6 3. Bc4 *');
    const sharp = await createRepertoire(db, ids, time, { name: 'Aggressive', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'SHARP_MUST_WIN' });
    await importRepertoirePgn(db, ids, time, sharp, '1. d4 d5 2. c4 *');
    const only = await buildSessionItems(db, time, { repertoireId: classical, limit: 20 });
    expect(only.length).toBe(3);
    expect(only.every((i) => i.repertoireId === classical)).toBe(true);
    const mixed = await buildSessionItems(db, time, { limit: 20 });
    expect(new Set(mixed.map((i) => i.repertoireId)).size).toBe(2);
    // A set with nothing due opens empty rather than silently drilling another set's lines.
    const none = await buildSessionItems(db, time, { repertoireId: 'no-such-set', limit: 20 });
    expect(none).toEqual([]);
  });
});

describe('repertoire import', () => {
  it('builds the tree with player/opponent moves; DB enforces root uniqueness', async () => {
    const { db, time, ids } = await setup();
    const rep = await createRepertoire(db, ids, time, { name: 'Italian', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
    const r1 = await importRepertoirePgn(db, ids, time, rep, ITALIAN.replace('4. c3', '4. c3 (4. O-O Nf6 5. d3)'));
    expect(r1.nodesAdded).toBe(18);
    const nodes = await getRepertoireNodes(db, rep);
    const root = nodes.find((n) => n.parent_id === null)!;
    expect(root.san).toBe('e4');
    expect(root.is_player_move).toBe(1);
    expect(nodes.find((n) => n.san === 'e5')!.is_player_move).toBe(0);
    const castle = nodes.find((n) => n.san === 'O-O' && n.ply === 11)!;
    expect(castle.uci).toBe('e1g1');
    // re-import is idempotent
    const r2 = await importRepertoirePgn(db, ids, time, rep, ITALIAN);
    expect(r2.nodesAdded).toBe(0);
    // DB unique index rejects a duplicate root (parent NULL)
    await expect(db.run(
      `INSERT INTO repertoire_nodes (id, repertoire_id, parent_id, fen_before, fen_after, uci, san, ply, is_player_move) VALUES ('dup', ?, NULL, 'a', 'b', 'e2e4', 'e4', 1, 1)`, [rep],
    )).rejects.toThrow(/UNIQUE/);
  });
});

describe('review: no undo, requeue, FSRS', () => {
  it('wrong move: lapses+1, interval 1, re-queued in the same session, cannot be undone', async () => {
    const { db, time, ids } = await setup();
    await updateSettings(db, time, { shock_injection_rate: 0 });
    const rep = await createRepertoire(db, ids, time, { name: 'r', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
    await importRepertoirePgn(db, ids, time, rep, '1. e4 e5 2. Nf3 *');
    const session = await buildSession(db, ids, time);
    expect(session.remaining).toBe(2);
    const first = session.current();
    if (!first || first.kind !== 'CARD') throw new Error('expected card');
    const wrong = await session.review(first.nodeId, 'd2d4');
    expect(wrong.correct).toBe(false);
    expect(wrong.explanation).toContain('Book move');
    const node = (await getNode(db, first.nodeId))!;
    expect(node.srs_lapses).toBe(1);
    expect(node.srs_interval_days).toBe(1);
    expect(session.remaining).toBe(2);
    const last = session.items[session.items.length - 1]!;
    expect(last.kind === 'CARD' && last.nodeId === first.nodeId && last.requeued).toBe(true);
    // no undo / takeback surface exists
    for (const k of ['undo', 'takeback', 'takeBack', 'revert', 'rollback']) expect((session as unknown as Record<string, unknown>)[k]).toBeUndefined();
    // the requeued retry is logged as not-first-try and leaves the 1-day interval in place
    const next = session.current()!;
    expect(next).toMatchObject({ kind: 'CARD', ply: 3 });
    if (next.kind === 'CARD') await session.review(next.nodeId, 'g1f3');
    const retry = await session.review(first.nodeId, 'e2e4');
    expect(retry.correct).toBe(true);
    expect(retry.firstTry).toBe(false);
    expect((await getNode(db, first.nodeId))!.srs_interval_days).toBe(1);
    const logs = await db.all<{ is_correct: number; was_first_try: number }>('SELECT is_correct, was_first_try FROM srs_review_log WHERE repertoire_node_id = ? ORDER BY reviewed_at, rowid', [first.nodeId]);
    expect(logs).toEqual([{ is_correct: 0, was_first_try: 1 }, { is_correct: 1, was_first_try: 0 }]);
    // an answered card cannot be answered again (answers are final)
    await expect(session.review(first.nodeId, 'e2e4')).rejects.toThrow(/not pending/);
  });

  it('FSRS intervals grow on consecutive correct reviews (pure and persisted)', async () => {
    let f: SrsFields = { srs_ease: 2.5, srs_stability: null, srs_interval_days: 0, srs_repetitions: 0, srs_lapses: 0, srs_next_review_at: '2026-12-01T00:00:00.000Z', last_reviewed_at: null };
    const intervals: number[] = [];
    for (let i = 0; i < 5; i++) { f = scheduleReview(f, true, f.srs_next_review_at); intervals.push(f.srs_interval_days); }
    for (let i = 1; i < intervals.length; i++) expect(intervals[i]!).toBeGreaterThan(intervals[i - 1]!);
    const lapsed = scheduleReview(f, false, f.srs_next_review_at);
    expect(lapsed.srs_interval_days).toBe(1);
    expect(lapsed.srs_lapses).toBe(1);
    expect(lapsed.srs_stability!).toBeLessThan(f.srs_stability!);

    const { db, time, ids } = await setup();
    const rep = await createRepertoire(db, ids, time, { name: 'r', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
    await importRepertoirePgn(db, ids, time, rep, '1. e4 *');
    const nodeId = (await getRepertoireNodes(db, rep))[0]!.id;
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      const out = await reviewNode(db, ids, time, nodeId, 'e2e4');
      seen.push(out.intervalAfter);
      time.set(out.nextReviewAt);
    }
    expect(seen[3]!).toBeGreaterThan(seen[0]!);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });
});

// ------------------------------------------------------------------ shocks

class FakeExplorer implements ExplorerPort {
  calls: string[] = [];
  constructor(private readonly result: ExplorerResult | null) {}
  async lookup(_db: 'masters' | 'lichess' | 'player', fen: string): Promise<ExplorerResult | null> { this.calls.push(fen); return this.result; }
}
const EXPLORER_MOVES: ExplorerResult = {
  white: 100, draws: 50, black: 50, fromCache: false,
  moves: [
    { uci: 'e8g8', san: 'O-O', white: 60, draws: 30, black: 30 },
    { uci: 'a7a6', san: 'a6', white: 20, draws: 10, black: 10 },
    { uci: 'h7h6', san: 'h6', white: 3, draws: 0, black: 0 },
  ],
};
function fakeAnalysis(cpFor: (fen: string) => number): AnalysisProvider {
  return { async analyse(fen): Promise<AnalysisResult> { return { fen, depth: 12, engine: 'STOCKFISH_WASM', lines: [{ moves: [], cp: cpFor(fen), mate: null, depth: 12, multipv: 1 }] }; } };
}

async function shockSetup() {
  const s = await setup();
  await updateSettings(s.db, s.time, { shock_injection_rate: 0.5 });
  const rep = await createRepertoire(s.db, s.ids, s.time, { name: 'it', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
  await importRepertoirePgn(s.db, s.ids, s.time, rep, ITALIAN);
  const nodes = await getRepertoireNodes(s.db, rep);
  const re1 = nodes.find((n) => n.san === 'Re1')!;
  const castleBlack = nodes.find((n) => n.id === re1.parent_id)!;
  return { ...s, rep, re1, shockFen: castleBlack.fen_before };
}

describe('shock injection (moves 6-14)', () => {
  it('requires a finite, balanced local evaluation of the exact sideline even when it is popular', async () => {
    const { db, rep, shockFen } = await shockSetup();
    const explorer = new FakeExplorer(EXPLORER_MOVES);
    const pos = positionFromFen(shockFen);
    expect(playUci(pos, 'a7a6')).not.toBeNull();
    const exactFen = fenOf(pos);
    expect(await findShockSideline(db, rep, shockFen, { explorer })).toBeNull();
    expect(await findShockSideline(db, rep, shockFen, { explorer, analysis: { async analyse() { throw new Error('Engine unavailable'); } } })).toBeNull();
    expect(await findShockSideline(db, rep, shockFen, { explorer, analysis: fakeAnalysis(() => NaN) })).toBeNull();
    for (const cp of [-80, 80]) {
      expect(await findShockSideline(db, rep, shockFen, { explorer, analysis: fakeAnalysis((fen) => fen === exactFen ? cp : 200) }))
        .toMatchObject({ injectedUci: 'a7a6', fenAfterShock: exactFen, evalCp: cp });
    }
    expect(await findShockSideline(db, rep, shockFen, { explorer, analysis: fakeAnalysis(() => 81) })).toBeNull();
  });

  it('keeps unverified replies pending across restarts and rechecks only when guarded analysis becomes available',async()=>{
    const {db,time,ids,re1}=await shockSetup();
    const shock=(await buildSessionItems(db,time,{explorer:new FakeExplorer(EXPLORER_MOVES),analysis:fakeAnalysis(()=>0),rng:()=>0})).find((x):x is SrsShockItem=>x.kind==='SHOCK'&&x.anchorNodeId===re1.id)!;
    const reply=await submitShockReply(db,ids,time,shock,'f1e1',null);expect(reply.winProbDrop).toBeNull();
    const blocked:AnalysisProvider={analyse:async()=>{throw new Error('Finish the live game first.');}};
    expect(await recheckPendingShocks(db,ids,time,blocked)).toMatchObject({checked:0,pending:1,unavailable:true});
    expect(await db.get('SELECT win_prob_drop FROM shock_drills WHERE id=?',[reply.shockDrillId])).toMatchObject({win_prob_drop:null});
    expect(await recheckPendingShocks(db,ids,time,fakeAnalysis(()=>0))).toMatchObject({checked:1,pending:0,unavailable:false});
    expect(await db.get('SELECT win_prob_drop FROM shock_drills WHERE id=?',[reply.shockDrillId])).toMatchObject({win_prob_drop:0});
    expect(await recheckPendingShocks(db,ids,time,fakeAnalysis(()=>999))).toMatchObject({checked:0,pending:0});
  });
  it('LIVE_EXPLORER: injects a frequent non-repertoire sideline (>=3%) and logs the drill with ΔW', async () => {
    const { db, time, ids, re1, shockFen, rep } = await shockSetup();
    const explorer = new FakeExplorer(EXPLORER_MOVES);
    const items = await buildSessionItems(db, time, { explorer, analysis: fakeAnalysis(() => 30), rng: () => 0 });
    const shock = items.find((i): i is SrsShockItem => i.kind === 'SHOCK' && i.anchorNodeId === re1.id)!;
    expect(shock).toBeDefined();
    expect(shock.source).toBe('LIVE_EXPLORER');
    expect(shock.injectedUci).toBe('a7a6');
    expect(shock.fenBeforeShock).toBe(shockFen);
    expect(shock.popularityPct).toBe(20);
    // only cards whose preceding opponent move is in moves 6..14 get shocks
    for (const it of items.filter((i): i is SrsShockItem => i.kind === 'SHOCK')) {
      const anchor = (await getNode(db, it.anchorNodeId))!;
      expect(anchor.ply).toBeGreaterThanOrEqual(12);
    }
    // shock precedes its card
    const si = items.indexOf(shock);
    expect(items[si + 1]).toMatchObject({ kind: 'CARD', nodeId: re1.id });
    expect(explorer.calls[0]).toBe(shockFen);

    const analysis = fakeAnalysis((fen) => (fen === shock.fenAfterShock ? 30 : 100));
    const out = await submitShockReply(db, ids, time, shock, 'f1e1', analysis);
    expect(out.winProbDrop).toBeCloseTo(winProb(30) - winProb(-100), 1);
    const row = await db.get<{ source: string; injected_uci: string; player_reply_uci: string }>('SELECT * FROM shock_drills WHERE id = ?', [out.shockDrillId]);
    expect(row).toMatchObject({ source: 'LIVE_EXPLORER', injected_uci: 'a7a6', player_reply_uci: 'f1e1' });
    // 1-click addition to the repertoire
    const added = await addShockToRepertoire(db, ids, time, out.shockDrillId);
    const opp = (await getNode(db, added.opponentNodeId))!;
    expect(opp.san).toBe('a6');
    expect(opp.is_player_move).toBe(0);
    expect((await getNode(db, added.playerNodeId))!.is_player_move).toBe(1);
    expect((await db.get<{ version: number }>('SELECT version FROM repertoires WHERE id = ?', [rep]))!.version).toBe(3);
  });

  it('eval filter: sidelines outside ±80 cp are rejected', async () => {
    const { db, time } = await shockSetup();
    const items = await buildSessionItems(db, time, { explorer: new FakeExplorer(EXPLORER_MOVES), analysis: fakeAnalysis(() => 250), rng: () => 0 });
    expect(items.some((i) => i.kind === 'SHOCK')).toBe(false);
  });

  it('CACHED_EXPLORER: explorer returns null -> uses explorer_cache row for the node', async () => {
    const { db, time, re1, shockFen } = await shockSetup();
    await db.run("INSERT INTO explorer_cache (cache_key, db, response_json, fetched_at, expires_at) VALUES (?, 'lichess', ?, ?, ?)",
      [`lichess|${shockFen}|1600,1800|rapid,classical`, JSON.stringify({ ...EXPLORER_MOVES, fromCache: undefined }), time.nowIso(), '2020-01-01T00:00:00Z']);
    const items = await buildSessionItems(db, time, { explorer: new FakeExplorer(null), analysis: fakeAnalysis(() => -80), rng: () => 0 });
    const shock = items.find((i): i is SrsShockItem => i.kind === 'SHOCK' && i.anchorNodeId === re1.id)!;
    expect(shock.source).toBe('CACHED_EXPLORER');
    expect(shock.injectedUci).toBe('a7a6');
  });

  it('skip: no explorer result and no cache -> session builds without shocks (never fails)', async () => {
    const { db, time } = await shockSetup();
    const throwing: ExplorerPort = { lookup: async () => { throw new Error('offline'); } };
    for (const explorer of [new FakeExplorer(null), throwing, null]) {
      const items = await buildSessionItems(db, time, { explorer, analysis: fakeAnalysis(() => 0), rng: () => 0 });
      expect(items.some((i) => i.kind === 'SHOCK')).toBe(false);
      expect(items.filter((i) => i.kind === 'CARD')).toHaveLength(8);
    }
  });

  it('explorer bands: nearest band and one above', () => {
    expect(explorerBands(1608)).toEqual([1600, 1800]);
    expect(explorerBands(2600)).toEqual([2500]);
  });
});

describe('opening debrief', () => {
  it('finds the first deviation on 5 synthetic games', async () => {
    const { db, time, ids } = await setup();
    const rep = await createRepertoire(db, ids, time, { name: 'it', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
    await importRepertoirePgn(db, ids, time, rep, ITALIAN);
    const tree: TreeNode[] = (await getRepertoireNodes(db, rep)).map((n) => ({ id: n.id, parentId: n.parent_id, uci: n.uci, san: n.san, isPlayerMove: !!n.is_player_move }));
    const games = {
      inBook: '1. e4 e5 2. Nf3 Nc6 3. Bc4 1-0',
      oppEarly: '1. e4 c5 2. Nf3 d6 *',
      playerDev: '1. e4 e5 2. Nc3 Nc6 *',
      endOfBook: `${ITALIAN.replace(' *', '')} h6 9. h3 *`,
      oppLate: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. c3 d6 *',
    };
    const d = (pgn: string) => firstDeviation(plies(pgn), tree, 'WHITE');
    expect(d(games.inBook)).toMatchObject({ by: 'NONE', ply: null, reason: 'GAME_ENDED_IN_BOOK' });
    expect(d(games.oppEarly)).toMatchObject({ by: 'OPPONENT', ply: 2, bookMove: 'e5' });
    expect(d(games.playerDev)).toMatchObject({ by: 'PLAYER', ply: 3, bookMove: 'Nf3' });
    expect(d(games.endOfBook)).toMatchObject({ by: 'NONE', ply: 16, reason: 'END_OF_BOOK' });
    expect(d(games.oppLate)).toMatchObject({ by: 'OPPONENT', ply: 8, bookMove: 'Nf6' });

    // DB path writes repertoire_exit_ply / _by
    await insertGame(db, { id: 'g1', completedAt: time.nowIso(),active:true });
    let i = 0;
    for (const p of plies(games.oppLate)) {
      await db.run('INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [`m${i++}`, 'g1', p.ply, p.color, p.fenBefore, p.fenAfter, p.uci, p.san]);
      await db.run("UPDATE games SET current_fen=? WHERE id='g1'",[p.fenAfter]);
    }
    await db.run("UPDATE games SET status='COMPLETED' WHERE id='g1'");
    const res = await debriefGame(db, 'g1');
    expect(res.repertoireId).toBe(rep);
    expect(res.briefing).not.toBeNull();
    expect(await db.get('SELECT repertoire_exit_ply AS p, repertoire_exit_by AS b FROM games WHERE id = ?', ['g1'])).toEqual({ p: 8, b: 'OPPONENT' });
    expect((await openingDebrief(db, plies('1. d4 d5 *'), 'WHITE')).reason).toBe('DEVIATION');
  });
});

describe('per-line retention', () => {
  it('computes first-try retention per root-to-leaf line from srs_review_log', async () => {
    const { db, time, ids } = await setup();
    const rep = await createRepertoire(db, ids, time, { name: 'r', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
    await importRepertoirePgn(db, ids, time, rep, '1. e4 e5 (1... c5 2. Nf3) 2. Nf3 *');
    const nodes = await getRepertoireNodes(db, rep);
    const e4 = nodes.find((n) => n.san === 'e4')!;
    const nf3s = nodes.filter((n) => n.san === 'Nf3');
    await reviewNode(db, ids, time, e4.id, 'e2e4');
    await reviewNode(db, ids, time, nf3s[0]!.id, 'g1f3');
    await reviewNode(db, ids, time, nf3s[1]!.id, 'b1c3');
    const lines = await lineRetention(db, rep);
    expect(lines).toHaveLength(2);
    const pcts = lines.map((l) => l.retentionPct!).sort((a, b) => a - b);
    expect(pcts).toEqual([50, 100]);
  });
});
