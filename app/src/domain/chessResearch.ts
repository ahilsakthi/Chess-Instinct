// Computed research descriptors. They describe boards and recorded material changes, never a player's intent.
import { makeSquare } from 'chessops/util';
import type { Color } from '../shared/types';
import { detectPhase, positionFromFen } from './featureExtractor';

export type StrategicTheme = 'isolatedPawns' | 'doubledPawns' | 'passedPawn' | 'openFile' | 'bishopPair' | 'oppositeBishops' | 'knightOutpost' | 'advancedPawns';
export const RESEARCH_THEMES: Readonly<Record<StrategicTheme, string>> = {
  isolatedPawns: 'Isolated pawns — no friendly pawns on a neighbouring column', doubledPawns: 'Doubled pawns — two friendly pawns in one column',
  passedPawn: 'Passed pawn — no enemy pawn ahead on its column or next door', openFile: 'Open file — a rook or queen on a column with no pawns',
  bishopPair: 'Bishop pair — two bishops working for one side', oppositeBishops: 'Opposite-colour bishops — bishops on different square colours',
  knightOutpost: 'Knight outpost — a guarded advanced knight that enemy pawns cannot chase now', advancedPawns: 'Advanced pawns — pawns on the other half of the board',
};
export interface ResearchTheme { id: StrategicTheme; label: string; color: Color; squares: string[] }
export interface PositionFeatures {
  fen: string; key: string; turn: Color; phase: 'OPENING' | 'MIDDLEGAME' | 'ENDGAME'; pieces: string[];
  pawns: { WHITE: number[]; BLACK: number[] }; pawnSignature: string; material: Record<Color, Record<string, number>>;
  materialCpWhite: number; themes: ResearchTheme[];
}
const VALUES: Readonly<Record<string, number>> = { pawn: 100, knight: 300, bishop: 300, rook: 500, queen: 900, king: 0 };
const FILE = (sq: number) => sq & 7, RANK = (sq: number) => sq >> 3;
const other = (side: Color): Color => side === 'WHITE' ? 'BLACK' : 'WHITE';
export const normalizedResearchFen = (fen: string): string => fen.trim().split(/\s+/).slice(0, 4).join(' ');

export function extractResearchFeatures(fen: string): PositionFeatures {
  const pos = positionFromFen(fen), pawns: PositionFeatures['pawns'] = { WHITE: [], BLACK: [] };
  const material: PositionFeatures['material'] = { WHITE: {}, BLACK: {} }, pieces: string[] = [], themes: ResearchTheme[] = [];
  for (const [square, piece] of pos.board) {
    const side = piece.color === 'white' ? 'WHITE' : 'BLACK';
    material[side][piece.role] = (material[side][piece.role] ?? 0) + 1;
    pieces.push(`${side}:${piece.role}:${makeSquare(square)}`);
    if (piece.role === 'pawn') pawns[side].push(square);
  }
  const add = (id: StrategicTheme, color: Color, squares: number[]) => { if (squares.length) themes.push({ id, color, squares: squares.map(makeSquare), label: RESEARCH_THEMES[id] }); };
  for (const side of ['WHITE', 'BLACK'] as const) {
    const ours = pawns[side], theirs = pawns[other(side)], direction = side === 'WHITE' ? 1 : -1;
    add('isolatedPawns', side, ours.filter((p) => !ours.some((q) => Math.abs(FILE(p) - FILE(q)) === 1)));
    add('doubledPawns', side, ours.filter((p) => ours.filter((q) => FILE(p) === FILE(q)).length > 1));
    add('passedPawn', side, ours.filter((p) => !theirs.some((q) => Math.abs(FILE(q) - FILE(p)) <= 1 && (RANK(q) - RANK(p)) * direction > 0)));
    add('advancedPawns', side, ours.filter((p) => side === 'WHITE' ? RANK(p) >= 4 : RANK(p) <= 3));
    const own = [...pos.board].filter(([, p]) => (p.color === 'white') === (side === 'WHITE'));
    add('openFile', side, own.filter(([sq, p]) => (p.role === 'rook' || p.role === 'queen') && ![...ours, ...theirs].some((p) => FILE(p) === FILE(sq))).map(([sq]) => sq));
    const bishops = own.filter(([, p]) => p.role === 'bishop').map(([sq]) => sq);
    if (bishops.length >= 2) add('bishopPair', side, bishops);
    add('knightOutpost', side, own.filter(([sq, p]) => p.role === 'knight'
      && (side === 'WHITE' ? RANK(sq) >= 3 : RANK(sq) <= 4)
      && ours.some((pawn) => Math.abs(FILE(pawn) - FILE(sq)) === 1 && RANK(sq) - RANK(pawn) === direction)
      && !theirs.some((pawn) => Math.abs(FILE(pawn) - FILE(sq)) === 1 && (RANK(pawn) - RANK(sq)) * direction > 0)).map(([sq]) => sq));
  }
  const whiteB = [...pos.board].filter(([, p]) => p.color === 'white' && p.role === 'bishop').map(([sq]) => sq);
  const blackB = [...pos.board].filter(([, p]) => p.color === 'black' && p.role === 'bishop').map(([sq]) => sq);
  if (whiteB.length === 1 && blackB.length === 1 && (FILE(whiteB[0]!) + RANK(whiteB[0]!)) % 2 !== (FILE(blackB[0]!) + RANK(blackB[0]!)) % 2) {
    add('oppositeBishops', 'WHITE', whiteB); add('oppositeBishops', 'BLACK', blackB);
  }
  const total = (side: Color) => Object.entries(material[side]).reduce((n, [role, count]) => n + (VALUES[role] ?? 0) * count, 0);
  return { fen, key: normalizedResearchFen(fen), turn: pos.turn === 'white' ? 'WHITE' : 'BLACK', phase: detectPhase(fen), pieces: pieces.sort(), pawns,
    pawnSignature: `W:${pawns.WHITE.sort((a,b) => a-b).map(makeSquare).join(',')}|B:${pawns.BLACK.sort((a,b) => a-b).map(makeSquare).join(',')}`,
    material, materialCpWhite: total('WHITE') - total('BLACK'), themes };
}
const jaccard = (a: readonly string[], b: readonly string[]): number => {
  const aa = new Set(a), bb = new Set(b), union = new Set([...aa, ...bb]);
  return union.size ? [...aa].filter((x) => bb.has(x)).length / union.size : 1;
};
export function pawnStructureSimilarity(aFen: string, bFen: string): number {
  const a = extractResearchFeatures(aFen), b = extractResearchFeatures(bFen);
  const tokens = (p: PositionFeatures) => [...p.pawns.WHITE.map((s) => `W:${s}`), ...p.pawns.BLACK.map((s) => `B:${s}`)];
  let distance = 0, total = 0;
  for (const side of ['WHITE', 'BLACK'] as const) for (let file = 0; file < 8; file++) {
    const x = a.pawns[side].filter((s) => FILE(s) === file).length, y = b.pawns[side].filter((s) => FILE(s) === file).length;
    distance += Math.abs(x - y); total += Math.max(x, y);
  }
  return 0.7 * jaccard(tokens(a), tokens(b)) + 0.3 * (total ? 1 - distance / total : 1);
}
export function positionSimilarity(aFen: string, bFen: string): number {
  const a = extractResearchFeatures(aFen), b = extractResearchFeatures(bFen);
  const materialDistance = (['WHITE', 'BLACK'] as const).reduce((n, side) => n + Object.keys(VALUES).reduce((m, role) => m + Math.abs((a.material[side][role] ?? 0) - (b.material[side][role] ?? 0)) * VALUES[role]!, 0), 0);
  return Math.max(0, Math.min(1, 0.5 * jaccard(a.pieces, b.pieces) + 0.3 * pawnStructureSimilarity(aFen, bFen) + 0.15 * Math.max(0, 1 - materialDistance / 7800) + 0.05 * Number(a.turn === b.turn)));
}
export interface SacrificeEvidence { piece: 'PAWN' | 'KNIGHT' | 'BISHOP' | 'ROOK' | 'QUEEN'; netLossCp: number; verifiedCompensation: boolean; explanation: string }
export function sacrificeEvidence(beforeFen: string, afterReplyFen: string, mover: Color, winProbabilityDrop: number | null): SacrificeEvidence | null {
  const before = extractResearchFeatures(beforeFen), after = extractResearchFeatures(afterReplyFen), sign = mover === 'WHITE' ? 1 : -1;
  const netLossCp = sign * (before.materialCpWhite - after.materialCpWhite);
  if (netLossCp < 100) return null;
  const lost = ['queen', 'rook', 'bishop', 'knight', 'pawn'].find((role) => (before.material[mover][role] ?? 0) > (after.material[mover][role] ?? 0));
  if (!lost) return null;
  const verifiedCompensation = winProbabilityDrop !== null && winProbabilityDrop < 3;
  return { piece: lost.toUpperCase() as SacrificeEvidence['piece'], netLossCp, verifiedCompensation,
    explanation: verifiedCompensation ? `A ${lost} was given up while the stored engine assessment kept almost the same winning chances.`
      : `A ${lost} was lost. This is a possible sacrifice example; the record does not prove it was a good idea.` };
}
