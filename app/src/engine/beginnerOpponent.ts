import type { MoveDecision } from '../shared/ports';
import type { PvLine, SearchLimits } from '../shared/types';
import type { OptionedEngine } from './engineBridge';
import { legalUcis, positionFromFen } from '../domain/drawRules';
import { uciToMove } from '../domain/featureExtractor';

export interface BotPreset { id: string; name: string; rating: number; personality: string; unlockLevel: number; fullStrength?: boolean }
/** These are approximate training levels, not an independently certified human Elo scale. */
export const BOT_PRESETS: readonly BotPreset[] = [
  { id: 'pip', name: 'Pip', rating: 400, personality: 'I am learning too. We can try one idea at a time.', unlockLevel: 1 },
  { id: 'milo', name: 'Milo', rating: 600, personality: 'I look for pieces that are left without a guard.', unlockLevel: 2 },
  { id: 'luna', name: 'Luna', rating: 800, personality: 'I like bringing my knights and bishops into the game.', unlockLevel: 4 },
  { id: 'robin', name: 'Robin', rating: 1000, personality: 'I keep my king safe and look for two threats at once.', unlockLevel: 6 },
  { id: 'nova', name: 'Nova', rating: 1200, personality: 'I make a plan and check what you might do next.', unlockLevel: 8 },
  { id: 'sage', name: 'Sage', rating: 1600, personality: 'I will make you work for each piece and each safe square.', unlockLevel: 10 },
  ...[1800, 2000, 2200, 2400, 2600, 2800, 3000, 3190].map((rating) => ({
    id: 'elo' + rating, name: 'Stockfish', rating, personality: 'Check for threats before each move.', unlockLevel: 1,
  })),
  // Max shares the top storage anchor but has no Elo limit or displayed rating.
  { id: 'max', name: 'Max', rating: 3190, personality: 'I play my strongest move.', unlockLevel: 1, fullStrength: true },
];
export interface BeginnerPolicy { skill: number; depth: number; nodes: number; bestChance: number; minErrorCp: number; maxLossCp: number }
/** Lower bots deliberately choose evaluated inaccuracies. UCI_Elo cannot express anything below1320. */
export const BEGINNER_POLICIES: Readonly<Record<string, BeginnerPolicy>> = {
  pip: { skill: 0, depth: 5, nodes: 12000, bestChance: 0.20, minErrorCp: 150, maxLossCp: 600 },
  milo: { skill: 1, depth: 5, nodes: 16000, bestChance: 0.30, minErrorCp: 100, maxLossCp: 450 },
  luna: { skill: 3, depth: 6, nodes: 22000, bestChance: 0.45, minErrorCp: 65, maxLossCp: 300 },
  robin: { skill: 5, depth: 7, nodes: 30000, bestChance: 0.60, minErrorCp: 40, maxLossCp: 200 },
  nova: { skill: 8, depth: 8, nodes: 42000, bestChance: 0.75, minErrorCp: 20, maxLossCp: 120 },
  sage: { skill: 12, depth: 10, nodes: 75000, bestChance: 0.90, minErrorCp: 10, maxLossCp: 65 },
};
function score(line: PvLine): number {
  return line.mate == null ? line.cp ?? 0 : Math.sign(line.mate) * (100000 - Math.min(999, Math.abs(line.mate)));
}
const randomUnit = (rng: () => number): number => { const value = rng(); return Math.max(0, Math.min(1 - Number.EPSILON, Number.isFinite(value) ? value : 0)); };

/** Explicit casual-game path only. The ordinary legacy UCI_Elo clamp remains unchanged. */
export async function chooseBeginnerMove(d: { engine: OptionedEngine; fen: string; botId: string; rng?: () => number; remainingMs?: number }): Promise<MoveDecision> {
  const preset = BOT_PRESETS.find((bot) => bot.id === d.botId);
  if (!preset) throw new Error('That practice bot could not be found. Choose another bot.');
  const policy = BEGINNER_POLICIES[d.botId];
  const pos = positionFromFen(d.fen), legal = legalUcis(pos), rng = d.rng ?? Math.random;
  if (!legal.length) throw new Error('This game is finished. There are no legal moves.');
  if (!policy) {
    // Spend at most one second, or a thirtieth of the remaining clock in time trouble.
    // Stockfish applies its Elo handicap to bestmove, not necessarily to the first PV.
    const movetimeMs = d.remainingMs != null && Number.isFinite(d.remainingMs)
      ? Math.max(1, Math.min(1000, Math.floor(d.remainingMs / 30))) : 1000;
    const analysis = await d.engine.analyseWith(d.fen, { multiPv: 1, movetimeMs },
      preset.fullStrength ? { UCI_LimitStrength: false, 'Skill Level': 20 }
        : { UCI_LimitStrength: true, UCI_Elo: preset.rating, 'Skill Level': 20 }, 'temporary-strength');
    const uci = [analysis.bestMove, analysis.lines[0]?.moves[0]].find((move) => move && legal.includes(move));
    if (!uci) throw new Error('The computer could not find a legal move. Try again.');
    return { uci, impl: preset.fullStrength ? analysis.engine : 'STOCKFISH_LIMITED', analysis };
  }
  const safe: string[] = [];
  // Keep search positions in memory. Serializing every reply to FEN stalls the mobile UI.
  const advance = (parent: typeof pos, uci: string): typeof pos => {
    const next = parent.clone();
    const move = uciToMove(next, uci);
    if (!move) throw new Error('The generated reply is illegal.');
    next.play(move);
    return next;
  };
  // Enumerate every legal promotion too; a knight promotion can be the only immediate mate.
  for (const uci of legal) {
    const after = advance(pos, uci);
    if (after.isCheckmate()) return { uci, impl: 'STOCKFISH_LIMITED' };
    let allowsMate = false;
    for (const reply of legalUcis(after)) {
      if (advance(after, reply).isCheckmate()) { allowsMate = true; break; }
    }
    if (!allowsMate) safe.push(uci);
  }
  const eligible = new Set(safe.length ? safe : legal);
  const limits: SearchLimits = { depth: policy.depth, nodes: policy.nodes, multiPv: legal.length,
    movetimeMs: Math.max(30, Math.min(400, d.remainingMs == null ? 400 : Math.floor(d.remainingMs / 30))) };
  const analysis = await d.engine.analyseWith(d.fen, limits, preset.rating >= 1320
    ? { UCI_LimitStrength: true, UCI_Elo: preset.rating, 'Skill Level': 20 }
    : { UCI_LimitStrength: false, 'Skill Level': policy.skill }, 'temporary-strength');
  const ranked = analysis.lines.filter((l) => l.moves[0] && eligible.has(l.moves[0]) && (l.cp != null || l.mate != null))
    .map((l) => ({ uci: l.moves[0]!, cp: score(l) })).sort((a, b) => b.cp - a.cp || a.uci.localeCompare(b.uci));
  // A very short search may produce no usable PV. Play a legal mate-safe move rather than stale engine output.
  if (!ranked.length) {
    const choices = [...eligible];
    return { uci: choices[Math.floor(randomUnit(rng) * choices.length)]!, impl: 'STOCKFISH_LIMITED' };
  }
  const best = ranked[0]!;
  // Skill Level / UCI_Elo changes bestmove, while PV1 is still the objective best line. Keep the actual handicap.
  const weakened = ranked.find((candidate) => candidate.uci === analysis.bestMove && best.cp - candidate.cp <= policy.maxLossCp);
  let pick = weakened ?? best;
  if (randomUnit(rng) >= policy.bestChance) {
    const errors = ranked.filter((c) => best.cp - c.cp >= policy.minErrorCp && best.cp - c.cp <= policy.maxLossCp);
    if (errors.length) pick = errors[Math.floor(randomUnit(rng) * errors.length)]!;
    else {
      const modest = ranked.filter((c) => best.cp - c.cp > 0 && best.cp - c.cp <= policy.maxLossCp);
      if (modest.length) pick = modest[Math.floor(randomUnit(rng) * modest.length)]!;
    }
  }
  return { uci: pick.uci, impl: 'STOCKFISH_LIMITED', analysis };
}

/** Approximate 95% score interval against a stated anchor; this is evidence, not a certified Elo label. */
export function estimateBotStrength(anchorRating: number, results: readonly (0 | 0.5 | 1)[]): { estimate: number; lower: number; upper: number; games: number; score: number } | null {
  if (!results.length) return null;
  const n = results.length, p = results.reduce<number>((a, s) => a + s, 0) / n, z = 1.96;
  const center = (p + z * z / (2 * n)) / (1 + z * z / n);
  const half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n);
  const rating = (s: number) => Math.round(anchorRating + 400 * Math.log10(Math.max(0.001, Math.min(0.999, s)) / (1 - Math.max(0.001, Math.min(0.999, s)))));
  return { estimate: rating((p * n + 0.5) / (n + 1)), lower: rating(center - half), upper: rating(center + half), games: n, score: p };
}
