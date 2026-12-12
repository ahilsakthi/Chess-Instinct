import type { ReviewView } from '../../ui/services';

export interface CriticalMoment { moveId: string; ply: number; san: string; swing: number; bestSan: string; reason: string }

/** Prefer stored analysis for all moves; older reviews may only carry detailed mistake records. */
export function criticalMoments(review: ReviewView): CriticalMoment[] {
  const judgments = new Set(review.autopsies.filter((a) => a.output.factSheet.is_near_equal).map((a) => a.moveId));
  for (const move of review.moves) if (move.isNearEqual) judgments.add(move.id);
  const recorded = review.moves.filter((m) => m.winProbDrop !== undefined).map((m) => ({ moveId: m.id, ply: m.ply, san: m.san,
    swing: m.winProbDrop ?? 0, bestSan: m.bestMoveSan ?? '', reason: m.reason ?? '' }));
  const source = recorded.length ? recorded : review.autopsies.map((a) => ({ moveId: a.moveId, ply: a.ply, san: a.san,
    swing: a.output.factSheet.win_prob_drop, bestSan: a.output.factSheet.best_move_san, reason: a.output.rendered.layer4_superior_plan }));
  return source.filter((m) => !judgments.has(m.moveId) && Number.isFinite(m.swing) && m.swing > 0).sort((a, b) => b.swing - a.swing || a.ply - b.ply).slice(0, 3);
}
