// TRAINING workstream — Opponent Scouting & Kill-Dossier (FR-OPEN-09). Offline from PGN text (pasted/imported, or
// fetched by the LICHESS workstream and passed in). No network here.
//
// PROPOSED: tree depth 16 plies; a "line" needs >= 2 games; weakest lines = lowest opponent score % (ties: more games,
// then deeper), up to 5, no line that is a prefix/extension of an already chosen one. Kill-Prep is exactly 30 minutes:
// up to 4 weakest lines x 6 min, the opponent's most frequent line per colour x 3 min, a 2-min clock plan when the
// opponent is often in time trouble; any slack is added to the first drill, overflow trimmed from the end.
import type { Db, IdSource, TimeSource } from '../shared/platform';
import type { Color } from '../shared/types';
import type { Game, PgnNodeData } from 'chessops/pgn';
import { fenOf, mainlinePlies, parsePgnGames, playUci, positionFromFen, START_FEN, type PgnPly } from './srsScheduler';

export const DOSSIER_TREE_PLIES = 16;
export const MIN_LINE_GAMES = 2;
export const MIN_LINE_PLIES = 2;
export const MAX_WEAK_LINES = 5;
export const KILL_PREP_MINUTES = 30;

export interface OpeningTreeNode { san: string; uci: string; ply: number; fenBefore: string; fenAfter: string; games: number; opponentPoints: number; ecos: Record<string, number>; children: OpeningTreeNode[] }
export interface WeakLine { opponentColor: Color; sanLine: string[]; uciLine: string[]; startFen: string; fen: string; games: number; opponentScorePct: number; eco: string | null }
export interface ClockProfile {
  gamesWithClocks: number;
  avgSecondsPerMove?: { opening: number | null; middlegame: number | null; endgame: number | null };
  timeTroubleRate?: number;
  avgClockPctAtMove20?: number | null;
}
export interface KillPrepDrill { kind: 'WEAK_LINE' | 'EXPECTED_LINE' | 'CLOCK_PLAN'; playerColor: Color | null; fen: string | null; startFen?: string; sanLine: string[]; uciLine: string[]; minutes: number; note: string }
export interface Dossier {
  id: string; opponentName: string; lichessUsername: string | null; gamesAnalyzed: number;
  trees: { asWhite: OpeningTreeNode[]; asBlack: OpeningTreeNode[] };
  weakestLines: WeakLine[]; clockProfile: ClockProfile; killPrep: KillPrepDrill[];
}

const other = (c: Color): Color => (c === 'WHITE' ? 'BLACK' : 'WHITE');
const norm = (s: string | undefined) => (s ?? '').trim().toLowerCase();

export interface OpponentGame { opponentColor: Color; opponentPoints: number | null; eco: string | null; plies: PgnPly[]; initialSec: number | null; incrementSec: number }

/** Games in which the opponent (by name or Lichess username, case-insensitive) played. */
export function extractOpponentGames(games: Game<PgnNodeData>[], names: string[]): OpponentGame[] {
  const want = new Set(names.map(norm).filter(Boolean));
  const out: OpponentGame[] = [];
  for (const g of games) {
    const w = norm(g.headers.get('White')), b = norm(g.headers.get('Black'));
    const color: Color | null = want.has(w) ? 'WHITE' : want.has(b) ? 'BLACK' : null;
    if (!color) continue;
    const res = g.headers.get('Result');
    const pts = res === '1/2-1/2' ? 0.5 : res === '1-0' ? (color === 'WHITE' ? 1 : 0) : res === '0-1' ? (color === 'BLACK' ? 1 : 0) : null;
    const tc = /^(\d+)\+(\d+)$/.exec(g.headers.get('TimeControl') ?? '');
    out.push({ opponentColor: color, opponentPoints: pts, eco: g.headers.get('ECO') ?? null, plies: mainlinePlies(g), initialSec: tc ? Number(tc[1]) : null, incrementSec: tc ? Number(tc[2]) : 0 });
  }
  return out;
}

export function buildOpeningTree(games: OpponentGame[], color: Color, depth = DOSSIER_TREE_PLIES): OpeningTreeNode[] {
  const roots: OpeningTreeNode[] = [];
  for (const g of games.filter((x) => x.opponentColor === color)) {
    let level = roots;
    for (const p of g.plies.slice(0, depth)) {
      let n = level.find((c) => c.uci === p.uci && c.fenBefore === p.fenBefore);
      if (!n) { n = { san: p.san, uci: p.uci, ply: p.ply, fenBefore: p.fenBefore, fenAfter: p.fenAfter, games: 0, opponentPoints: 0, ecos: {}, children: [] }; level.push(n); }
      n.games++;
      n.opponentPoints += g.opponentPoints ?? 0.5;
      if (g.eco) n.ecos[g.eco] = (n.ecos[g.eco] ?? 0) + 1;
      level = n.children;
    }
  }
  const sort = (ns: OpeningTreeNode[]) => { ns.sort((a, b) => b.games - a.games); ns.forEach((n) => sort(n.children)); };
  sort(roots);
  return roots;
}

function topEco(ecos: Record<string, number>): string | null {
  const e = Object.entries(ecos).sort((a, b) => b[1] - a[1])[0];
  return e ? e[0] : null;
}

export function weakestLines(trees: { color: Color; roots: OpeningTreeNode[] }[], max = MAX_WEAK_LINES): WeakLine[] {
  const cands: WeakLine[] = [];
  for (const { color, roots } of trees) {
    const walk = (ns: OpeningTreeNode[], path: OpeningTreeNode[]) => {
      for (const n of ns) {
        const p = [...path, n];
        if (p.length >= MIN_LINE_PLIES && n.games >= MIN_LINE_GAMES) {
          cands.push({ opponentColor: color, sanLine: p.map((x) => x.san), uciLine: p.map((x) => x.uci), startFen: p[0]!.fenBefore, fen: n.fenAfter, games: n.games,
            opponentScorePct: Math.round((1000 * n.opponentPoints) / n.games) / 10, eco: topEco(n.ecos) });
        }
        walk(n.children, p);
      }
    };
    walk(roots, []);
  }
  cands.sort((a, b) => a.opponentScorePct - b.opponentScorePct || b.games - a.games || b.uciLine.length - a.uciLine.length);
  const isPrefix = (a: string[], b: string[]) => a.length <= b.length && a.every((m, i) => m === b[i]);
  const chosen: WeakLine[] = [];
  for (const c of cands) {
    if (chosen.length >= max) break;
    if (chosen.some((x) => x.opponentColor === c.opponentColor && x.startFen === c.startFen && (isPrefix(x.uciLine, c.uciLine) || isPrefix(c.uciLine, x.uciLine)))) continue;
    chosen.push(c);
  }
  return chosen;
}

/** Opponent clock habits from [%clk] comments (seconds remaining after each move). */
export function clockProfile(games: OpponentGame[]): ClockProfile {
  const withClk = games.filter((g) => g.plies.some((p) => p.color === g.opponentColor && p.clockSec !== undefined));
  if (!withClk.length) return { gamesWithClocks: 0 };
  const spent: Record<'opening' | 'middlegame' | 'endgame', number[]> = { opening: [], middlegame: [], endgame: [] };
  let trouble = 0;
  const at20: number[] = [];
  for (const g of withClk) {
    const own = g.plies.filter((p) => p.color === g.opponentColor && p.clockSec !== undefined);
    const initial = g.initialSec ?? own[0]!.clockSec!;
    let prev = initial;
    let minClock = Infinity;
    own.forEach((p, i) => {
      const moveNo = i + 1;
      const s = Math.max(0, prev - p.clockSec! + g.incrementSec);
      (moveNo <= 10 ? spent.opening : moveNo <= 25 ? spent.middlegame : spent.endgame).push(s);
      prev = p.clockSec!;
      minClock = Math.min(minClock, p.clockSec!);
      if (moveNo === 20 && initial > 0) at20.push((100 * p.clockSec!) / initial);
    });
    if (minClock < Math.max(60, 0.1 * initial)) trouble++;
  }
  const avg = (a: number[]) => (a.length ? Math.round((10 * a.reduce((x, y) => x + y, 0)) / a.length) / 10 : null);
  return {
    gamesWithClocks: withClk.length,
    avgSecondsPerMove: { opening: avg(spent.opening), middlegame: avg(spent.middlegame), endgame: avg(spent.endgame) },
    timeTroubleRate: Math.round((100 * trouble) / withClk.length) / 100,
    avgClockPctAtMove20: avg(at20),
  };
}

function mostFrequentLine(roots: OpeningTreeNode[], plies = 6): OpeningTreeNode[] {
  const path: OpeningTreeNode[] = [];
  let level = roots;
  while (level.length && path.length < plies) { const n = level[0]!; path.push(n); level = n.children; }
  return path;
}

export function killPrepDrills(weak: WeakLine[], trees: { color: Color; roots: OpeningTreeNode[] }[], clocks: ClockProfile): KillPrepDrill[] {
  const drills: KillPrepDrill[] = weak.slice(0, 4).map((w) => ({
    kind: 'WEAK_LINE', playerColor: other(w.opponentColor), fen: w.fen, startFen: w.startFen, sanLine: w.sanLine, uciLine: w.uciLine, minutes: 6,
    note: `Opponent scores ${w.opponentScorePct}% in ${w.games} games after ${w.sanLine.join(' ')}${w.eco ? ` (${w.eco})` : ''}. Steer here and drill the critical position.`,
  }));
  for (const { color, roots } of trees) {
    const line = mostFrequentLine(roots);
    if (!line.length) continue;
    const last = line[line.length - 1]!;
    drills.push({ kind: 'EXPECTED_LINE', playerColor: other(color), fen: last.fenAfter, startFen: line[0]!.fenBefore, sanLine: line.map((n) => n.san), uciLine: line.map((n) => n.uci), minutes: 3,
      note: `Most frequent line with ${color === 'WHITE' ? 'White' : 'Black'} (${last.games} games): ${line.map((n) => n.san).join(' ')}. Review your prepared answer.` });
  }
  if ((clocks.timeTroubleRate ?? 0) >= 0.3) {
    drills.push({ kind: 'CLOCK_PLAN', playerColor: null, fen: null, sanLine: [], uciLine: [], minutes: 2,
      note: `Opponent reached time trouble in ${Math.round((clocks.timeTroubleRate ?? 0) * 100)}% of clocked games: keep the position complex and bank your own clock.` });
  }
  if (!drills.length) return drills;
  let total = drills.reduce((a, d) => a + d.minutes, 0);
  while (total > KILL_PREP_MINUTES) { const d = drills.pop()!; total -= d.minutes; if (total < KILL_PREP_MINUTES) { d.minutes = KILL_PREP_MINUTES - total; drills.push(d); total = KILL_PREP_MINUTES; } }
  if (total < KILL_PREP_MINUTES) drills[0]!.minutes += KILL_PREP_MINUTES - total;
  return drills;
}

/** Returns only replayable paths. Older dossiers lack a start FEN, so use the standard start only if replay verifies it. */
export function playableKillPrep(drills: KillPrepDrill[]): Omit<KillPrepDrill, 'startFen'>[] {
  return drills.flatMap((drill) => {
    if (!drill || typeof drill.note !== 'string' || !Number.isFinite(drill.minutes) || drill.minutes <= 0) return [];
    const { startFen, ...view } = drill;
    if (view.kind === 'CLOCK_PLAN') return [view];
    if (view.kind !== 'WEAK_LINE' && view.kind !== 'EXPECTED_LINE') return [];
    if (typeof view.fen !== 'string' || (view.playerColor !== 'WHITE' && view.playerColor !== 'BLACK') ||
      !Array.isArray(view.uciLine) || !Array.isArray(view.sanLine) || !view.uciLine.length || view.sanLine.length !== view.uciLine.length) return [];
    try {
      const start = startFen ?? START_FEN;
      const position = positionFromFen(start);
      const sanLine = [];
      for (const uci of view.uciLine) {
        const move = playUci(position, uci);
        if (!move) return [];
        sanLine.push(move.san);
      }
      const matches = fenOf(position) === view.fen && sanLine.every((san, index) => san === view.sanLine[index]);
      return matches ? [{ ...view, fen: start }] : [];
    } catch {
      return [];
    }
  });
}

export async function storedKillPrep(db: Db, dossierId: string): Promise<Omit<KillPrepDrill, 'startFen'>[]> {
  const row = await db.get<{ recommended_kill_prep: string }>('SELECT recommended_kill_prep FROM opponent_dossiers WHERE id = ?', [dossierId]);
  if (!row) throw new Error('This opponent dossier was not found.');
  const drills: unknown = JSON.parse(row.recommended_kill_prep);
  const playable = Array.isArray(drills) ? playableKillPrep(drills) : [];
  if (!playable.length) throw new Error('This dossier has no replayable drills. Build it again from the opponent’s games.');
  return playable;
}

export interface BuildDossierInput { opponentName: string; lichessUsername?: string | null; fideId?: string | null; pgnText?: string; games?: Game<PgnNodeData>[] }

/** Builds and stores (upserts by name + username) an opponent dossier. Throws NO_GAMES when nothing matches. */
export async function buildDossier(db: Db, ids: IdSource, time: TimeSource, input: BuildDossierInput): Promise<Dossier> {
  const parsed = [...(input.games ?? []), ...(input.pgnText ? parsePgnGames(input.pgnText) : [])];
  const games = extractOpponentGames(parsed, [input.opponentName, input.lichessUsername ?? '']);
  if (!games.length) throw new Error('NO_GAMES: no games found for this opponent in the supplied PGN');
  const trees = (['WHITE', 'BLACK'] as const).map((color) => ({ color, roots: buildOpeningTree(games, color) }));
  const weak = weakestLines(trees);
  const clocks = clockProfile(games);
  const kill = killPrepDrills(weak, trees.filter((t) => t.roots.length), clocks);
  const now = time.nowIso();
  const existing = await db.get<{ id: string }>("SELECT id FROM opponent_dossiers WHERE opponent_name = ? AND COALESCE(lichess_username, '') = COALESCE(?, '')", [input.opponentName, input.lichessUsername ?? null]);
  const id = existing?.id ?? ids.newId();
  const args = [games.length, JSON.stringify(weak), JSON.stringify(clocks), JSON.stringify(kill), now];
  if (existing) {
    await db.run('UPDATE opponent_dossiers SET games_analyzed_count = ?, weakest_lines = ?, clock_profile = ?, recommended_kill_prep = ?, updated_at = ? WHERE id = ?', [...args, id]);
  } else {
    await db.run(
      `INSERT INTO opponent_dossiers (id, opponent_name, lichess_username, fide_id, games_analyzed_count, weakest_lines, clock_profile, recommended_kill_prep, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, input.opponentName, input.lichessUsername ?? null, input.fideId ?? null, ...args.slice(0, 4), now, now]);
  }
  return {
    id, opponentName: input.opponentName, lichessUsername: input.lichessUsername ?? null, gamesAnalyzed: games.length,
    trees: { asWhite: trees[0]!.roots, asBlack: trees[1]!.roots }, weakestLines: weak, clockProfile: clocks, killPrep: kill,
  };
}
