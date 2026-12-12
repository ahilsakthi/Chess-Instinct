// Win probability, mistake tiers, near-equal rule, Position Complexity Index (PCI) and
// clock-vs-complexity flags. Spec: BRD §3.1, §3.2, FR-COACH-01/06, FR-TOUR-01.
// Pure functions (chessops only). The async helper `analysePci` takes any AnalysisProvider.
import {
  attacks, between, bishopAttacks, kingAttacks, knightAttacks, pawnAttacks, rookAttacks,
} from 'chessops/attacks';
import type { Position } from 'chessops/chess';
import { SquareSet } from 'chessops/squareSet';
import type { Color as CColor, Role, Square } from 'chessops/types';
import { opposite, squareFile, squareFromCoords, squareRank } from 'chessops/util';
import type { ClassifyMove, WinProb } from '../shared/ports';
import type { AnalysisResult, MistakeTier, PvLine, SearchLimits, TimeFlag } from '../shared/types';
import type { AnalysisProvider } from '../shared/ports';
import { positionFromFen } from './drawRules';

// ================================================================== §3.1 win probability

export const CP_CLAMP = 1000;
const WIN_K = 0.00368208;

/** Clamps a centipawn value to [-1000, 1000]. */
export function clampCp(cp: number): number {
  return Math.max(-CP_CLAMP, Math.min(CP_CLAMP, cp));
}

/** Forced mate in n mapped to ±1000 (n > 0: side to move mates; n <= 0: side to move is mated). */
export function mateToCp(mate: number): number {
  return mate > 0 ? CP_CLAMP : -CP_CLAMP;
}

/** Centipawns of a PV line from the side to move, clamped, mate → ±1000. */
export function lineCp(line: Pick<PvLine, 'cp' | 'mate'>): number {
  if (line.mate !== null && line.mate !== undefined) return mateToCp(line.mate);
  return clampCp(line.cp ?? 0);
}

/** W(c) = 50 + 50·(2/(1+e^(−0.00368208·c)) − 1), c clamped to ±1000. Returns 0..100. */
export const winProb: WinProb = (cp: number): number => {
  const c = clampCp(cp);
  return 50 + 50 * (2 / (1 + Math.exp(-WIN_K * c)) - 1);
};

/** ΔW = max(0, W(c_best) − W(c_played)). Both evals from the mover's perspective. */
export function deltaW(cpBestBefore: number, cpPlayedAfter: number): number {
  return Math.max(0, winProb(cpBestBefore) - winProb(cpPlayedAfter));
}

export const TIER_THRESHOLDS = { good: 3.0, inaccuracy: 7.0, mistake: 12.0, blunder: 22.0 } as const;

export function tierForDeltaW(dw: number): MistakeTier {
  if (dw >= TIER_THRESHOLDS.blunder) return 'BLUNDER';
  if (dw >= TIER_THRESHOLDS.mistake) return 'MISTAKE';
  if (dw >= TIER_THRESHOLDS.inaccuracy) return 'INACCURACY';
  if (dw >= TIER_THRESHOLDS.good) return 'GOOD';
  return 'BEST';
}

/** ΔW alone decides the tier; BLUNDER also when a forced mate is lost or a TB win becomes a loss. */
export const classifyMove: ClassifyMove = (input) => {
  const dw = deltaW(input.cpBestBefore, input.cpPlayedAfter);
  const tier = input.mateLost || input.tablebaseWinToLoss ? 'BLUNDER' : tierForDeltaW(dw);
  return { deltaW: dw, tier };
};

export const NEAR_EQUAL_WIN_PCT = 3.0;

/** FR-COACH-06: W(c_PV1) − W(c_PV2) < 3.0 → judgment call, never a mistake. */
export function isNearEqual(cp1: number, cp2: number, thresholdPct = NEAR_EQUAL_WIN_PCT): boolean {
  return winProb(cp1) - winProb(cp2) < thresholdPct;
}

// ================================================================== §3.2 PCI

export const PIECE_VALUE: Record<Role, number> = { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 100 };

export interface PciAnalysis {
  /** Shallow search of the position (spec d=8); only PV1 is used (volatility). */
  shallow: AnalysisResult;
  /** Deep search of the position (spec d=20) with MultiPV ≥ 2 (spec k=5): narrowness + volatility. */
  deep: AnalysisResult;
}

export interface PciBreakdown {
  pci: number;
  narrow: number;
  tension: number;
  king: number;
  vol: number;
  counts: { checks: number; captures: number; hangingOrPinned: number };
  kingDanger: { white: number; black: number };
}

export const PCI_WEIGHTS = { narrow: 0.35, tension: 0.25, king: 0.2, vol: 0.2 } as const;

/** All squares attacking `sq` (both colours) given an occupancy. Pins are ignored. */
function attackersTo(pos: Position, sq: Square, occ: SquareSet): SquareSet {
  const b = pos.board;
  return kingAttacks(sq).intersect(b.king)
    .union(knightAttacks(sq).intersect(b.knight))
    .union(bishopAttacks(sq, occ).intersect(b.bishopsAndQueens()))
    .union(rookAttacks(sq, occ).intersect(b.rooksAndQueens()))
    .union(pawnAttacks('black', sq).intersect(b.pawn).intersect(b.white))
    .union(pawnAttacks('white', sq).intersect(b.pawn).intersect(b.black))
    .intersect(occ);
}

/**
 * Static Exchange Evaluation of the capture from→to (pawn units, mover's gain).
 * Classical swap-list algorithm with x-rays (attackers recomputed as pieces leave);
 * pins and checks during the exchange are ignored (standard simplification).
 */
export function see(pos: Position, from: Square, to: Square): number {
  const b = pos.board;
  const mover = b.get(from);
  if (!mover) return 0;
  let occ = b.occupied.without(from);
  let capturedValue: number;
  const target = b.get(to);
  if (target) capturedValue = PIECE_VALUE[target.role];
  else if (mover.role === 'pawn' && to === pos.epSquare) {
    capturedValue = 1;
    occ = occ.without(to + (mover.color === 'white' ? -8 : 8));
  } else return 0;
  const gains: number[] = [capturedValue];
  let cur = PIECE_VALUE[mover.role];
  let side: CColor = opposite(mover.color);
  occ = occ.with(to);
  for (;;) {
    const att = attackersTo(pos, to, occ).intersect(b[side]).without(to);
    if (att.isEmpty()) break;
    let best: Square | undefined; let bestVal = Infinity;
    for (const s of att) { const v = PIECE_VALUE[b.getRole(s)!]; if (v < bestVal) { bestVal = v; best = s; } }
    gains.push(cur - gains[gains.length - 1]!);
    cur = bestVal; occ = occ.without(best!); side = opposite(side);
  }
  for (let i = gains.length - 1; i > 0; i--) gains[i - 1] = -Math.max(-gains[i - 1]!, gains[i]!);
  return gains[0]!;
}

/** Pieces of `color` absolutely pinned to their own king. */
function pinnedPieces(pos: Position, color: CColor): SquareSet {
  const b = pos.board;
  const k = b.kingOf(color);
  if (k === undefined) return SquareSet.empty();
  const enemy = b[opposite(color)];
  const snipers = rookAttacks(k, SquareSet.empty()).intersect(b.rooksAndQueens()).intersect(enemy)
    .union(bishopAttacks(k, SquareSet.empty()).intersect(b.bishopsAndQueens()).intersect(enemy));
  let pinned = SquareSet.empty();
  for (const s of snipers) {
    const blockers = between(k, s).intersect(b.occupied);
    if (blockers.size() === 1 && blockers.isDisjoint(enemy)) pinned = pinned.union(blockers);
  }
  return pinned;
}

/**
 * Tactical tension inputs (side to move's legal checks and SEE≥0 captures; both colours'
 * hanging-or-pinned pieces).
 *   N_hanging_or_pinned counts each piece at most once if it is
 *     (a) a high-value piece (N/B/R/Q) attacked by a lower-value enemy piece, or
 *     (b) a high-value piece attacked by the enemy and not defended, or
 *     (c) any non-king piece absolutely pinned to its king.
 */
export function tensionCounts(pos: Position): { checks: number; captures: number; hangingOrPinned: number } {
  const b = pos.board;
  const ctx = pos.ctx();
  let checks = 0, captures = 0;
  for (const [from, dests] of pos.allDests(ctx)) {
    const piece = b.get(from)!;
    for (const to of dests) {
      const isCastle = piece.role === 'king' && b[pos.turn].has(to);
      const isCapture = !isCastle && (b[opposite(pos.turn)].has(to) || (piece.role === 'pawn' && to === pos.epSquare));
      const promo = piece.role === 'pawn' && (squareRank(to) === 7 || squareRank(to) === 0) ? 'queen' as const : undefined;
      const after = pos.clone();
      after.play({ from, to, promotion: promo });
      if (after.isCheck()) checks++;
      if (isCapture && see(pos, from, to) >= 0) captures++;
    }
  }
  let hp = 0;
  for (const color of ['white', 'black'] as const) {
    const pinned = pinnedPieces(pos, color);
    const enemy = opposite(color);
    for (const sq of b[color]) {
      const role = b.getRole(sq)!;
      if (role === 'king') continue;
      if (pinned.has(sq)) { hp++; continue; }
      if (PIECE_VALUE[role] < 3) continue;
      const all = attackersTo(pos, sq, b.occupied);
      const att = all.intersect(b[enemy]);
      if (att.isEmpty()) continue;
      const defended = all.intersect(b[color]).nonEmpty();
      let minAtt = Infinity;
      for (const a of att) minAtt = Math.min(minAtt, PIECE_VALUE[b.getRole(a)!]);
      if (minAtt < PIECE_VALUE[role] || !defended) hp++;
    }
  }
  return { checks, captures, hangingOrPinned: hp };
}

const ATTACKER_WEIGHT: Record<Role, number> = { pawn: 1, knight: 2, bishop: 2, rook: 3, queen: 5, king: 0 };

/**
 * King danger for one king, normalised to 0..100. Documented normalisation (PROPOSED, ENGINE):
 *   files    = 7 × Σ over the king's file and both neighbours (on board) of
 *              2 (fully open: no pawns) | 1 (half-open: no own pawn) | 0           → max 42
 *   shield   = 6 × Σ over the same files of missing shield pawns: own pawn directly in front
 *              of the king = 0, one rank further = 0.5, otherwise 1                → max 18
 *   (files + shield) are halved when the enemy has no queen (structural weakness matters less)
 *   attack   = 5 × Σ unit weights of distinct enemy pieces attacking ≥1 square of the 3×3 king
 *              ring (P1 N2 B2 R3 Q5) + 2 × number of ring squares attacked by enemy pieces
 *   danger   = min(100, structural + attack)
 */
export function kingDanger(pos: Position, color: CColor): number {
  const b = pos.board;
  const k = b.kingOf(color);
  if (k === undefined) return 0;
  const enemy = opposite(color);
  const f = squareFile(k), r = squareRank(k);
  const fwd = color === 'white' ? 1 : -1;
  const ownPawns = b.pawn.intersect(b[color]);
  let fileUnits = 0, missing = 0;
  for (let df = -1; df <= 1; df++) {
    const file = f + df;
    if (file < 0 || file > 7) continue;
    let own = false, any = false;
    for (let rank = 0; rank < 8; rank++) {
      const sq = squareFromCoords(file, rank)!;
      if (b.pawn.has(sq)) { any = true; if (b[color].has(sq)) own = true; }
    }
    if (!any) fileUnits += 2; else if (!own) fileUnits += 1;
    const s1 = squareFromCoords(file, r + fwd), s2 = squareFromCoords(file, r + 2 * fwd);
    if (s1 !== undefined && ownPawns.has(s1)) continue;
    if (s2 !== undefined && ownPawns.has(s2)) missing += 0.5; else missing += 1;
  }
  const enemyQueen = b.queen.intersect(b[enemy]).nonEmpty();
  const structural = (7 * fileUnits + 6 * missing) * (enemyQueen ? 1 : 0.5);
  const ring = kingAttacks(k).with(k);
  let weight = 0;
  let attackedRing = SquareSet.empty();
  for (const sq of b[enemy]) {
    const piece = b.get(sq)!;
    if (piece.role === 'king') continue;
    const hit = attacks(piece, sq, b.occupied).intersect(ring);
    if (hit.nonEmpty()) { weight += ATTACKER_WEIGHT[piece.role]; attackedRing = attackedRing.union(hit); }
  }
  return Math.min(100, structural + 5 * weight + 2 * attackedRing.size());
}

/**
 * PCI (BRD §3.2), spec weights unchanged:
 *   S_narrow  = min(100, 2.8·(W(c1) − W(c2)))     from the DEEP MultiPV search
 *   S_tension = min(100, 12·N_checks + 10·N_captures + 15·N_hanging_or_pinned)
 *   S_king    = |danger(white king) − danger(black king)|   ("asymmetry", see kingDanger)
 *   S_vol     = min(100, 0.35·|c_deep − c_shallow|)  (PV1 of each search)
 *   PCI = round(0.35·S_narrow + 0.25·S_tension + 0.20·S_king + 0.20·S_vol)
 * With a single legal move S_narrow = 0 (no choice → no corridor to miss). Terminal positions
 * (no legal moves) get S_narrow = S_vol = 0.
 */
export function computePci(
  fen: string,
  analysis: PciAnalysis,
  opts: { requireMultiPv?: boolean } = {},
): PciBreakdown {
  const pos = positionFromFen(fen);
  const legalCount = [...pos.allDests().values()].reduce((n, s) => n + s.size(), 0);
  const deepLines = analysis.deep.lines;
  let narrow = 0;
  if (legalCount >= 2) {
    if (deepLines.length < 2) {
      if (opts.requireMultiPv ?? true) throw new Error('computePci: deep analysis needs MultiPV ≥ 2');
    } else {
      narrow = Math.min(100, 2.8 * Math.max(0, winProb(lineCp(deepLines[0]!)) - winProb(lineCp(deepLines[1]!))));
    }
  }
  const counts = tensionCounts(pos);
  const tension = Math.min(100, 12 * counts.checks + 10 * counts.captures + 15 * counts.hangingOrPinned);
  const white = kingDanger(pos, 'white'), black = kingDanger(pos, 'black');
  const king = Math.abs(white - black);
  let vol = 0;
  const sh = analysis.shallow.lines[0], dp = deepLines[0];
  if (sh && dp) vol = Math.min(100, 0.35 * Math.abs(lineCp(dp) - lineCp(sh)));
  const pci = Math.round(PCI_WEIGHTS.narrow * narrow + PCI_WEIGHTS.tension * tension + PCI_WEIGHTS.king * king + PCI_WEIGHTS.vol * vol);
  return { pci, narrow, tension, king, vol, counts, kingDanger: { white, black } };
}

export interface PciSearchOptions { shallowDepth?: number; deepDepth?: number; multiPv?: number; movetimeMs?: number }

/** Runs the two searches (spec: d=8 PV1, d=20 MultiPV 5) and computes the PCI. */
export async function analysePci(
  provider: AnalysisProvider, fen: string, opts: PciSearchOptions = {},
): Promise<PciBreakdown & { analysis: PciAnalysis }> {
  const lim = (depth: number, multiPv: number): SearchLimits =>
    (opts.movetimeMs ? { depth, multiPv, movetimeMs: opts.movetimeMs } : { depth, multiPv });
  const shallow = await provider.analyse(fen, lim(opts.shallowDepth ?? 8, 1));
  const deep = await provider.analyse(fen, lim(opts.deepDepth ?? 20, opts.multiPv ?? 5));
  const analysis = { shallow, deep };
  return { ...computePci(fen, analysis), analysis };
}

// ================================================================== §3.2 time flags

/** Config values (may be recalibrated at Day 30). Rapid sink-hole 120 s is a proposed default. */
export const TIME_FLAG_THRESHOLDS = {
  impulsivePci: 75,
  sinkholePci: 25,
  CLASSICAL: { impulsiveMs: 45_000, sinkholeMs: 420_000 },
  RAPID: { impulsiveMs: 15_000, sinkholeMs: 120_000 },
};

export function timeFlag(
  pci: number, timeSpentMs: number, kind: 'CLASSICAL' | 'RAPID' | 'OTHER',
  thresholds = TIME_FLAG_THRESHOLDS,
): TimeFlag {
  if (kind === 'OTHER') return 'NORMAL';
  const t = thresholds[kind];
  if (pci >= thresholds.impulsivePci && timeSpentMs < t.impulsiveMs) return 'IMPULSIVE_BLITZ';
  if (pci <= thresholds.sinkholePci && timeSpentMs > t.sinkholeMs) return 'TIME_SINKHOLE';
  return 'NORMAL';
}
