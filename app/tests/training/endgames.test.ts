// Endgame suite (FR-END-01..05).
import { seedContent } from '../../src/data/seedContent';
import * as eg from '../../src/domain/endgames';
import type { Db } from '../../src/shared/platform';
import type { TablebasePort, TablebaseResult } from '../../src/shared/ports';
import { freshDb } from '../shared/testDb';
import { FakeTime } from './helpers';
import { legalUcis,playUci,positionFromFen } from '../../src/domain/drawRules';

const KQK = '8/8/8/4k3/8/8/8/4K2Q w - - 0 1';

async function setup() {
  const db = await freshDb();
  await seedContent(db, { time: new FakeTime() });
  return db;
}

async function addGame(db: Db, g: { id: string; source: string; start: string; result?: string; status?: string; termination?: string | null; color?: 'WHITE' | 'BLACK'; eco?: string | null }) {
  await db.run(
    `INSERT INTO games (id, source, player_color, opponent_name, time_control_initial_sec, time_control_increment_sec, starting_fen, current_fen,
       white_clock_ms, black_clock_ms, status, result, termination_reason, eco_code, started_at, completed_at)
     VALUES (?, ?, ?, 'Engine', 600, 5, ?, ?, 0, 0, ?, ?, ?, ?, '2026-12-01T09:00:00.000Z', '2026-12-01T09:30:00.000Z')`,
    [g.id, g.source, g.color ?? 'WHITE', g.start, g.start, g.status ?? 'COMPLETED', g.result ?? '*', g.termination ?? null, g.eco ?? null]);
}
async function addMove(db: Db, gameId: string, ply: number, side: 'WHITE' | 'BLACK', before: string, after: string, uci: string, extra: { phase?: string; evalBefore?: number } = {}) {
  await db.run(
    `INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san, phase, eval_before_cp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [`${gameId}-${ply}`, gameId, ply, side, before, after, uci, uci, extra.phase ?? null, extra.evalBefore ?? null]);
  await db.run('UPDATE games SET current_fen=? WHERE id=?',[after,gameId]);
}

class FakeTb implements TablebasePort {
  calls: string[] = [];
  constructor(private readonly table: Record<string, TablebaseResult | null>) {}
  async probe(fen: string) { this.calls.push(fen); return this.table[fen.split(' ').slice(0, 4).join(' ')] ?? null; }
}

describe('curriculum (FR-END-01)', () => {
  it('labels positions TABLEBASE only with a real, agreeing tablebase result', async () => {
    const db = await setup();
    // Start from a database with no stored tablebase results, so every position must fall back to ENGINE.
    // (The shipped bundle now carries real Syzygy MATCH rows, which this test adds back one at a time below.)
    await db.run('DELETE FROM tablebase_verified');
    const c = await eg.curriculum(db);
    expect(c.length).toBe(41);
    expect(c.every((p) => p.verification === 'ENGINE' && p.verificationLabel === 'Engine/literature-verified')).toBe(true);
    expect(c[0]!.order).toBe(0.01); // the rules band (content/rules) sorts before the endgame band
    await db.run("INSERT INTO tablebase_verified (fen_normalized, wdl, dtz, best_moves, verified_at) VALUES (?, 2, 19, '[]', 'x')", ['8/8/8/4k3/8/8/8/4K2Q w - -']);
    const opp = c.find((p) => p.goal === 'DRAW')!;
    await db.run("INSERT INTO tablebase_verified (fen_normalized, wdl, dtz, best_moves, verified_at) VALUES (?, -2, -5, '[]', 'x')", [opp.fen.split(' ').slice(0, 4).join(' ')]);
    const c2 = await eg.curriculum(db);
    expect(c2.find((p) => p.fen === KQK)!.verification).toBe('TABLEBASE');
    expect(c2.find((p) => p.id === opp.id)!.verification).toBe('ENGINE'); // disagrees with the lesson → not claimed
    const off = await eg.tortureList(db, false);
    expect(off.filter((p) => p.available).map((p) => p.fen)).toEqual([KQK]);
    expect(off.find((p) => !p.available)!.reason).toMatch(/Needs internet/);
    expect((await eg.tortureList(db, true)).every((p) => p.available)).toBe(true);
  });
});

describe('Syzygy Torture feedback (FR-END-02, FR-END-05)', () => {
  it('exact WDL/DTZ after the player move, only in ENDGAME games', async () => {
    const db = await setup();
    const after = '8/8/2Q5/4k3/8/8/8/4K3 b - - 1 1';
    await addGame(db, { id: 'eg1', source: 'IN_APP_ENDGAME', start: KQK, status: 'ACTIVE' });
    await addMove(db, 'eg1', 1, 'WHITE', KQK, after, 'h1c6');
    const tb = new FakeTb({ '8/8/8/4k3/8/8/8/4K2Q w - -': { wdl: 2, dtz: 19, bestMoves: ['h1c6'], category: 'win' }, '8/8/2Q5/4k3/8/8/8/4K3 b - -': { wdl: -2, dtz: -18, bestMoves: [], category: 'loss' } });
    const f = await eg.tortureFeedback(db, tb, true, 'eg1');
    expect(f).toMatchObject({ available: true, source: 'LIVE', resultKept: true, dtzAfter: -18, fiftyMoveWarning: false });
    expect(f.message).toMatch(/still winning/);
    const blunder = new FakeTb({ '8/8/8/4k3/8/8/8/4K2Q w - -': { wdl: 2, dtz: 19, bestMoves: [], category: 'win' }, '8/8/2Q5/4k3/8/8/8/4K3 b - -': { wdl: 0, dtz: 0, bestMoves: [], category: 'draw' } });
    expect((await eg.tortureFeedback(db, blunder, false, 'eg1'))).toMatchObject({ resultKept: false, source: 'PRE_VERIFIED' });
    expect((await eg.tortureFeedback(db, new FakeTb({}), false, 'eg1')).message).toMatch(/needs internet/);
    await addGame(db, { id: 'sp1', source: 'IN_APP_SPARRING', start: KQK });
    await expect(eg.tortureFeedback(db, tb, true, 'sp1')).rejects.toThrow(/only given in endgame practice/);
  });
});

describe('decomposition (FR-END-03)', () => {
  const ENDING = '3r2k1/5ppp/8/8/8/2N5/5PPP/3R2K1 w - - 0 30';
  it('strips to kings+pawns and reintroduces pieces step by step', () => {
    expect(eg.stripTo(ENDING, [])).toBe('6k1/5ppp/8/8/8/8/5PPP/6K1 w - - 0 30');
    const steps = eg.decompositionSteps({ id: 's', gameId: 'g', ply: 59, fen: ENDING, playerColor: 'WHITE', goal: 'DRAW', eco: null, fromRepertoire: false });
    expect(steps.map((s) => s.label)).toEqual(['Kings and pawns only', 'Minor pieces back', 'The full position from your game']);
    expect(steps[0]!.stripped.sort()).toEqual(['knights', 'rooks']);
    expect(steps[2]!.fen).toBe(ENDING);
  });

  it('skips unverified stripped results instead of copying the full position win claim', async () => {
    const db = await setup();
    await addGame(db, { id: 'g1', source: 'LICHESS_IMPORT', start: 'x', result: '1/2-1/2', eco: 'B12' });
    await addMove(db, 'g1', 59, 'WHITE', ENDING, ENDING, 'g1f1', { phase: 'ENDGAME', evalBefore: 220 });
    const first = (await eg.decompositionNext(db))!;
    expect(first).toMatchObject({ sourceId: 'g1:59', index: 2, goal: 'WIN', fen: ENDING });
    await addGame(db, { id: 'p1', source: 'IN_APP_ENDGAME', start: first.fen, result: '1-0' });
    expect(await eg.decompositionNext(db)).toBeNull();
  });

  it('uses each stripped position own exact result, even when the full position was winning', async () => {
    const db = await setup(), fen = '3r2k1/7p/8/8/8/2N5/7P/3R2K1 w - - 0 30';
    await addGame(db, { id: 'own', source: 'LICHESS_IMPORT', start: 'x', result: '1-0' });
    await addMove(db, 'own', 59, 'WHITE', fen, fen, 'g1f1', { phase: 'ENDGAME', evalBefore: 220 });
    const stripped = eg.stripTo(fen, [])!;
    await db.run("INSERT INTO tablebase_verified (fen_normalized,wdl,dtz,best_moves,verified_at) VALUES (?,0,0,'[]','x')", [stripped.split(' ').slice(0,4).join(' ')]);
    expect(await eg.decompositionNext(db)).toMatchObject({ index: 0, goal: 'DRAW', fen: stripped });
  });
});

describe('practical sparring metrics (FR-END-04)', () => {
  it('conversion speed, fortress holds and 50-move awareness are stored per game and summarised', async () => {
    const db = await setup();
    await addGame(db, { id: 'w1', source: 'IN_APP_ENDGAME', start: KQK, result: '1-0', termination: 'RESIGNATION',status:'ACTIVE' });
    let fen=KQK;
    for (let i = 1; i <= 9; i++) {const uci=legalUcis(positionFromFen(fen))[0]!,after=playUci(fen,uci);await addMove(db,'w1',i,i%2?'WHITE':'BLACK',fen,after,uci);fen=after;}
    await db.run("UPDATE games SET status='COMPLETED' WHERE id='w1'");
    const m = (await eg.recordSparringMetrics(db, 'w1'))!;
    expect(m).toMatchObject({ goal: 'WIN', outcome: 'WIN', converted: true, conversionMoves: 5, fiftyMoveRisk: false });
    const drawLesson = (await eg.curriculum(db)).find((p) => p.goal === 'DRAW')!;
    await addGame(db, { id: 'd1', source: 'IN_APP_ENDGAME', start: drawLesson.fen, result: '1/2-1/2', termination: 'FIFTY_MOVE_CLAIM', color: drawLesson.playerColor });
    expect(await eg.recordSparringMetrics(db, 'd1')).toMatchObject({ goal: 'DRAW', fortressHeld: true, fiftyMoveClaimed: true });
    await addGame(db, { id: 'w2', source: 'IN_APP_ENDGAME', start: KQK, result: '1/2-1/2', termination: 'SEVENTY_FIVE_MOVE' });
    expect(await eg.recordSparringMetrics(db, 'w2')).toMatchObject({ converted: false, fiftyMoveRisk: true });
    expect(await eg.recordSparringMetrics(db, 'missing')).toBeNull();
    expect(await eg.sparringSummary(db)).toEqual({ games: 3, conversionRate: 0.5, avgConversionMoves: 5, fortressRate: 1, fiftyMoveIncidents: 1, fiftyMoveClaims: 1 });
  });
});
