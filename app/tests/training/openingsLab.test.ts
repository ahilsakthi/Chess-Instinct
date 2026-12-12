// Line-Test presets (FR-OPEN-06) and the Human-Killer Novelty Lab (FR-OPEN-08).
import * as lab from '../../src/domain/openingsLab';
import { createRepertoire, importRepertoirePgn } from '../../src/domain/srsScheduler';
import type { AnalysisProvider, ExplorerPort, ExplorerResult } from '../../src/shared/ports';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';
import { applyUci } from '../../src/domain/featureExtractor';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

async function withRepertoire() {
  const db = await freshDb();
  const time = new FakeTime();
  const ids = seqIds('lt');
  const rep = await createRepertoire(db, ids, time, { name: 'Italian', color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: 'CLASSICAL_PRIMARY' });
  await importRepertoirePgn(db, ids, time, rep, '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 (3... Nf6 4. d3) 4. c3 *');
  return { db, time, ids, rep };
}

describe('Line-Test (FR-OPEN-06)', () => {
  it('lists every root-to-leaf line with its start position and colour', async () => {
    const { db } = await withRepertoire();
    const opts = await lab.lineTestOptions(db);
    expect(opts).toHaveLength(2);
    expect(opts.every((o) => o.startingFen === START && o.playerColor === 'WHITE')).toBe(true);
    expect(opts.map((o) => o.name).sort()).toEqual(['Italian: 1.e4 e5 2.Nf3 Nc6 3.Bc4 Bc5 4.c3', 'Italian: 1.e4 e5 2.Nf3 Nc6 3.Bc4 Nf6 4.d3']);
  });

  it('the engine plays book moves while the game follows the line; the first deviation is reported', async () => {
    const { db } = await withRepertoire();
    const line = (await lab.lineTestOptions(db)).find((o) => o.name.endsWith('4.c3'))!;
    const fens = [START, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'];
    expect(await lab.lineTestBookMove(db, line.lineId, fens, 'BLACK')).toBe('e7e5');
    expect(await lab.lineTestBookMove(db, line.lineId, [START, 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1'], 'BLACK')).toBeNull(); // left the line
    // Store a game where White deviates with 3.Bb5 instead of 3.Bc4.
    await db.run(`INSERT INTO games (id, source, player_color, opponent_name, time_control_initial_sec, time_control_increment_sec, current_fen, white_clock_ms, black_clock_ms, status, result)
      VALUES ('lt1', 'IN_APP_LINE_TEST', 'WHITE', 'Club+', 180, 2, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 0, 0, 'ACTIVE', '1-0')`);
    const played = [['e2e4', 'e4'], ['e7e5', 'e5'], ['g1f3', 'Nf3'], ['b8c6', 'Nc6'], ['f1b5', 'Bb5']];
    let fen=START;
    for (const [i, [uci, san]] of played.entries()) {
      const after=applyUci(fen,uci!);
      await db.run('INSERT INTO game_moves (id, game_id, ply, side, fen_before, fen_after, uci, san) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [`m${i}`, 'lt1', i + 1, i % 2 ? 'BLACK' : 'WHITE', fen,after,uci,san]);
      await db.run("UPDATE games SET current_fen=? WHERE id='lt1'",[after]);fen=after;
    }
    await db.run("UPDATE games SET status='COMPLETED' WHERE id='lt1'");
    await lab.recordLineTest(db, 'a1', 'lt1', line.lineId, '2026-12-01T10:00:00Z');
    expect(await lab.lineTestFor(db, 'lt1')).toBe(line.lineId);
    expect(await lab.lineTestReport(db, 'lt1', line.lineId)).toMatchObject({ exitPly: 5, deviatedBy: 'PLAYER', playedSan: 'Bb5', bookSan: 'Bc4', completedLine: false });
  });
});

describe('Novelty Lab (FR-OPEN-08)', () => {
  it('resolves ECO codes, move lists and FENs; rating band player..player+400', () => {
    expect(lab.resolveEcoRoot('C50').sanLine).toEqual(['e4', 'e5', 'Nf3', 'Nc6', 'Bc4']);
    expect(lab.resolveEcoRoot('b12').sanLine).toEqual(['e4', 'c6']);
    expect(lab.resolveEcoRoot('1.d4 Nf6 2.c4 e6').sanLine).toEqual(['d4', 'Nf6', 'c4', 'e6']);
    expect(() => lab.resolveEcoRoot('A00')).toThrow(/enter the moves/);
    expect(() => lab.resolveEcoRoot('1.e5')).toThrow(/not a legal move/);
    expect(lab.ratingBand(1608)).toEqual([1600, 1800, 2000]);
    expect(lab.ratingBand(2300)).toEqual([2200, 2500]);
  });

  it('keeps only sound (≥ −0.20) lines scoring > 60% in the band, depth-limited, using the Explorer and the engine', async () => {
    const root = lab.resolveEcoRoot('C50'); // Black to move after 3.Bc4
    const key = (fen: string) => fen.split(' ').slice(0, 4).join(' ');
    const lookups: Array<{ fen: string; ratings?: number[] }> = [];
    const explorer: ExplorerPort = {
      async lookup(_db, fen, o) {
        lookups.push({ fen, ratings: o?.ratings });
        if (key(fen) !== key(root.fen)) return { moves: [], white: 0, draws: 0, black: 0, fromCache: false };
        const r: ExplorerResult = {
          white: 0, draws: 0, black: 0, fromCache: false, moves: [
            { uci: 'g8f6', san: 'Nf6', white: 300, draws: 100, black: 600 }, // Black scores 65% → candidate
            { uci: 'f8c5', san: 'Bc5', white: 500, draws: 100, black: 400 }, // 45% → no
            { uci: 'd7d6', san: 'd6', white: 200, draws: 50, black: 750 }, // 77.5% but unsound
            { uci: 'h7h6', san: 'h6', white: 2, draws: 0, black: 8 }, // too few games
          ],
        };
        return r;
      },
    };
    const analysis: AnalysisProvider = {
      async analyse(fen) {
        // cp from the side to move (White, after Black's reply)
        const cp = fen.startsWith('r1bqkb1r/pppp1ppp/2n2n2') ? 15 : fen.startsWith('r1bqkbnr/ppp2ppp/2np4') ? 90 : 0;
        return { fen, depth: 12, engine: 'STOCKFISH_WASM', lines: [{ moves: ['a2a3'], cp, mate: null, depth: 12, multipv: 1 }] };
      },
    };
    const rep = await lab.noveltyScan('C50', { explorer, analysis, playerRating: 1608, playerColor: 'BLACK' });
    expect(rep.ratings).toEqual([1600, 1800, 2000]);
    expect(lookups[0]!.ratings).toEqual([1600, 1800, 2000]);
    expect(rep.lines).toEqual([{ sanLine: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6'], uciLine: ['g8f6'], evalCp: -15, scorePct: 65, games: 1000, playerColor: 'BLACK' }]);
    expect(rep.complete).toBe(true);
    // Explorer unavailable (offline / signed out): the scan stops cleanly.
    const off = await lab.noveltyScan('C50', { explorer: { lookup: async () => null }, analysis, playerRating: 1608 });
    expect(off).toMatchObject({ lines: [], complete: false, lookups: 1 });
  });

  // ---- M-7: pagination, best-first depth, both sides of the ±0.20 band, cancel -----------------------------------
  const key = (fen: string) => fen.split(' ').slice(0, 4).join(' ');
  /** A synthetic explorer: every position offers two replies; the first is the busiest. Black to move scores 70% on reply 1. */
  function deepExplorer(log: string[] = []): ExplorerPort {
    return {
      async lookup(_d, fen) {
        log.push(key(fen));
        const pos = (await import('../../src/domain/featureExtractor')).positionFromFen(fen);
        const { makeUci } = await import('chessops/util');
        const legal: string[] = [];
        for (const [from, dests] of pos.allDests()) for (const to of dests) legal.push(makeUci({ from, to }));
        legal.sort();
        const mk = (uci: string, games: number, blackWins: number) => ({ uci, san: uci, white: games - blackWins, draws: 0, black: blackWins });
        const [a, b] = legal;
        return { moves: [mk(a!, 100, 70), mk(b!, 50, 20)], white: 0, draws: 0, black: 0, fromCache: false };
      },
    };
  }
  const flat: AnalysisProvider = { async analyse(fen) { return { fen, depth: 10, engine: 'STOCKFISH_WASM', lines: [{ moves: ['a2a3'], cp: 0, mate: null, depth: 10, multipv: 1 }] }; } };

  it('paginates: runPage returns after its lookup budget and the scan resumes where it stopped', async () => {
    const log: string[] = [];
    const scan = new lab.NoveltyScan('C50', { explorer: deepExplorer(log), analysis: flat, playerRating: 1608, playerColor: 'BLACK', pageLookups: 5, maxLookups: 12 });
    const p1 = await scan.runPage();
    expect(p1).toMatchObject({ lookups: 5, done: false });
    const p2 = await scan.runPage();
    expect(p2.lookups).toBe(10);
    const p3 = await scan.runPage();
    expect(p3).toMatchObject({ lookups: 12, done: true });
    expect(new Set(log).size).toBe(log.length); // no position looked up twice
    const rep = scan.report();
    expect(rep.complete).toBe(false); // the budget ended it with work left
    expect(rep.lookups).toBe(12);
  });

  it('best-first reaches ply 14 within a modest budget (the old 40-lookup breadth-first sweep stalled near ply 5)', async () => {
    const rep = await lab.noveltyScan('C50', { explorer: deepExplorer(), analysis: flat, playerRating: 1608, playerColor: 'BLACK', maxLookups: 40 });
    const deepest = Math.max(...rep.lines.map((l) => l.sanLine.length));
    expect(deepest).toBeGreaterThanOrEqual(13);
    expect(deepest).toBeLessThanOrEqual(14);
  });

  it('keeps the soundness floor and includes sound positive advantages', async () => {
    const root = lab.resolveEcoRoot('C50');
    const explorer: ExplorerPort = { lookup: async (_d, fen) => (key(fen) === key(root.fen)
      ? { moves: [{ uci: 'g8f6', san: 'Nf6', white: 300, draws: 100, black: 600 }], white: 0, draws: 0, black: 0, fromCache: false }
      : { moves: [], white: 0, draws: 0, black: 0, fromCache: false }) };
    const withCp = (whiteCp: number): AnalysisProvider => ({ async analyse(fen) { return { fen, depth: 10, engine: 'STOCKFISH_WASM', lines: [{ moves: ['a2a3'], cp: whiteCp, mate: null, depth: 10, multipv: 1 }] }; } });
    const run = (whiteCp: number, extra = {}) => lab.noveltyScan('C50', { explorer, analysis: withCp(whiteCp), playerRating: 1608, playerColor: 'BLACK', ...extra });
    expect((await run(0)).lines).toHaveLength(1);       //   0.00 for Black: inside
    expect((await run(20)).lines).toHaveLength(1);      //  -0.20 for Black: on the lower edge
    expect((await run(21)).lines).toHaveLength(0);      //  -0.21: unsound
    expect((await run(-20)).lines).toHaveLength(1);     //  +0.20 for Black: on the upper edge
    expect((await run(-21)).lines).toHaveLength(1);     //  +0.21: outside the band (the old one-sided check accepted it)
    expect((await run(-150, { maxCp: 1000 })).lines).toHaveLength(1); // the upper edge is configurable
  });

  it('guard() aborts mid-scan, keeps the state consistent and a resumed scan retries the interrupted node', async () => {
    let calls = 0;
    const scan = new lab.NoveltyScan('C50', { explorer: deepExplorer(), analysis: flat, playerRating: 1608, playerColor: 'BLACK', guard: () => { if (++calls > 3) throw new Error('cancelled'); } });
    await expect(scan.runPage(40)).rejects.toThrow('cancelled');
    expect(scan.lookupCount).toBe(3);
    expect(scan.report().lookups).toBe(3);
    expect(scan.done).toBe(false);
  });

  it('an explorer error does not lose the node (resumable)', async () => {
    let fail = true;
    const inner = deepExplorer();
    const explorer: ExplorerPort = { lookup: async (d, f, o) => { if (fail) { fail = false; throw new Error('boom'); } return inner.lookup(d, f, o); } };
    const scan = new lab.NoveltyScan('C50', { explorer, analysis: flat, playerRating: 1608, playerColor: 'BLACK', maxLookups: 3 });
    await expect(scan.runPage()).rejects.toThrow('boom');
    expect(scan.lookupCount).toBe(0);
    expect((await scan.runPage()).lookups).toBe(3);
  });
});
