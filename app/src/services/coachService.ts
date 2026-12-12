// 4-layer coach (BRD §3.4, FR-COACH-01/02/03/06). Implements CoachPort.
// Pipeline: engine diff (step 1) → deterministic features (step 2) → templates (step 3) → SAN guardrail (step 4).
// No LLM or generative text anywhere: every move shown comes from engine PVs converted to SAN by chessops.
import { Chess } from 'chessops/chess';
import { parseFen, makeFen } from 'chessops/fen';
import { makeSan } from 'chessops/san';
import { opposite } from 'chessops/util';
import type { AnalysisProvider, AutopsyInput, AutopsyOutput, CoachPort, TablebasePort } from '../shared/ports';
import { tablebaseWinToLoss } from './tablebaseRule';
import type { AnalysisResult, BoardArrow, CoachingFactSheet, PvLine } from '../shared/types';
import type { Db, IdSource } from '../shared/platform';
import { cryptoIds } from '../shared/platform';
import { detectPhase, extractFeatures, positionFromFen, uciLineToSan, uciToMove } from '../domain/featureExtractor';
import { persistTemplateEvents, renderAutopsy, type TemplateLibrary } from '../domain/coachTemplates';
import { CP_CLAMP, classifyMove, lineCp, tierForDeltaW, winProb } from '../domain/complexityIndex';
import { evaluateDrawState, legalUcis } from '../domain/drawRules';
import { uciPosition } from '../engine/uciPosition';

// ---------------------------------------------------------------- maths (BRD §3.1) — single source: domain/complexityIndex.ts
const CLAMP = CP_CLAMP;
const tierOf = tierForDeltaW;
export const NEAR_EQUAL_PCT = 3.0;
/** Threat from the null-move probe is reported only if the free move gains the opponent >= this many W points. */
export const THREAT_MIN_GAIN_PCT = 7.0;
/** "Non-winning" for the mate-lost blunder rule: played eval below this (mover's view). Local choice; consolidate with ENGINE. */
export const MATE_LOST_NON_WINNING_CP = 150;

export interface CoachServiceOptions {
  analysis: AnalysisProvider;
  db?: Db;
  ids?: IdSource;
  /** Analysis depth (BRD default 20, or the device COACH_LIVE budget). */
  depth?: number;
  library?: TemplateLibrary;
  /** BRD §3.1 tablebase win -> loss Blunder rule (<= 7 pieces; answered from cache or live, none offline). */
  tablebase?: TablebasePort | null;
}

export interface FactSheetBuild {
  factSheet: CoachingFactSheet;
  fenAfter: string;
  cpBest: number;
  cpPlayed: number;
}

const firstScoredSan = (pos: Chess, line: PvLine | undefined): string | undefined => {
  if (!line?.moves[0]) return undefined;
  const move = uciToMove(pos, line.moves[0]);
  if (!move) return undefined;
  const hasScore = line.mate === null ? Number.isFinite(line.cp) : Number.isInteger(line.mate) && line.mate !== 0;
  if (!hasScore) return undefined;
  const san = makeSan(pos, move);
  return line.mate === 1 && !san.endsWith('#') ? undefined : san;
};

/** One grade for live coaching and completed-game persistence, based on the same lawful evidence. */
export function gradeCoachingMove(input: {
  beforePos: Chess;
  afterPos: Chess;
  playedSan: string;
  lines: readonly PvLine[];
  afterLine?: PvLine;
  terminal: 'CHECKMATE' | 'DRAWN' | null;
  minimumDepth: number;
  tablebaseLoss: boolean;
}) {
  const { beforePos, afterPos, playedSan, lines, afterLine, terminal, minimumDepth, tablebaseLoss } = input;
  const pv1 = lines[0];
  const bestSan = firstScoredSan(beforePos, pv1);
  const cpBest = bestSan && pv1 ? lineCp(pv1) : 0;
  const matched = lines.find((line) => firstScoredSan(beforePos, line) === playedSan);
  const reply = !terminal && firstScoredSan(afterPos, afterLine) ? afterLine : undefined;
  // A mate in the committed position overrides a centipawn estimate from the earlier MultiPV.
  const useReply = !!reply && (reply.mate !== null || !matched);
  const playedEvidence = terminal ? undefined : useReply ? reply : matched;
  // The live game can continue without a grade. Never credit an unscored move as best.
  const playedScore = playedEvidence ? lineCp(playedEvidence) * (useReply ? -1 : 1) : undefined;
  const cpPlayed = terminal === 'CHECKMATE' ? CLAMP : terminal === 'DRAWN' ? 0 : playedScore;
  if (cpPlayed === undefined) throw new Error('Missing a verified engine score for the played move. Retry the analysis.');
  const mateLost = !!bestSan && pv1?.mate != null && pv1.mate > 0
    && cpPlayed < MATE_LOST_NON_WINNING_CP && terminal !== 'CHECKMATE';
  const { deltaW, tier } = classifyMove({ cpBestBefore: cpBest, cpPlayedAfter: cpPlayed, mateLost, tablebaseWinToLoss: tablebaseLoss });
  const flagged = tier !== 'BEST' && tier !== 'GOOD';

  const comparable = (line: PvLine | undefined): line is PvLine => !!line && !!bestSan && !!pv1 && pv1.depth >= minimumDepth
    && line.depth === pv1.depth && pv1.mate === null && line.mate === null && Number.isFinite(line.cp);
  const wBest = winProb(cpBest);
  const withinBand = (cp: number) => Math.abs(wBest - winProb(cp)) < NEAR_EQUAL_PCT;
  const pv2 = lines[1];
  const secondSan = firstScoredSan(beforePos, pv2);
  const isNearEqual = !flagged && comparable(pv2) && withinBand(lineCp(pv2)) && !!secondSan && secondSan !== bestSan
    && comparable(playedEvidence) && withinBand(cpPlayed);
  const alternatives = mateLost || tablebaseLoss ? [] : lines.slice(1)
    .filter((line) => comparable(line) && withinBand(lineCp(line)))
    .map((line) => firstScoredSan(beforePos, line)).filter((san): san is string => !!san && san !== bestSan
      && (san !== playedSan || (!flagged && comparable(playedEvidence))));
  return { bestSan, reply, cpBest, cpPlayed, tier, deltaW, flagged, isNearEqual, alternatives };
}

export class CoachService implements CoachPort {
  private readonly analysis: AnalysisProvider;
  private readonly db?: Db;
  private readonly ids: IdSource;
  private readonly depth: number;
  private readonly library?: TemplateLibrary;
  private readonly tablebase: TablebasePort | null;

  constructor(opts: CoachServiceOptions) {
    this.analysis = opts.analysis;
    this.db = opts.db;
    this.ids = opts.ids ?? cryptoIds;
    this.depth = opts.depth ?? 20;
    this.library = opts.library;
    this.tablebase = opts.tablebase ?? null;
  }

  async autopsy(input: AutopsyInput): Promise<AutopsyOutput> {
    const { factSheet } = await this.buildFactSheet(input);
    const { rendered, events } = renderAutopsy(factSheet, { library: this.library });
    if (this.db) await persistTemplateEvents(this.db, events, this.ids);
    return { factSheet, rendered };
  }

  /** BRD §3.4 steps 1–2. */
  async buildFactSheet(input: AutopsyInput): Promise<FactSheetBuild> {
    const pos = positionFromFen(input.fenBefore);
    const moverColor = pos.turn === 'white' ? 'WHITE' : 'BLACK';
    if (moverColor !== input.moverColor) throw new Error(`moverColor ${input.moverColor} does not match side to move in FEN`);
    const played = uciToMove(pos, input.playedUci);
    if (!played) throw new Error(`illegal played move ${input.playedUci}`);
    const playedSan = makeSan(pos, played);
    const afterPos = pos.clone();
    afterPos.play(played);
    const fenAfter = makeFen(afterPos.toSetup());
    const position = uciPosition(input.fenBefore, input.history);
    const afterHistory = input.history ? { startingFen: input.history.startingFen,moves: [...input.history.moves,input.playedUci] } : undefined;
    const afterPosition = uciPosition(fenAfter, afterHistory);
    const reusable = (result: AnalysisResult | undefined, fen: string, key: string | undefined, minimumPvs: number): result is AnalysisResult =>
      !!result && result.fen === fen && result.depth >= this.depth && result.lines.length >= minimumPvs
      && result.lines.slice(0,minimumPvs).every((line) => line.depth >= this.depth) && (!key || result.historyKey === key);

    // Step 1 — engine diff.
    const before = reusable(input.analysisBefore,input.fenBefore,position.key,Math.min(2,legalUcis(pos).length)) ? input.analysisBefore
      : await this.analysis.analyse(input.fenBefore, { depth: this.depth, multiPv: 3, ...(input.history ? { history: input.history } : {}) });
    const pv1 = before.lines[0];
    const automatic = evaluateDrawState(afterPosition.fens).automatic;
    const terminal = automatic === 'CHECKMATE' ? 'CHECKMATE' : automatic ? 'DRAWN' : null;
    const after = terminal ? null : reusable(input.analysisAfter,fenAfter,afterPosition.key,1) ? input.analysisAfter
      : await this.analysis.analyse(fenAfter, { depth: this.depth, multiPv: 1, ...(afterHistory ? { history: afterHistory } : {}) });
    const tablebaseLoss = !terminal && await tablebaseWinToLoss(this.tablebase, input.fenBefore, fenAfter);
    const { bestSan, reply, cpBest, cpPlayed, tier, deltaW, flagged, isNearEqual, alternatives } = gradeCoachingMove({
      beforePos: pos, afterPos, playedSan, lines: before.lines, afterLine: after?.lines[0], terminal,
      minimumDepth: this.depth, tablebaseLoss,
    });
    if (!pv1 || !bestSan) throw new Error('analysis of fen_before returned no legal scored PV');

    const threat = flagged ? await this.opponentThreat(input.fenBefore, cpBest) : null;

    // Step 2 — deterministic features.
    const refutationUci = reply?.moves ?? [];
    const refutationMate = reply?.mate ?? null;
    const features = extractFeatures({ fenBefore: input.fenBefore, playedUci: input.playedUci, refutationUci, refutationMate });
    const bestLine = uciLineToSan(input.fenBefore, pv1.moves, 6);
    const refLine = uciLineToSan(fenAfter, refutationUci, 6);

    const arrows: BoardArrow[] = [];
    const arrow = (uci: string | undefined, brush: BoardArrow['brush']) => {
      if (uci && uci.length >= 4) arrows.push({ orig: uci.slice(0, 2), dest: uci.slice(2, 4), brush });
    };
    if (flagged && refLine.length) arrow(refutationUci[0], 'red');
    arrow(pv1.moves[0], 'green');
    if (threat) arrow(threat.uci, 'yellow');

    const highlighted = features.highlightedSquares.length ? features.highlightedSquares : [input.playedUci.slice(2, 4)];
    const factSheet: CoachingFactSheet = {
      error_tier: tier,
      win_prob_drop: Math.round(deltaW * 10) / 10,
      played_move_san: playedSan,
      best_move_san: bestSan,
      is_near_equal: isNearEqual,
      alternative_moves_san: alternatives,
      tactical_motifs_allowed: flagged ? features.tacticalMotifs : [],
      positional_laws_broken: flagged ? features.positionalLaws : [],
      opponent_threat_before_move: threat,
      refutation_line_san: refLine,
      best_line_san: bestLine,
      board_arrows: arrows,
      highlighted_squares: highlighted,
      phase: input.phase ?? detectPhase(input.fenBefore),
    };
    return { factSheet, fenAfter, cpBest, cpPlayed };
  }

  /**
   * Null-move-style threat probe: "what would the opponent play if it were their move?"
   * Implemented legally: only when the mover is NOT in check, build the same position with the side to move
   * flipped (en-passant square cleared), verify it with chessops, and analyse it (depth − 4, min 8, MultiPV 1).
   * The opponent's first PV move is reported only if it is a forced mate or the free move raises the
   * opponent's win probability by >= THREAT_MIN_GAIN_PCT compared with the real position (W(−cpBest)).
   */
  private async opponentThreat(fenBefore: string, cpBest: number): Promise<CoachingFactSheet['opponent_threat_before_move']> {
    const pos = positionFromFen(fenBefore);
    if (pos.isCheck()) return null;
    const setup = parseFen(fenBefore).unwrap();
    setup.turn = opposite(setup.turn);
    setup.epSquare = undefined;
    const flipped = Chess.fromSetup(setup);
    if (flipped.isErr || !flipped.value.hasDests()) return null;
    const fen = makeFen(flipped.value.toSetup());
    const res = await this.analysis.analyse(fen, { depth: Math.max(8, this.depth - 4), multiPv: 1 });
    const l = res.lines[0];
    const uci = l?.moves[0];
    if (!l || !uci) return null;
    const gain = winProb(lineCp(l)) - winProb(-cpBest);
    if (!(l.mate !== null && l.mate > 0) && gain < THREAT_MIN_GAIN_PCT) return null;
    const san = uciLineToSan(fen, [uci])[0];
    if (!san) return null;
    return { uci, san, target_square: uci.slice(2, 4) };
  }

  /** Stores an autopsy for a committed game move in `coaching_autopsies`. Returns the new row id. */
  async saveAutopsy(gameMoveId: string, out: AutopsyOutput): Promise<string> {
    if (!this.db) throw new Error('CoachService.saveAutopsy needs a db');
    const id = this.ids.newId();
    const { factSheet: fs, rendered: r } = out;
    await this.db.run(
      `INSERT INTO coaching_autopsies (id, game_move_id, tactical_motifs, positional_laws_broken, fact_sheet,
        layer1_tactical_refutation, layer2_positional_cause, layer3_missed_prophylaxis, layer4_superior_plan,
        board_arrows, highlighted_squares, template_ids, generation_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, gameMoveId, JSON.stringify(fs.tactical_motifs_allowed), JSON.stringify(fs.positional_laws_broken), JSON.stringify(fs),
        r.layer1_tactical_refutation, r.layer2_positional_cause, r.layer3_missed_prophylaxis, r.layer4_superior_plan,
        JSON.stringify(fs.board_arrows), JSON.stringify(fs.highlighted_squares), JSON.stringify(r.template_ids), r.generation_source],
    );
    return id;
  }
}

/** Re-exported from domain/complexityIndex (kept for existing importers). */
export const _math = { winProb, lineCp, tierOf };
