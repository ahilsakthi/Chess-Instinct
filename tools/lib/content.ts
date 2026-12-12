// Content model for Claude-authored training content (BRD §3.10, FR-MID-08) and its loader.
// Advanced training item packs use the shape below. The beginner assets have separate runtime schemas.
//   { "schema": "gmf-content/1", "items": ContentItemDoc[] }
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { TbExpected } from './tablebase.ts';

export const CONTENT_SCHEMA = 'gmf-content/1';

export type ContentKind = 'STRUCTURE_PLAYBOOK' | 'MIDDLEGAME_EXERCISE' | 'ENDGAME_LESSON' | 'OPENING_BRIEFING';

/** Maps our authoring kinds onto content_items.content_type (BRD §4). */
export const KIND_TO_CONTENT_TYPE: Record<ContentKind, 'STRUCTURE_GUIDE' | 'ANNOTATION' | 'ENDGAME_LESSON'> = {
  STRUCTURE_PLAYBOOK: 'STRUCTURE_GUIDE',
  MIDDLEGAME_EXERCISE: 'ANNOTATION',
  ENDGAME_LESSON: 'ENDGAME_LESSON',
  OPENING_BRIEFING: 'ANNOTATION',
};

export const PILLARS = [
  'PROPHYLAXIS', 'PAWN_STRUCTURE', 'DYNAMIC_IMBALANCE', 'PIECE_IMPROVEMENT', 'ADVANTAGE_CONVERSION',
  'BLIND_VISUALISATION', 'ONLY_MOVE_GAUNTLET', 'GM_SOLITAIRE', 'CHAOS_IMBALANCE', 'WEEKLY_ASSESSMENT',
] as const;
export type Pillar = typeof PILLARS[number];

/** Licences allowed by §3.10 rule 6 (CC0 / public domain / own work). */
export const ALLOWED_LICENSES = ['CC0-1.0', 'PUBLIC-DOMAIN', 'OWN-WORK'] as const;

/** A position whose claims are machine-checked. All moves are SAN (UCI also accepted). */
export interface VerifiablePosition {
  id: string;
  fen: string;
  side_to_move: 'WHITE' | 'BLACK';
  /** Moves played from `fen` first (legality only), e.g. the announced tree in a blind-visualisation drill.
   *  All other claims below refer to the position AFTER the prelude. */
  prelude?: string[];
  /** The recommended move — engine top choice or within the near-equal band (ΔW < 3%). */
  best_move?: string;
  /** Recommended line from the (post-prelude) position; line[0] must equal best_move when both are given. */
  line?: string[];
  /** Which moves of `line` must pass engine agreement: the side to move's ('hero', default), every move ('all'), or only the first. */
  check_line_moves?: 'hero' | 'all' | 'first';
  /** Extra moves accepted as correct answers (each must also pass engine agreement). */
  accepted_moves?: string[];
  /** Illustrative side lines (legality only). */
  alternatives?: string[][];
  /** Moves the prose calls mistakes: must be legal AND at least an Inaccuracy (ΔW ≥ 7%) by the engine. */
  wrong_moves?: string[];
  /** Assessment of the (post-prelude) position with best play; key into content/eval_wording.json. */
  eval_claim?: string;
  /** Assessment after the whole `line`; key into content/eval_wording.json. */
  eval_after_line?: string;
  /** FR-MID-05: best_move must be engine PV1 and PV1 − PV2 ≥ 250 cp. */
  only_move?: boolean;
  /** ≤ 7-piece result claim from the side to move's perspective (checked against Syzygy). */
  tablebase?: { expected: TbExpected };
  /** Moves from the standard start position that reach `fen` (legality + FEN match; naming only, not a recommendation). */
  origin_line?: string[];
  /** Short caption for the board. */
  caption?: string;
}

export interface ContentItemDoc {
  id: string;
  kind: ContentKind;
  title: string;
  source: string;
  license: string;
  provenance_notes?: string;
  /** Must be true whenever the item attributes anything to a real historical game/player. */
  needs_source_check?: boolean;
  positions: VerifiablePosition[];
  [k: string]: unknown;
}

export interface LoadedItem {
  doc: ContentItemDoc;
  file: string; // path relative to content dir, forward slashes
  hash: string; // sha256 of canonical JSON of the item
}

export interface LoadResult { items: LoadedItem[]; errors: string[] }

/** Files under content/ that are not content items. */
const SKIP_FILES = new Set(['eval_wording.json', 'tablebase_results.json', 'verify_report.json']);
const SKIP_DIRS = new Set(['templates', 'packs', 'fixtures', '.reports']);
const BEGINNER_ASSETS = new Set(['learn/curriculum.json', 'learn/openings.json', 'learn/practice.json']);

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export function hashItem(doc: unknown): string {
  return createHash('sha256').update(canonicalJson(doc)).digest('hex');
}

function walk(dir: string, out: string[]): void {
  for (const e of readdirSync(dir).sort()) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) { if (!SKIP_DIRS.has(e) && !e.startsWith('.')) walk(p, out); }
    else if (e.endsWith('.json') && !SKIP_FILES.has(e) && !e.startsWith('_')) out.push(p);
  }
}

export function loadContent(contentDir: string): LoadResult {
  const errors: string[] = [];
  const items: LoadedItem[] = [];
  if (!existsSync(contentDir)) return { items, errors: [`content dir not found: ${contentDir}`] };
  const files: string[] = [];
  walk(contentDir, files);
  const seen = new Map<string, string>();
  for (const f of files) {
    const rel = relative(contentDir, f).split(sep).join('/');
    if (BEGINNER_ASSETS.has(rel)) continue;
    let j: { schema?: string; items?: unknown };
    try { j = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { errors.push(`${rel}: invalid JSON (${(e as Error).message})`); continue; }
    if (j.schema !== CONTENT_SCHEMA || !Array.isArray(j.items)) { errors.push(`${rel}: expected {"schema":"${CONTENT_SCHEMA}","items":[...]}`); continue; }
    for (const raw of j.items as ContentItemDoc[]) {
      const id = raw && typeof raw === 'object' ? raw.id : undefined;
      if (typeof id !== 'string' || !id) { errors.push(`${rel}: item without id`); continue; }
      if (seen.has(id)) { errors.push(`${rel}: duplicate item id "${id}" (also in ${seen.get(id)})`); continue; }
      seen.set(id, rel);
      items.push({ doc: raw, file: rel, hash: hashItem(raw) });
    }
  }
  return { items, errors };
}

// ------------------------------------------------------------------ eval wording table
export interface EvalBand { text: string; phrases: string[]; min_cp: number | null; max_cp: number | null }
export interface EvalWordingTable {
  version: number;
  status: string;
  perspective: 'WHITE';
  mate_cp: number;
  borderline_margin_cp: number;
  bands: Record<string, EvalBand>;
}

export function loadEvalWording(path: string): EvalWordingTable {
  const t = JSON.parse(readFileSync(path, 'utf8')) as EvalWordingTable;
  if (!t.bands || typeof t.bands !== 'object') throw new Error(`${path}: missing "bands"`);
  return t;
}

/** Inclusive band test on a White-perspective centipawn value. */
export function inBand(band: EvalBand, cpWhite: number): boolean {
  return (band.min_cp === null || cpWhite >= band.min_cp) && (band.max_cp === null || cpWhite <= band.max_cp);
}

/** Distance (cp) from the nearest finite band edge; Infinity when unbounded on both sides. */
export function distanceToEdge(band: EvalBand, cpWhite: number): number {
  const d: number[] = [];
  if (band.min_cp !== null) d.push(Math.abs(cpWhite - band.min_cp));
  if (band.max_cp !== null) d.push(Math.abs(cpWhite - band.max_cp));
  return d.length ? Math.min(...d) : Infinity;
}

// ------------------------------------------------------------------ prose scanning
/** All string values in an item except FENs, ids and move arrays. */
export function proseStrings(doc: unknown, path: string[] = []): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const MOVE_KEYS = new Set(['fen', 'id', 'prelude', 'best_move', 'line', 'accepted_moves', 'alternatives', 'wrong_moves',
    'origin_line', 'eval_claim', 'eval_after_line', 'expected', 'kind', 'license', 'source', 'side_to_move', 'check_line_moves',
    'structure_links', 'structure_tag', 'eco', 'eco_codes', 'eco_code', 'pillar', 'goal', 'player_side']);
  const visit = (v: unknown, p: string[]) => {
    if (typeof v === 'string') { out.push({ path: p.join('.'), text: v }); return; }
    if (Array.isArray(v)) { v.forEach((x, i) => visit(x, [...p, String(i)])); return; }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (!MOVE_KEYS.has(k)) visit(x, [...p, k]); }
  };
  visit(doc, path);
  return out;
}

/** SAN tokens that cannot be mistaken for square names: piece moves, captures, castling. */
export const PROSE_SAN_RE = /(?<![A-Za-z0-9])(?:[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x[a-h][1-8](?:=[QRBN])?|O-O-O|O-O)(?:[+#])?(?![A-Za-z0-9])/g;
