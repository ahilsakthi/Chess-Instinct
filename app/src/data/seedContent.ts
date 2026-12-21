// Content seeding (BRD §3.10, FR-MID-08, FR-END-01, FR-OPEN-02): loads the build-verified bundle produced by
// tools/build_content.ts (app/src/generated/content.json) into content_items, middlegame_exercises and
// tablebase_verified. Idempotent (upserts keyed by id / fen); runs on first launch, after restore and after
// "delete all data" (FR-DATA-03 empties the shipped tables too).
//
// Gate rules (M6 gate "content that has not passed verify_content.ts cannot be loaded"):
//  * an item is published only if build_content marked it published AND rights_reviewed = 1 AND it carries the
//    CLAUDE+ENGINE_VERIFIED sign-off AND its verification status is PASS / PASS_PENDING_TABLEBASE;
//  * middlegame exercises are loaded only when their content item is published;
//  * tablebase_verified receives ONLY rows that build_content took from a real tablebase MATCH. Endgame positions whose
//    tablebase check is still pending are never written there, so the curriculum labels them engine/literature-verified.
import type { Db, TimeSource } from '../shared/platform';
import { systemTime } from '../shared/platform';

export const CONTENT_SIGN_OFF = 'CLAUDE+ENGINE_VERIFIED';
const PUBLISHABLE_STATUS = new Set(['PASS', 'PASS_PENDING_TABLEBASE']);

export interface SeedContentItem {
  id: string; content_type: string; title: string; body: Record<string, unknown>; source: string; license: string;
  provenance_notes: string | null; rights_reviewed: number; quality_signed_off_by: string | null; published: number;
}
export interface SeedMiddlegameExercise {
  id: string; pillar: string; structure_tag: string | null; eco_code: string | null; difficulty_rating: number; calc_depth_plies: number | null;
  fen: string; side_to_move: string; prophylaxis_prompt: string | null; prophylaxis_answer: string | null;
  solution_tree: Record<string, unknown>; strategic_explanation: string; content_item_id: string | null; source_metadata: Record<string, unknown>;
}
export interface SeedTablebaseRow { fen_normalized: string; wdl: number; dtz: number | null; best_moves: string[]; verified_at: string }
export interface SeedBundle {
  schema: string; generated_at: string;
  content_items: SeedContentItem[]; middlegame_exercises: SeedMiddlegameExercise[]; tablebase_verified: SeedTablebaseRow[];
}

export interface SeedReport {
  generatedAt: string; skippedUnchanged: boolean;
  contentItems: number; published: number; unpublished: string[];
  middlegameExercises: number; tablebaseRows: number; briefingsAttached: number;
}

const SEED_EVENT = 'CONTENT_SEEDED';
type SeedSummary = Pick<SeedReport, 'generatedAt' | 'contentItems' | 'published' | 'unpublished'>;
declare const __SEED_SUMMARY__: SeedSummary;

export class TrainingContentLoadError extends Error {
  constructor() {
    super('Training could not load. Close Chess Boy and open it again. Your games are safe.');
  }
}

async function loadBundle(): Promise<SeedBundle> {
  try {
    return (await import('../generated/content.json')).default as unknown as SeedBundle;
  } catch {
    throw new TrainingContentLoadError();
  }
}

/** Vite embeds only the fields needed to check and report an unchanged install. */
export function summarizeSeed(bundle: SeedBundle): SeedSummary {
  const unpublished = bundle.content_items.filter(item => !isPublishable(item)).map(item => item.id);
  const contentItems = bundle.content_items.length;
  return { generatedAt: bundle.generated_at, contentItems, published: contentItems - unpublished.length, unpublished };
}

/** True when the item may be shown in the app (mirrors the content_items CHECK plus the verification gate). */
export function isPublishable(it: SeedContentItem): boolean {
  const status = (it.body?.verification as { status?: string } | undefined)?.status;
  return it.published === 1 && it.rights_reviewed === 1 && it.quality_signed_off_by === CONTENT_SIGN_OFF && !!status && PUBLISHABLE_STATUS.has(status);
}

/** "C84-C99" / "B14" → does `code` fall inside? */
export function ecoInSpec(code: string, spec: string): boolean {
  const c = code.trim().toUpperCase();
  const [lo, hi] = spec.toUpperCase().split('-').map((s) => s.trim());
  if (!lo) return false;
  if (!hi) return c === lo;
  return c[0] === lo[0] && c[0] === hi[0] && c >= lo && c <= hi;
}

const normFen = (fen: string) => fen.trim().split(/\s+/).slice(0, 4).join(' ');

/**
 * Seeds (or refreshes) shipped content. Skips the work when the same bundle was already seeded and the tables are
 * intact. Pass `force` to re-apply anyway.
 */
export async function seedContent(db: Db, opts: { bundle?: SeedBundle; time?: TimeSource; force?: boolean } = {}): Promise<SeedReport> {
  let bundle = opts.bundle;
  // Custom catalogues and non-Vite callers must use their own publication totals.
  const summary = !bundle && typeof __SEED_SUMMARY__ !== 'undefined'
    ? __SEED_SUMMARY__
    : summarizeSeed(bundle ??= await loadBundle());
  const time = opts.time ?? systemTime;
  const report: SeedReport = {
    ...summary, unpublished: [...summary.unpublished], skippedUnchanged: false,
    middlegameExercises: 0, tablebaseRows: 0, briefingsAttached: 0,
  };
  if (!opts.force) {
    const last = await db.get<{ detail: string | null; published: number; exercises: number; verified: number }>(
      `SELECT (SELECT detail FROM audit_log WHERE event = ? ORDER BY created_at DESC, rowid DESC LIMIT 1) AS detail,
              (SELECT COUNT(*) FROM content_items WHERE published = 1) AS published,
              (SELECT COUNT(*) FROM middlegame_exercises) AS exercises,
              (SELECT COUNT(*) FROM tablebase_verified) AS verified`, [SEED_EVENT]);
    let seededAt: string | null = null;
    try { seededAt = last?.detail ? (JSON.parse(last.detail) as { generatedAt?: string }).generatedAt ?? null : null; } catch { seededAt = null; }
    if (last && seededAt === summary.generatedAt && Number(last.published) === summary.published) {
      report.skippedUnchanged = true;
      report.middlegameExercises = Number(last.exercises);
      report.tablebaseRows = Number(last.verified);
      return report;
    }
  }
  bundle ??= await loadBundle();
  const publishedIds = new Set(bundle.content_items.filter(isPublishable).map((c) => c.id));
  await db.transaction(async (db) => {
    // Bound bridge payloads and stay below SQLite's older 999-parameter limit
    // even on the widest (14-column) exercise rows.
    const batchSize = 32;
    for (let i = 0; i < bundle.content_items.length; i += batchSize) {
      const items = bundle.content_items.slice(i, i + batchSize);
      await db.run(
        `INSERT INTO content_items (id, content_type, title, body, source, license, provenance_notes, rights_reviewed, quality_signed_off_by, published)
         VALUES ${items.map(() => '(?,?,?,?,?,?,?,?,?,?)').join(',')}
         ON CONFLICT(id) DO UPDATE SET content_type = excluded.content_type, title = excluded.title, body = excluded.body, source = excluded.source,
           license = excluded.license, provenance_notes = excluded.provenance_notes, rights_reviewed = excluded.rights_reviewed,
           quality_signed_off_by = excluded.quality_signed_off_by, published = excluded.published`,
        items.flatMap((it) => [it.id, it.content_type, it.title, JSON.stringify(it.body), it.source, it.license, it.provenance_notes ?? null,
          it.rights_reviewed === 1 ? 1 : 0, it.quality_signed_off_by ?? null, publishedIds.has(it.id) ? 1 : 0]));
    }
    for (let i = 0; i < bundle.middlegame_exercises.length; i += batchSize) {
      const exercises: SeedMiddlegameExercise[] = [];
      for (const ex of bundle.middlegame_exercises.slice(i, i + batchSize)) {
        if (ex.content_item_id && publishedIds.has(ex.content_item_id)) exercises.push(ex);
        else await db.run('DELETE FROM middlegame_exercises WHERE id = ? AND NOT EXISTS (SELECT 1 FROM middlegame_attempts WHERE exercise_id = ?)', [ex.id, ex.id]);
      }
      if (!exercises.length) continue;
      await db.run(
        `INSERT INTO middlegame_exercises (id, pillar, structure_tag, eco_code, difficulty_rating, calc_depth_plies, fen, side_to_move,
           prophylaxis_prompt, prophylaxis_answer, solution_tree, strategic_explanation, content_item_id, source_metadata)
         VALUES ${exercises.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}
         ON CONFLICT(id) DO UPDATE SET pillar = excluded.pillar, structure_tag = excluded.structure_tag, eco_code = excluded.eco_code,
           difficulty_rating = excluded.difficulty_rating, calc_depth_plies = excluded.calc_depth_plies, fen = excluded.fen,
           side_to_move = excluded.side_to_move, prophylaxis_prompt = excluded.prophylaxis_prompt, prophylaxis_answer = excluded.prophylaxis_answer,
           solution_tree = excluded.solution_tree, strategic_explanation = excluded.strategic_explanation, content_item_id = excluded.content_item_id,
           source_metadata = excluded.source_metadata`,
        exercises.flatMap((ex) => [ex.id, ex.pillar, ex.structure_tag, ex.eco_code, ex.difficulty_rating, ex.calc_depth_plies, ex.fen, ex.side_to_move,
          ex.prophylaxis_prompt, ex.prophylaxis_answer, JSON.stringify(ex.solution_tree), ex.strategic_explanation, ex.content_item_id,
          JSON.stringify(ex.source_metadata ?? {})]));
      report.middlegameExercises += exercises.length;
    }
    for (let i = 0; i < bundle.tablebase_verified.length; i += batchSize) {
      const verified = bundle.tablebase_verified.slice(i, i + batchSize);
      await db.run(
        `INSERT INTO tablebase_verified (fen_normalized, wdl, dtz, best_moves, verified_at) VALUES ${verified.map(() => '(?,?,?,?,?)').join(',')}
         ON CONFLICT(fen_normalized) DO UPDATE SET wdl = excluded.wdl, dtz = excluded.dtz, best_moves = excluded.best_moves, verified_at = excluded.verified_at`,
        verified.flatMap((tb) => [normFen(tb.fen_normalized), tb.wdl, tb.dtz, JSON.stringify(tb.best_moves ?? []), tb.verified_at]));
      report.tablebaseRows += verified.length;
    }
    await db.run('INSERT INTO audit_log (id, event, detail, created_at) VALUES (?, ?, ?, ?)',
      [`seed-${time.nowMs()}-${Math.random().toString(36).slice(2, 8)}`, SEED_EVENT,
        JSON.stringify({ generatedAt: bundle.generated_at, published: report.published, exercises: report.middlegameExercises, tablebase: report.tablebaseRows }), time.nowIso()]);
  });
  report.briefingsAttached = await attachOpeningBriefings(db);
  return report;
}

// ------------------------------------------------------------------------------------------------ opening briefings
interface BriefingBody {
  kind: string; opening_name?: string; eco_codes?: string[]; player_side?: 'WHITE' | 'BLACK';
  concept_briefing?: Record<string, unknown>; structure_links?: string[]; positions?: Array<{ fen: string; solve_fen?: string }>;
}

const DEFAULT_BRIEFING_KEYS = ['pawn_breaks', 'ideal_piece_squares', 'good_trades', 'bad_trades', 'opponent_threats'];

/** A node still carries the empty default briefing (never overwrite one the player or an earlier seed wrote). */
function isEmptyBriefing(json: string): boolean {
  try {
    const b = JSON.parse(json) as Record<string, unknown>;
    if (typeof b.summary === 'string' && b.summary) return false;
    if (typeof b.source_content_id === 'string') return false;
    return DEFAULT_BRIEFING_KEYS.every((k) => !Array.isArray(b[k]) || (b[k] as unknown[]).length === 0) && !b.king_safety && !b.target_endgame;
  } catch { return true; }
}

/** One plain sentence shown on the SRS "before you drill this line" card (FR-OPEN-02). */
export function briefingSummary(name: string, cb: Record<string, unknown>): string {
  const first = (k: string) => (Array.isArray(cb[k]) && typeof (cb[k] as unknown[])[0] === 'string' ? String((cb[k] as unknown[])[0]) : null);
  const parts = [`${name}.`];
  const brk = first('pawn_breaks'); if (brk) parts.push(`Key pawn break: ${brk}.`);
  const sq = first('ideal_piece_squares'); if (sq) parts.push(`Piece placement: ${sq}.`);
  const th = first('opponent_threats'); if (th) parts.push(`Watch out for: ${th}.`);
  if (typeof cb.king_safety === 'string' && cb.king_safety) parts.push(String(cb.king_safety));
  return parts.join(' ');
}

/**
 * Attaches published opening briefings to repertoire nodes (FR-OPEN-02): a player-move node whose position matches a
 * briefing position (by FEN), otherwise the shallowest player-move node in a repertoire of the briefing's side whose
 * ECO code falls inside the briefing's ECO range. Nodes that already have a briefing are left alone. Idempotent.
 */
export async function attachOpeningBriefings(db: Db): Promise<number> {
  const rows = await db.all<{ id: string; body: string }>("SELECT id, body FROM content_items WHERE published = 1 AND content_type = 'ANNOTATION'");
  const briefings = rows.map((r) => ({ id: r.id, body: JSON.parse(r.body) as BriefingBody })).filter((b) => b.body.kind === 'OPENING_BRIEFING' && b.body.concept_briefing);
  if (!briefings.length) return 0;
  const nodes = await db.all<{ id: string; repertoire_id: string; fen_before: string; eco_code: string | null; ply: number; concept_briefing: string; color: 'WHITE' | 'BLACK' }>(
    `SELECT n.id, n.repertoire_id, n.fen_before, n.eco_code, n.ply, n.concept_briefing, r.color FROM repertoire_nodes n
     JOIN repertoires r ON r.id = n.repertoire_id WHERE n.is_player_move = 1 ORDER BY n.ply, n.rowid`);
  let attached = 0;
  const done = new Set<string>();
  const write = async (nodeId: string, b: { id: string; body: BriefingBody }) => {
    const cb = { ...b.body.concept_briefing!, summary: briefingSummary(b.body.opening_name ?? 'This opening', b.body.concept_briefing!), source_content_id: b.id,
      structure_links: b.body.structure_links ?? [] };
    await db.run('UPDATE repertoire_nodes SET concept_briefing = ? WHERE id = ?', [JSON.stringify(cb), nodeId]);
    done.add(nodeId);
    attached++;
  };
  // Parse each existing briefing once, even with many published lessons.
  // Keep occupied nodes in the ECO scan so the shallowest match still wins.
  const empty = new Set(nodes.filter(n => isEmptyBriefing(n.concept_briefing)).map(n => n.id));
  if (!empty.size) return 0;
  const positions = nodes.filter(n => empty.has(n.id)).map(n => ({ node: n, fen: normFen(n.fen_before) }));
  // 1. exact position match
  for (const b of briefings) {
    const fens = new Set((b.body.positions ?? []).flatMap((p) => [p.fen, p.solve_fen ?? p.fen]).map(normFen));
    for (const {node: n, fen} of positions) {
      if (done.has(n.id)) continue;
      if (b.body.player_side && n.color !== b.body.player_side) continue;
      if (fens.has(fen)) await write(n.id, b);
    }
  }
  // 2. ECO range: shallowest matching player node per repertoire, if that repertoire has no briefing from this item yet
  for (const b of briefings) {
    const specs = b.body.eco_codes ?? [];
    const seenRep = new Set<string>();
    for (const n of nodes) {
      if (!n.eco_code || seenRep.has(n.repertoire_id)) continue;
      if (b.body.player_side && n.color !== b.body.player_side) continue;
      if (!specs.some((s) => ecoInSpec(n.eco_code!, s))) continue;
      seenRep.add(n.repertoire_id);
      if (!done.has(n.id) && empty.has(n.id)) await write(n.id, b);
    }
  }
  return attached;
}
