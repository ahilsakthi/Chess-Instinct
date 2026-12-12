// Root-Cause Backtracker (BRD §3.5, FR-COACH-08). Pure function over a game's per-move records.
// Deterministic: ΔW, PCI and structural flags from featureExtractor; output text from templates only.
import type { Color, MistakeTier } from '../shared/types';
import type { Db } from '../shared/platform';
import { STRUCTURAL_LAWS, positionFromFen, structuralFlags, type PositionalLaw } from './featureExtractor';
import { defaultLibrary, renderTemplate, rootCauseTemplate, verifySan, type TemplateLibrary } from './coachTemplates';

export interface MoveRecord {
  id: string;
  ply: number;
  side: Color;
  fenBefore: string;
  uci: string;
  san: string;
  /** ΔW of this move in percentage points (mover's perspective). */
  deltaW: number;
  /** Stored grade, including exact mate and tablebase overrides that may have only a small measured swing. */
  mistakeTier?: MistakeTier;
  /** Win probability (0..100) for the mover AFTER this move; used for the decisive-loss transition. */
  winProbAfter?: number | null;
  /** Win probability (0..100) for the mover BEFORE this move. */
  winProbBefore?: number | null;
  /** Position Complexity Index of the position this move was played in (0..100). */
  pci?: number | null;
  /** Structural flags; computed with featureExtractor.structuralFlags when omitted. */
  structuralFlags?: PositionalLaw[];
}

export interface RootCauseLink {
  rootMoveId: string;
  terminalMoveId: string;
  rootPly: number;
  terminalPly: number;
  /** Structural flags found on the root move. */
  flags: PositionalLaw[];
  /** Why the root move qualified: 'DELTA_W>=6' and/or 'PCI_SPIKE>=20'. */
  triggers: string[];
  /** Player moves inspected between root and terminal that showed a gradual slide (ΔW in [5, 21]). */
  slideMoveIds: string[];
}

export const BLUNDER_DW = 22;
export const DECISIVE_LOSS_W = 25;
export const LOOKBACK = 6;
const MIN_LOOKBACK = 3;

const flagsOf = (m: MoveRecord): PositionalLaw[] =>
  (m.structuralFlags ?? structuralFlags(m.fenBefore, m.uci)).filter((f) => STRUCTURAL_LAWS.includes(f));

/**
 * For every player move t graded Blunder or a Decisive Loss Transition (mover's W crosses
 * from >= 25 to < 25): consider the player's decisions three to six own turns earlier. Move k qualifies when it has
 * a structural degradation flag AND (ΔW_k >= 6 OR PCI spike >= 20, where spike = PCI of the next ply's
 * record minus PCI of k). The earliest qualifying root still available is linked to t. Each root
 * stores a single terminal, so earlier terminals take priority when candidate windows overlap.
 *
 * `moves` may contain both sides' moves; they are sorted by ply. Only `player` moves are terminals/roots.
 */
export function findRootCauses(moves: MoveRecord[], player: Color): RootCauseLink[] {
  const all = [...moves].sort((a, b) => a.ply - b.ply);
  const byPly = new Map(all.map((m) => [m.ply, m]));
  const mine = all.filter((m) => m.side === player);
  const links: RootCauseLink[] = [];
  const claimedRoots = new Set<string>();
  mine.forEach((t, ti) => {
    const blunder = t.mistakeTier === undefined ? t.deltaW >= BLUNDER_DW : t.mistakeTier === 'BLUNDER';
    const wb = t.winProbBefore, wa = t.winProbAfter;
    const transition = wb != null && wa != null && wb >= DECISIVE_LOSS_W && wa < DECISIVE_LOSS_W;
    if (!blunder && !transition) return;
    let root: { k: MoveRecord; flags: PositionalLaw[]; triggers: string[] } | null = null;
    const slide: string[] = [];
    for (let j = ti - 1; j >= Math.max(0, ti - LOOKBACK); j--) {
      const k = mine[j]!;
      if (k.deltaW >= 5 && k.deltaW <= 21) slide.push(k.id);
      if (ti - j < MIN_LOOKBACK || claimedRoots.has(k.id)) continue;
      const flags = flagsOf(k);
      if (!flags.length) continue;
      const triggers: string[] = [];
      if (k.deltaW >= 6) triggers.push('DELTA_W>=6');
      const next = byPly.get(k.ply + 1);
      if (k.pci != null && next?.pci != null && next.pci - k.pci >= 20) triggers.push('PCI_SPIKE>=20');
      if (triggers.length) root = { k, flags, triggers }; // keep walking: the earliest wins
    }
    if (root) {
      claimedRoots.add(root.k.id);
      links.push({
        rootMoveId: root.k.id, terminalMoveId: t.id, rootPly: root.k.ply, terminalPly: t.ply,
        flags: root.flags, triggers: root.triggers, slideMoveIds: slide,
      });
    }
  });
  return links;
}

/** Plain-language causal chain (template only; SAN verified against the two real game moves). */
export function renderRootCauseChain(link: RootCauseLink, moves: MoveRecord[], lib: TemplateLibrary = defaultLibrary()): { text: string; templateId: string } {
  const root = moves.find((m) => m.id === link.rootMoveId);
  const term = moves.find((m) => m.id === link.terminalMoveId);
  if (!root || !term) throw new Error('root-cause link refers to unknown moves');
  const tpl = rootCauseTemplate(link.flags[0] ?? null, lib);
  const text = renderTemplate(tpl.text, {
    root_move_number: positionFromFen(root.fenBefore).fullmoves,
    root_move_san: root.san,
    terminal_move_number: positionFromFen(term.fenBefore).fullmoves,
    terminal_move_san: term.san,
  });
  const v = verifySan(text, [root.san, term.san]);
  if (!v.ok) throw new Error(`root-cause template ${tpl.id} produced non-whitelisted SAN: ${v.violations.join(', ')}`);
  return { text, templateId: tpl.id };
}

/** Persists one link per root, keeping the earliest terminal across retries. */
export async function applyRootCauses(db: Db, links: RootCauseLink[]): Promise<void> {
  await db.transaction(async (db) => {
    for (const l of links) {
      await db.run(`UPDATE game_moves SET is_root_cause = 1, linked_terminal_move_id = ? WHERE id = ?
        AND (linked_terminal_move_id IS NULL OR
          (SELECT ply FROM game_moves AS current_terminal WHERE current_terminal.id = game_moves.linked_terminal_move_id)
          > (SELECT ply FROM game_moves WHERE id = ?))`, [l.terminalMoveId, l.rootMoveId, l.terminalMoveId]);
    }
  });
}
