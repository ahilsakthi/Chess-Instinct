// tools/build_content.ts — packs ONLY content that passed tools/verify_content.ts into app/src/generated/content.json
// (BRD §3.10, FR-MID-08, M6 gate "content that has not passed verify_content.ts cannot be loaded").
//
// An item is packed when its verify report entry is PASS (or PASS_PENDING_TABLEBASE unless --strict) AND its content
// hash still matches the report (stale reports never leak edited content). Packed rows mirror BRD §4 tables:
// content_items, middlegame_exercises, tablebase_verified (from content/endgames/tablebase_results.json MATCH rows).
//
// Usage: node --experimental-strip-types tools/build_content.ts [--content content] [--report content/verify_report.json]
//        [--tablebase content/endgames/tablebase_results.json] [--out app/src/generated/content.json] [--strict]
//        [--min-solitaire N] [--min-depth N]
//
// --strict is the RELEASE gate (H-4, H-8). It exits non-zero (and writes nothing) when ANY of these holds:
//   * content/endgames/tablebase_results.json is missing, or has a PENDING or MISMATCH row;
//   * a position with a tablebase claim has no MATCH row (stale / partial results file);
//   * any content item was excluded (failed, stale or tablebase-pending) — a release must not silently drop content;
//   * fewer than --min-solitaire (default 1) GM_SOLITAIRE exercises were packed (FR-MID-02);
//   * the verification report ran at a depth below --min-depth (default 0 = not enforced; CI passes 24).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { playLine, positionFromFen, sideToMove } from './lib/chess.ts';
import { KIND_TO_CONTENT_TYPE, loadContent, type ContentItemDoc, type VerifiablePosition } from './lib/content.ts';
import { compileModelCheckpoints } from './lib/modelReplay.ts';
import type { ItemReport, VerifyReport } from './verify_content.ts';
import type { TbResultsFile } from './verify_endgames.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const SIGN_OFF = 'CLAUDE+ENGINE_VERIFIED';
const sourceApproved = (doc: ContentItemDoc): boolean => doc.needs_source_check !== true || typeof doc.source_checked_by === 'string';

/** Thrown by buildContent in strict mode; `violations` lists every reason the release gate refused. */
export class StrictBuildError extends Error {
  readonly violations: string[];
  constructor(violations: string[]) {
    const shown = violations.slice(0, 12);
    super(`build_content --strict refused to build (${violations.length} problem${violations.length === 1 ? '' : 's'}):\n  - ${shown.join('\n  - ')}${violations.length > shown.length ? `\n  … and ${violations.length - shown.length} more (see StrictBuildError.violations)` : ''}`);
    this.name = 'StrictBuildError';
    this.violations = violations;
  }
}

export interface ContentItemRow {
  id: string;
  content_type: string;
  title: string;
  body: Record<string, unknown>;
  source: string;
  license: string;
  provenance_notes: string | null;
  rights_reviewed: 0 | 1;
  quality_signed_off_by: string;
  published: 0 | 1;
}
export interface MiddlegameExerciseRow {
  id: string; pillar: string; structure_tag: string | null; eco_code: string | null; difficulty_rating: number;
  calc_depth_plies: number | null; fen: string; side_to_move: 'WHITE' | 'BLACK'; prophylaxis_prompt: string | null;
  prophylaxis_answer: string | null; solution_tree: Record<string, unknown>; strategic_explanation: string;
  content_item_id: string; source_metadata: Record<string, unknown>;
}
export interface TablebaseVerifiedRow { fen_normalized: string; wdl: number; dtz: number | null; best_moves: string[]; verified_at: string }
export interface GeneratedContent {
  schema: 'gmf-generated-content/1';
  generated_at: string;
  verification: { depth_requested: number; depth_min_reached: number | null; engine: string; tablebase_mode: string; report_generated_at: string; strict: boolean };
  counts: Record<string, number>;
  content_items: ContentItemRow[];
  middlegame_exercises: MiddlegameExerciseRow[];
  tablebase_verified: TablebaseVerifiedRow[];
  excluded: Array<{ id: string; reason: string }>;
}

const uciOf = (fen: string, moves: string[] | undefined) => (moves ? playLine(fen, moves).steps.map((s) => s.uci) : undefined);
const sanOf = (fen: string, moves: string[] | undefined) => (moves ? playLine(fen, moves).steps.map((s) => s.san) : undefined);

/** Adds canonical SAN + UCI next to every authored move list so the app never parses author SAN. */
function enrichPosition(p: VerifiablePosition, rep: ItemReport | undefined, tbMatch: Set<string>): Record<string, unknown> {
  const solveFen = p.prelude ? playLine(p.fen, p.prelude).finalFen : p.fen;
  const pr = rep?.positions.find((x) => x.id === p.id);
  return {
    ...p,
    solve_fen: solveFen,
    prelude_san: sanOf(p.fen, p.prelude), prelude_uci: uciOf(p.fen, p.prelude),
    best_move_san: p.best_move ? sanOf(solveFen, [p.best_move])![0] : undefined,
    best_move_uci: p.best_move ? uciOf(solveFen, [p.best_move])![0] : undefined,
    line_san: sanOf(solveFen, p.line), line_uci: uciOf(solveFen, p.line),
    accepted_moves_uci: p.accepted_moves?.map((m) => uciOf(solveFen, [m])![0]),
    wrong_moves_uci: p.wrong_moves?.map((m) => uciOf(solveFen, [m])![0]),
    engine_check: pr?.engine ? { depth: pr.engine.depth_reached, eval_cp_white: pr.engine.eval_cp_white ?? null } : undefined,
    result_verification: p.tablebase ? (tbMatch.has(`${p.id}`) || pr?.tablebase?.status === 'OK' ? 'TABLEBASE_VERIFIED' : 'ENGINE_VERIFIED_TABLEBASE_PENDING') : undefined,
  };
}

export function buildContent(o: { contentDir: string; reportPath: string; tablebasePath?: string; out: string; strict?: boolean; write?: boolean; minSolitaire?: number; minDepth?: number }): GeneratedContent {
  const { items, errors } = loadContent(o.contentDir);
  if (errors.length) throw new Error(`content load errors:\n${errors.join('\n')}`);
  if (!existsSync(o.reportPath)) throw new Error(`verify report not found: ${o.reportPath} — run tools/verify_content.ts first`);
  const report = JSON.parse(readFileSync(o.reportPath, 'utf8')) as VerifyReport;
  const byId = new Map(report.items.map((r) => [r.id, r]));
  const tb: TbResultsFile | null = o.tablebasePath && existsSync(o.tablebasePath) ? JSON.parse(readFileSync(o.tablebasePath, 'utf8')) as TbResultsFile : null;

  const out: GeneratedContent = {
    schema: 'gmf-generated-content/1', generated_at: new Date().toISOString(),
    verification: { depth_requested: report.depth_requested, depth_min_reached: report.depth_min_reached, engine: report.engine, tablebase_mode: report.tablebase_mode, report_generated_at: report.generated_at, strict: !!o.strict },
    counts: {}, content_items: [], middlegame_exercises: [], tablebase_verified: [], excluded: [],
  };
  const included = new Set<string>();
  const violations: string[] = [];
  const modelEligible = new Set(items.filter(({ doc, hash }) => {
    const checked = byId.get(doc.id);
    return checked?.hash === hash && checked.status === 'PASS' && sourceApproved(doc);
  }).map(({ doc }) => doc.id));
  const models = compileModelCheckpoints(o.contentDir, items.map(({ doc }) => doc), modelEligible);
  for (const it of items) {
    const doc = it.doc as ContentItemDoc;
    const r = byId.get(doc.id);
    let reason: string | null = null;
    if (!r) reason = 'NOT_IN_VERIFY_REPORT';
    else if (r.hash !== it.hash) reason = 'STALE_REPORT (item changed since verification)';
    else if (r.status === 'FAIL') reason = 'FAILED_VERIFICATION';
    else if (r.status === 'PASS_PENDING_TABLEBASE' && o.strict) reason = 'TABLEBASE_PENDING (strict)';
    if (reason) { out.excluded.push({ id: doc.id, reason }); continue; }
    included.add(doc.id);
    const tbMatch = new Set((tb?.results ?? []).filter((x) => x.item_id === doc.id && x.status === 'MATCH').map((x) => x.position_id));
    if (o.strict) for (const p of doc.positions ?? []) if (p.tablebase && !tbMatch.has(p.id)) violations.push(`${doc.id}/${p.id}: tablebase claim has no MATCH row in tablebase_results.json`);
    const { id, title, source, license, provenance_notes, kind, positions, ...rest } = doc;
    const body: Record<string, unknown> = {
      kind, ...rest,
      positions: positions.map((p) => enrichPosition(p, r, tbMatch)),
      ...(models.has(id) ? { model_checkpoint: models.get(id) } : {}),
      verification: { status: r!.status, signed_off_by: SIGN_OFF, depth: report.depth_requested, engine: report.engine, verified_at: report.generated_at, warnings: r!.warnings },
    };
    const rightsOk = sourceApproved(doc);
    out.content_items.push({
      id, content_type: KIND_TO_CONTENT_TYPE[kind], title, body, source, license, provenance_notes: provenance_notes ?? null,
      rights_reviewed: rightsOk ? 1 : 0, quality_signed_off_by: SIGN_OFF, published: rightsOk ? 1 : 0,
    });
    if (kind === 'MIDDLEGAME_EXERCISE') {
      const p = positions[0]!;
      const e = enrichPosition(p, r, tbMatch);
      const solveFen = e.solve_fen as string;
      out.middlegame_exercises.push({
        id, pillar: String(doc.pillar), structure_tag: (doc.structure_tag as string) ?? null, eco_code: (doc.eco_code as string) ?? null,
        difficulty_rating: doc.difficulty_rating as number,
        calc_depth_plies: (doc.calc_depth_plies as number | undefined) ?? ((p.prelude?.length ?? 0) + (p.line?.length ?? 1)),
        fen: p.fen, side_to_move: sideToMove(positionFromFen(p.fen)),
        prophylaxis_prompt: (doc.prophylaxis_prompt as string) ?? null, prophylaxis_answer: (doc.prophylaxis_answer as string) ?? null,
        solution_tree: {
          format: 'gmf-solution/1', start_fen: p.fen,
          announced_san: e.prelude_san ?? [], announced_uci: e.prelude_uci ?? [],
          solve_fen: solveFen, solver_side: sideToMove(positionFromFen(solveFen)),
          best_move_san: e.best_move_san, best_move_uci: e.best_move_uci,
          accepted_uci: [e.best_move_uci, ...((e.accepted_moves_uci as string[] | undefined) ?? [])],
          mainline_san: e.line_san ?? [e.best_move_san], mainline_uci: e.line_uci ?? [e.best_move_uci],
          wrong_uci: e.wrong_moves_uci ?? [], only_move: p.only_move === true,
        },
        strategic_explanation: String(doc.explanation), content_item_id: id,
        source_metadata: { source, license, verified_depth: report.depth_requested, imbalance: doc.imbalance ?? null },
      });
    }
  }
  for (const row of tb?.results ?? []) {
    if (row.status !== 'MATCH' || !included.has(row.item_id) || row.wdl === null || row.wdl === undefined) continue;
    if (out.tablebase_verified.some((x) => x.fen_normalized === row.fen_normalized)) continue;
    out.tablebase_verified.push({ fen_normalized: row.fen_normalized, wdl: row.wdl, dtz: row.dtz ?? null, best_moves: row.best_moves ?? [], verified_at: tb!.generated_at });
  }
  const count = (k: string) => out.content_items.filter((c) => (c.body.kind as string) === k).length;
  const solitaire = out.middlegame_exercises.filter((e) => e.pillar === 'GM_SOLITAIRE').length;
  out.counts = {
    gm_solitaire: solitaire,
    content_items: out.content_items.length, structure_playbooks: count('STRUCTURE_PLAYBOOK'), middlegame_exercises: out.middlegame_exercises.length,
    endgame_lessons: count('ENDGAME_LESSON'), opening_briefings: count('OPENING_BRIEFING'), tablebase_verified: out.tablebase_verified.length, excluded: out.excluded.length,
  };
  if (o.strict) {
    if (!tb) violations.push(`tablebase results file missing (${o.tablebasePath ?? 'no path given'}): run tools/verify_endgames.ts --require-tablebase`);
    for (const r of tb?.results ?? []) if (r.status !== 'MATCH') violations.push(`tablebase ${r.status}: ${r.item_id}/${r.position_id}${r.note ? ` (${r.note.replace(/\s*\(https?:[^)]*\)/g, '')})` : ''}`);
    for (const x of out.excluded) violations.push(`item excluded: ${x.id} — ${x.reason}`);
    const minSol = o.minSolitaire ?? 1;
    if (solitaire < minSol) violations.push(`GM_SOLITAIRE exercises: ${solitaire} < required ${minSol} (FR-MID-02)`);
    if (o.minDepth && report.depth_requested < o.minDepth) violations.push(`verification ran at depth ${report.depth_requested} < required ${o.minDepth}`);
    if (violations.length) throw new StrictBuildError(violations);
  }
  if (o.write !== false) { mkdirSync(dirname(o.out), { recursive: true }); writeFileSync(o.out, JSON.stringify(out, null, 1) + '\n'); }
  return out;
}

async function main() {
  const { parseArgs } = await import('./verify_content.ts');
  const a = parseArgs(process.argv.slice(2));
  const contentDir = resolve(String(a.content ?? join(REPO_ROOT, 'content')));
  const res = buildContent({
    contentDir,
    reportPath: resolve(String(a.report ?? join(contentDir, 'verify_report.json'))),
    tablebasePath: resolve(String(a.tablebase ?? join(contentDir, 'endgames/tablebase_results.json'))),
    out: resolve(String(a.out ?? join(REPO_ROOT, 'app/src/generated/content.json'))),
    strict: a.strict === true,
    minSolitaire: a['min-solitaire'] !== undefined ? Number(a['min-solitaire']) : undefined,
    minDepth: a['min-depth'] !== undefined ? Number(a['min-depth']) : undefined,
  });
  console.log(`build_content${a.strict === true ? ' --strict' : ''}: ${JSON.stringify(res.counts)}`);
  for (const x of res.excluded) console.log(`  excluded ${x.id}: ${x.reason}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
