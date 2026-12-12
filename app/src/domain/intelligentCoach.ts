import { castlingSide, type Position } from 'chessops/chess';
import { makeSan } from 'chessops/san';
import { squareRank } from 'chessops/util';
import type { CoachingFactSheet, Color, Phase, PvLine, TimeFlag } from '../shared/types';
import { deltaW, lineCp, tensionCounts, TIER_THRESHOLDS } from './complexityIndex';
import { legalUcis } from './drawRules';
import { detectPhase, positionFromFen, structuralFlags, uciToMove } from './featureExtractor';

export interface CandidateCoaching {
  uci: string;
  san: string;
  pvSan: string[];
  depth: number;
  cp: number | null;
  mate: number | null;
  pros: string[];
  cons: string[];
}

export interface PositionCoaching {
  phase: Phase;
  candidates: CandidateCoaching[];
  engineBest: CandidateCoaching | null;
  practical: CandidateCoaching | null;
  practicalReason: string | null;
  risk: { level: 'LOW' | 'MODERATE' | 'HIGH' | 'UNKNOWN'; reasons: string[] };
  plan: { immediate: string; longTerm: string };
}

interface CandidateFacts {
  candidate: CandidateCoaching;
  rank: number;
  replyChecks: number;
  replyCaptures: number;
  develops: boolean;
  castles: boolean;
  structuralCost: number;
}

// A quarter of a pawn is the BRD's sound practical alternative window. A pawn and a half
// sets the point at which the longer-term suggestion switches from improving to conversion/defence.
const PRACTICAL_CP_WINDOW = 25;
const ADVANTAGE_CP = 150;
const LOW_CLOCK_MS = 30_000;
const PHASE_LABELS: Record<Phase, string> = { OPENING: 'opening', MIDDLEGAME: 'middlegame', ENDGAME: 'endgame' };

function candidateFacts(position: Position, fen: string, line: PvLine, phase: Phase): CandidateFacts | null {
  const firstMove = line.moves[0];
  const first = firstMove && uciToMove(position, firstMove);
  if (!first || !Number.isFinite(line.mate ?? line.cp ?? NaN)) return null;
  const replay = position.clone();
  const pvSan: string[] = [];
  for (const uci of line.moves) {
    const move = uciToMove(replay, uci);
    if (!move) return null;
    pvSan.push(makeSan(replay, move));
    replay.play(move);
  }

  const after = position.clone();
  const role = position.board.getRole(first.from);
  const castles = castlingSide(position, first) !== undefined;
  const homeRank = position.turn === 'white' ? 0 : 7;
  const develops = phase === 'OPENING' && (role === 'bishop' || role === 'knight')
    && squareRank(first.from) === homeRank && squareRank(first.to) !== homeRank;
  after.play(first);
  const { checks: replyChecks, captures: replyCaptures } = tensionCounts(after);
  const flags = structuralFlags(fen, firstMove).filter((flag) => !castles || flag !== 'CASTLING_RIGHTS_LOST');
  const san = pvSan[0]!;
  const pros: string[] = [];
  const cons: string[] = [];

  if (castles) pros.push('Castles, which moves the king away from the centre and brings a rook into play.');
  if (develops) pros.push(`Develops a ${role} from its home rank.`);
  if (san.includes('x')) pros.push('Takes an opposing piece or pawn. Check the continuation for a recapture.');
  if (after.isCheck()) pros.push('Gives check and limits the opponent to legal check responses.');
  if (pvSan.length > 1 && (pvSan[1]?.includes('x') || pvSan[1]?.includes('+') || pvSan[1]?.includes('#'))) {
    cons.push(`The engine's reply, ${pvSan[1]}, is a check or capture. Calculate it first.`);
  }
  for (const flag of flags) {
    cons.push({
      ISOLATED_PAWN_CREATED: 'Leaves a pawn with no friendly pawns on either neighbouring file.',
      BACKWARD_PAWN_CREATED: 'Leaves a pawn behind its neighbours with a contested advance.',
      KING_SHELTER_WEAKENED: 'Weakens the pawn cover in front of the king.',
      OPEN_FILE_SURRENDERED: 'Gives up control of an open file.',
      CASTLING_RIGHTS_LOST: 'Gives up a castling right.',
      OUTPOST_GIVEN: 'Allows the opponent a lasting square that friendly pawns cannot chase.',
      BAD_BISHOP: 'Leaves a bishop restricted by its own pawn structure.',
      PIECE_UNDEVELOPED: 'Leaves a minor piece undeveloped.',
    }[flag]);
  }
  if (line.mate !== null) {
    if (line.mate > 0) pros.push('The engine finds a forced mate for the side to move.');
    else cons.push('The engine finds a forced mate for the opponent.');
  }
  if (!pros.length && replyChecks + replyCaptures === 0) pros.push('The opponent has no immediate check or favourable capture.');
  if (!pros.length) pros.push('The engine gives this move a legal continuation to compare with other choices.');

  return {
    candidate: { uci: firstMove, san, pvSan, depth: line.depth, cp: line.cp, mate: line.mate, pros, cons },
    rank: line.multipv, replyChecks, replyCaptures, develops, castles, structuralCost: flags.length,
  };
}

function practicalScore(facts: CandidateFacts): number {
  // Count the obvious reply patterns the player would need to calculate. In the opening, give
  // simple development or castling weight comparable to avoiding one or two forcing replies.
  return 2 * facts.replyChecks + facts.replyCaptures + 2 * facts.structuralCost
    - Number(facts.develops) - 2 * Number(facts.castles);
}

function estimateRisk(
  position: Position, legalCount: number, candidates: readonly CandidateCoaching[], remainingMs: number | null | undefined,
): PositionCoaching['risk'] {
  if (legalCount === 1) return { level: 'LOW', reasons: ['There is only one legal move.'] };
  const reasons: string[] = [];
  const [best, second] = candidates;
  const comparable = !!best && !!second && best.depth === second.depth;
  const narrow = comparable && deltaW(lineCp(best), lineCp(second)) >= TIER_THRESHOLDS.mistake;
  if (narrow) reasons.push('Only one of the evaluated moves is close to the engine’s best score.');
  if (position.isCheck()) reasons.push('The king is in check, so every choice must address it.');
  const tension = tensionCounts(position);
  const sharp = tension.checks + tension.captures >= 4 || tension.hangingOrPinned >= 2;
  if (sharp) reasons.push('Several checks, captures or vulnerable pieces make calculation important.');
  if (remainingMs != null && Number.isFinite(remainingMs) && remainingMs > 0 && remainingMs <= LOW_CLOCK_MS) {
    reasons.push('The recorded clock has 30 seconds or less.');
  }
  if (narrow || reasons.length > 1) return { level: 'HIGH', reasons };
  if (reasons.length) return { level: 'MODERATE', reasons };
  if (!comparable) return { level: 'UNKNOWN', reasons: ['Two candidate lines scored at the same depth are needed to assess how narrow the decision is.'] };
  return { level: 'LOW', reasons: ['The tested choices are close enough and the board has few immediate tactical pressure points.'] };
}

function makePlan(position: Position, phase: Phase, best: CandidateCoaching | null): PositionCoaching['plan'] {
  const reply = best?.pvSan[1];
  const immediate = best
    ? `Calculate ${best.san}${reply ? ` and the engine's reply ${reply}` : ''} before deciding.`
    : position.isCheck() ? 'Start by finding legal ways to get the king out of check.'
      : 'Check for forcing moves and immediate threats.';
  if (best?.mate != null) {
    return { immediate, longTerm: best.mate > 0
      ? 'Follow the forcing moves in the line and check each escape square before committing.'
      : 'Look for the strongest resistance and make the opponent show the full mating sequence.' };
  }
  const score = best?.cp;
  if (score != null && score >= ADVANTAGE_CP) {
    return { immediate, longTerm: 'Restrict counterplay first. Trade when it removes an active opposing piece and leaves an ending you can win.' };
  }
  if (score != null && score <= -ADVANTAGE_CP) {
    return { immediate, longTerm: 'Look for active defence. Keep pieces that can create threats and check whether a trade would relieve pressure or lose your last source of counterplay.' };
  }
  if (phase === 'OPENING') {
    const homeRank = position.turn === 'white' ? 0 : 7;
    const undeveloped = [...position.board[position.turn]].some((square) => squareRank(square) === homeRank
      && ['knight', 'bishop'].includes(position.board.getRole(square) ?? ''));
    if (undeveloped) return { immediate, longTerm: 'Develop the remaining bishops and knights. Use them to support the centre and check that the king is safe.' };
  }
  if (phase === 'ENDGAME') {
    return { immediate, longTerm: position.board.pawn.isEmpty()
      ? 'Improve the king and remaining pieces together, checking for stalemate whenever the opponent is short of moves.'
      : 'Improve your king and compare the pawn races before trading or committing a pawn advance.' };
  }
  return { immediate, longTerm: 'Find the piece with the fewest useful squares. Look for a route that improves it while keeping the opponent’s main threat covered.' };
}

/** Uses one position’s scored, legally replayed MultiPV lines. No searches or game mutations. */
export function coachPosition(fen: string, lines: readonly PvLine[], context?: { remainingMs?: number | null }): PositionCoaching {
  const position = positionFromFen(fen);
  const phase = detectPhase(fen);
  const legalCount = legalUcis(position).length;
  if (position.isEnd()) {
    const reason = legalCount === 0 ? 'There are no legal moves.' : 'This position is already finished.';
    return { phase, candidates: [], engineBest: null, practical: null, practicalReason: null,
      risk: { level: 'LOW', reasons: [reason] }, plan: { immediate: reason, longTerm: 'Review the moves leading to the final position.' } };
  }

  const seen = new Set<string>();
  const facts = [...lines].sort((a, b) => a.multipv - b.multipv).flatMap((line) => {
    const entry = candidateFacts(position, fen, line, phase);
    if (!entry || seen.has(entry.candidate.san)) return [];
    seen.add(entry.candidate.san);
    return [entry];
  });
  const candidates = facts.map((entry) => entry.candidate);
  const top = facts.find((entry) => entry.rank === 1);
  const engineBest = top?.candidate ?? null;
  const practicalFacts = top ? facts.reduce((preferred, option) => {
    const { candidate } = option;
    const topScore = top.candidate;
    if (candidate.depth !== topScore.depth || candidate.mate !== null || topScore.mate !== null
      || candidate.cp === null || topScore.cp === null || Math.abs(topScore.cp - candidate.cp) > PRACTICAL_CP_WINDOW) return preferred;
    return practicalScore(option) < practicalScore(preferred) ? option : preferred;
  }, top) : null;

  for (const candidate of candidates) {
    if (candidate === engineBest || !engineBest || candidate.depth !== engineBest.depth || candidate.cp === null || engineBest.cp === null) continue;
    const cost = engineBest.cp - candidate.cp;
    if (cost > 0) candidate.cons.push(`The engine scores it ${cost} centipawns below its top line at the same depth.`);
  }
  const practicalReason = practicalFacts && practicalFacts !== top
    ? practicalFacts.develops ? 'Develops a piece while staying within a quarter of a pawn of the top line.'
      : practicalFacts.castles ? 'Castles while staying within a quarter of a pawn of the top line.'
        : 'Has fewer immediate tactical or structural demands and stays within a quarter of a pawn of the top line.'
    : top ? 'The tested lines do not show an easier choice within the same-depth evaluation window.' : null;
  return {
    phase, candidates, engineBest, practical: practicalFacts?.candidate ?? null, practicalReason,
    risk: estimateRisk(position, legalCount, engineBest ? candidates : [], context?.remainingMs), plan: makePlan(position, phase, engineBest),
  };
}

interface SkillClue { estimate: string; foundation: string; skill: string }

const DECISION_CLUES: Record<string, SkillClue> = {
  HANGING_PIECE: { estimate: 'You may have missed that a piece could be taken without sufficient defence.', foundation: 'Piece safety', skill: 'Loose pieces' },
  FORK: { estimate: 'You may have missed a move that attacks two targets at once.', foundation: 'Checks, captures and threats', skill: 'Forks' },
  PIN: { estimate: 'You may have counted on a piece that cannot move safely because it shields a more valuable target.', foundation: 'Piece safety', skill: 'Pins' },
  SKEWER: { estimate: 'You may have missed that moving a more valuable piece exposes a second target behind it.', foundation: 'Checks, captures and threats', skill: 'Skewers' },
  DISCOVERED_ATTACK: { estimate: 'You may have missed the attack revealed when a piece moves out of the way.', foundation: 'Checks, captures and threats', skill: 'Discovered attacks' },
  BACK_RANK_WEAKNESS: { estimate: 'You may have missed that the king lacked an escape square on its back rank.', foundation: 'King safety', skill: 'Back-rank defence' },
  OVERLOADED_DEFENDER: { estimate: 'You may have relied on one piece to protect two targets at once.', foundation: 'Piece safety', skill: 'Overloaded defenders' },
  MATE_THREAT: { estimate: 'You may have missed the opponent’s mating threat or an escape square they control.', foundation: 'Checks, captures and threats', skill: 'Mating patterns' },
  OUTPOST_GIVEN: { estimate: 'You may have overlooked a square an opposing piece can occupy without being chased by a pawn.', foundation: 'Pawn control', skill: 'Outposts' },
  ISOLATED_PAWN_CREATED: { estimate: 'You may have overlooked how the new pawn structure leaves a pawn without nearby pawn support.', foundation: 'Pawn structure', skill: 'Isolated pawns' },
  BACKWARD_PAWN_CREATED: { estimate: 'You may have overlooked that a pawn left behind will struggle to advance.', foundation: 'Pawn structure', skill: 'Backward pawns' },
  KING_SHELTER_WEAKENED: { estimate: 'You may have overlooked the loss of pawn cover around your king.', foundation: 'King safety', skill: 'Pawn shelter' },
  OPEN_FILE_SURRENDERED: { estimate: 'You may have overlooked how freely the opposing rook or queen can use the open file.', foundation: 'Piece activity', skill: 'Open-file control' },
  BAD_BISHOP: { estimate: 'You may have overlooked how your own pawns restrict the bishop.', foundation: 'Pawn structure', skill: 'Bishop activity' },
  CASTLING_RIGHTS_LOST: { estimate: 'You may have overlooked the permanent loss of a castling option.', foundation: 'King safety', skill: 'Castling' },
  PIECE_UNDEVELOPED: { estimate: 'You may have spent a move on an active piece while another piece still needed developing.', foundation: 'Piece activity', skill: 'Opening development' },
};

export interface DecisionCoaching { estimate: string; evidence: string[]; skills: string[] }

/** Suggests a thinking check only when the existing autopsy identifies a material mistake. */
export function coachDecision(factSheet: CoachingFactSheet, timeFlag?: TimeFlag): DecisionCoaching | null {
  if (factSheet.is_near_equal || factSheet.error_tier === 'BEST' || factSheet.error_tier === 'GOOD') return null;
  const clue = [...factSheet.tactical_motifs_allowed, ...factSheet.positional_laws_broken]
    .map((key) => Object.hasOwn(DECISION_CLUES, key) ? DECISION_CLUES[key] : undefined).find(Boolean);
  const evidence: string[] = [];
  if (Number.isFinite(factSheet.win_prob_drop) && factSheet.win_prob_drop > 0) {
    evidence.push(`The engine estimates a loss of ${factSheet.win_prob_drop} win-probability points on this move.`);
  }
  if (factSheet.refutation_line_san[0]) evidence.push(`The verified reply starts with ${factSheet.refutation_line_san[0]}.`);
  if (factSheet.opponent_threat_before_move) evidence.push(`The engine’s threat check identified ${factSheet.opponent_threat_before_move.san} if the opponent could move first.`);
  if (timeFlag === 'IMPULSIVE_BLITZ') evidence.push('The recorded timing shows it was played quickly in a difficult position.');
  if (timeFlag === 'TIME_SINKHOLE') evidence.push('The recorded timing shows a long think in a lower-complexity position.');
  if (clue) return { estimate: clue.estimate, evidence, skills: [clue.foundation, clue.skill] };
  if (factSheet.opponent_threat_before_move) {
    return { estimate: 'You may have focused on your own move before checking the opponent’s immediate threat.',
      evidence, skills: ['Checks, captures and threats', 'Threat prevention'] };
  }
  if (evidence.length === 0) return null;
  return { estimate: 'The position calls for comparing your move with an alternative. The evidence gives no specific thinking gap.',
    evidence, skills: ['Candidate moves', 'Comparing continuations'] };
}

export interface GameCoachMove {
  id: string;
  ply: number;
  side: Color;
  san: string;
  phase?: Phase;
  fenBefore?: string;
  winProbDrop?: number;
  evalBeforeCp?: number | null;
  evalAfterCp?: number | null;
  engineLines?: readonly PvLine[];
}

export interface GameCoaching {
  opening: string;
  strategy: string;
  turningPoints: { moveId: string; ply: number; san: string; deltaW: number; side: Color }[];
  ending: string;
  coverage: { analysed: number; total: number };
}

function storedDelta(move: GameCoachMove): number | null {
  if (move.winProbDrop !== undefined && Number.isFinite(move.winProbDrop)) return Math.max(0, move.winProbDrop);
  if (move.evalBeforeCp == null || move.evalAfterCp == null || !Number.isFinite(move.evalBeforeCp) || !Number.isFinite(move.evalAfterCp)) return null;
  return deltaW(move.evalBeforeCp, move.evalAfterCp);
}

function movePhase(move: GameCoachMove): Phase | undefined {
  if (move.phase || !move.fenBefore) return move.phase;
  try { return detectPhase(move.fenBefore); } catch { return undefined; }
}

function turningPointPlan(move: GameCoachMove, phase: Phase | undefined): string {
  const replay = 'Replay it and compare the opponent’s reply with a stronger choice.';
  const top = move.engineLines?.find(({ multipv }) => multipv === 1);
  if (!move.fenBefore || !phase || !top) return replay;
  try {
    const position = positionFromFen(move.fenBefore);
    const best = candidateFacts(position, move.fenBefore, top, phase)?.candidate;
    if (!best) return replay;
    const plan = makePlan(position, phase, best);
    return `${plan.immediate} ${plan.longTerm}`;
  } catch { return replay; }
}

function describeGameResult(result: string | null, terminationReason?: string): string {
  const reason = terminationReason?.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (result === '1-0' || result === '0-1') {
    const winner = result === '1-0' ? 'White' : 'Black';
    const loser = result === '1-0' ? 'Black' : 'White';
    switch (reason) {
      case 'CHECKMATE': case 'MATE': return `${winner} won by checkmate`;
      case 'RESIGNATION': case 'RESIGN': return `${winner} won when ${loser} resigned`;
      case 'TIME_FORFEIT': case 'TIMEOUT': case 'OUTOFTIME': return `${winner} won when ${loser} ran out of time`;
      default: return `${winner} won`;
    }
  }
  if (result === '1/2-1/2') {
    switch (reason) {
      case 'AGREED_DRAW': return 'The players agreed to a draw';
      case 'STALEMATE': return 'The game was drawn by stalemate';
      case 'INSUFFICIENT_MATERIAL': return 'The game was drawn because neither side could checkmate';
      case 'THREEFOLD_CLAIM': return 'The game was drawn after a threefold repetition claim';
      case 'FIVEFOLD': return 'The game was drawn when the position repeated five times';
      case 'FIFTY_MOVE_CLAIM': return 'The game was drawn after a fifty-move rule claim';
      case 'SEVENTY_FIVE_MOVE': return 'The game was drawn under the seventy-five-move rule';
      case 'TIMEOUT_VS_INSUFFICIENT_MATERIAL':
        return 'The game was drawn when one player ran out of time and the other could not checkmate';
      default: return 'The game was drawn';
    }
  }
  return reason === 'ABORT_BEFORE_FIRST_MOVE' ? 'The game was aborted before the first player move' : 'The record has no result';
}

/** Summarises stored evaluations and the recorded outcome, including analysis coverage. */
export function coachGame(moves: readonly GameCoachMove[], player: Color, result: string | null, terminationReason?: string): GameCoaching {
  const ordered = [...moves].sort((a, b) => a.ply - b.ply).map((move) => ({ move, phase: movePhase(move), drop: storedDelta(move) }));
  const analysed = ordered.flatMap((entry) => entry.drop === null ? [] : [{ ...entry, drop: entry.drop }]);
  const turning = analysed.filter(({ drop }) => drop >= TIER_THRESHOLDS.inaccuracy)
    .sort((a, b) => b.drop - a.drop || a.move.ply - b.move.ply);
  const openingMoves = ordered.filter(({ phase }) => phase === 'OPENING');
  const openingExit = [...openingMoves].reverse().find(({ move }) => move.evalAfterCp != null && Number.isFinite(move.evalAfterCp));
  const openingSwing = turning.find(({ phase }) => phase === 'OPENING');
  const opening = openingMoves.length ? openingExit ? `The last evaluated opening move was ${openingExit.move.san}. ${positionBalance(openingExit.move)}`
    : openingSwing ? `The opening featured a substantial mistake at ${openingSwing.move.san}.`
      : `The opening sequence ends with ${openingMoves.at(-1)!.move.san} in the recorded opening phase.`
    : 'The recorded position history does not include an identified opening phase.';
  const biggest = turning.find(({ move }) => move.side === player);
  const strategy = biggest ? `Your largest evaluated mistake was ${biggest.move.san}${biggest.phase ? ` in the ${PHASE_LABELS[biggest.phase]}` : ''}. ${turningPointPlan(biggest.move, biggest.phase)}`
    : analysed.some(({ move }) => move.side === player) ? 'The evaluated moves show no big mistake on your side. Compare the position before and after each phase change.'
      : 'Strategic turning points on your side become available when your moves have scores.';
  const resultText = describeGameResult(result, terminationReason);
  const last = ordered.at(-1);
  const ending = last ? `${resultText}. The last recorded move was ${last.move.san}${last.phase ? ` in the ${PHASE_LABELS[last.phase]}` : ''}.` : `${resultText}.`;
  return { opening, strategy, ending, coverage: { analysed: analysed.length, total: ordered.length },
    turningPoints: turning.slice(0, 3).map(({ move, drop }) => ({ moveId: move.id, ply: move.ply, san: move.san, deltaW: drop, side: move.side })) };
}

function positionBalance(move: GameCoachMove): string {
  const cp = move.evalAfterCp ?? 0;
  const white = move.side === 'WHITE' ? cp : -cp;
  if (Math.abs(white) <= PRACTICAL_CP_WINDOW) return 'The stored evaluation was roughly balanced.';
  return `The stored evaluation favoured ${white > 0 ? 'White' : 'Black'}.`;
}

export type CoachCommand = { kind: 'ANALYSE' | 'CANDIDATES' | 'PLAN' | 'FIRST' | 'LAST' | 'NEXT' | 'PREVIOUS' }
  | { kind: 'PLY'; ply: number }
  | { kind: 'MOVE'; notation: string };

export const COACH_COMMAND_EXAMPLES = [
  'Analyse this position', 'Show candidates', 'Show the plan', 'First move', 'Last move',
  'Next move', 'Previous move', 'Go to ply 12', 'Play Nf3',
] as const;

/** Exact, documented review commands. A ply is a half-move; zero identifies the starting position. */
export function parseCoachCommand(text: string): CoachCommand | null {
  const normalized = text.trim().replace(/[?.!]$/, '').replace(/\s+/g, ' ');
  const navigation = normalized.match(/^go to ply (\d+)$/i);
  if (navigation) {
    const ply = Number(navigation[1]);
    return Number.isSafeInteger(ply) ? { kind: 'PLY', ply } : null;
  }
  // Use the original terminal punctuation for a move. A trailing # or + is part of SAN.
  const play = text.trim().match(/^play\s+(\S+)$/i);
  if (play?.[1] && /^(?:[a-h][1-8][a-h][1-8][qrbn]?|(?:(?:[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?)|[O0]-[O0](?:-[O0])?)[+#]?)$/.test(play[1])) {
    return { kind: 'MOVE', notation: play[1] };
  }
  switch (normalized.toLowerCase()) {
    case 'analyse this position': case 'analyze this position': return { kind: 'ANALYSE' };
    case 'show candidates': return { kind: 'CANDIDATES' };
    case 'show the plan': return { kind: 'PLAN' };
    case 'first move': return { kind: 'FIRST' };
    case 'last move': return { kind: 'LAST' };
    case 'next move': return { kind: 'NEXT' };
    case 'previous move': return { kind: 'PREVIOUS' };
    default: return null;
  }
}

/** Resolves official SAN or coordinate UCI against the exact review board; never plays the move. */
export function resolveCoachMove(fen: string, notation: string): string | null {
  const position = positionFromFen(fen);
  if (position.isEnd()) return null;
  const castleSpelling = notation.replace(/^0-0(?:-0)?/, (castle) => castle.replace(/0/g, 'O'));
  const matches = legalUcis(position).filter((uci) => {
    if (uci === notation) return true;
    const move = uciToMove(position, uci);
    return move !== undefined && makeSan(position, move) === castleSpelling;
  });
  return matches.length === 1 ? matches[0]! : null;
}
