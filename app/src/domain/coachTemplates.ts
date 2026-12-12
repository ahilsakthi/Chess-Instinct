// Deterministic 4-layer template renderer + post-render SAN legality guardrail (BRD §3.4 steps 3–4).
// No LLM, no generative text: every sentence comes from a curated template in content/templates/,
// and every move token in the output must come from the CoachingFactSheet whitelist.
import tacticalFile from '../../../content/templates/tactical.json';
import positionalFile from '../../../content/templates/positional.json';
import judgmentFile from '../../../content/templates/judgment.json';
import genericFile from '../../../content/templates/generic.json';
import rootCauseFile from '../../../content/templates/rootcause.json';
import { parseUci } from 'chessops';
import type { CoachingFactSheet, MistakeTier, Phase, RenderedAutopsy } from '../shared/types';
import type { Db, IdSource } from '../shared/platform';
import { cryptoIds } from '../shared/platform';
import { POSITIONAL_LAWS, TACTICAL_MOTIFS } from './featureExtractor';

export type LayerNo = 1 | 2 | 3 | 4;
export const LAYERS: readonly LayerNo[] = [1, 2, 3, 4];

/** Pseudo-codes: NONE = no motif/law detected (normal template); GENERIC = per-layer fallback. */
export const CODE_NONE = 'NONE';
export const CODE_GENERIC = 'GENERIC';
export const CODE_ANY = '*';

export interface CoachTemplate {
  id: string;
  version: number;
  source: string;
  license: string;
  layer: LayerNo | 'ROOT_CAUSE';
  code: string;
  tier: MistakeTier | '*';
  phase: Phase | '*';
  judgment?: boolean;
  text: string;
}
export interface TemplateFile { id: string; version: number; source: string; license: string; templates: CoachTemplate[]; }
export interface TemplateLibrary { templates: CoachTemplate[]; byId: Map<string, CoachTemplate>; }

/** Placeholders a 4-layer template may use (all derived from the CoachingFactSheet). */
export const LAYER_PLACEHOLDERS = [
  'played_move_san', 'best_move_san', 'refutation_line', 'refutation_first_san', 'best_line', 'alternatives',
  'threat_move_san', 'threat_square', 'win_prob_drop', 'tier_label', 'phase_label', 'played_is_best',
] as const;
/** Placeholders a root-cause template may use (all from game_moves records). */
export const ROOT_CAUSE_PLACEHOLDERS = ['root_move_number', 'root_move_san', 'terminal_move_number', 'terminal_move_san'] as const;

const ALLOWED_LICENSES = new Set(['GPL-3.0-or-later', 'CC0-1.0']);

// ------------------------------------------------------------------ tiny {{placeholder}} renderer
export type TemplateVars = Record<string, string | boolean | number | undefined>;
const truthy = (v: unknown) => v !== undefined && v !== null && v !== false && v !== '' && v !== 0;

/**
 * Mustache-like subset: {{name}} inserts a value; {{#name}}...{{/name}} renders its body when the value is
 * non-empty/true; {{^name}}...{{/name}} renders when empty/false. Sections may nest if names differ.
 */
export function renderTemplate(text: string, vars: TemplateVars): string {
  let out = text;
  const SECTION = /\{\{([#^])(\w+)\}\}([\s\S]*?)\{\{\/\2\}\}/g;
  for (let guard = 0; guard < 20 && SECTION.test(out); guard++) {
    SECTION.lastIndex = 0;
    out = out.replace(SECTION, (_m, kind: string, name: string, body: string) => ((kind === '#') === truthy(vars[name]) ? body : ''));
  }
  out = out.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const v = vars[name];
    return v === undefined || typeof v === 'boolean' ? '' : String(v);
  });
  return out.replace(/[ \t]{2,}/g, ' ').replace(/ ([.,;:])/g, '$1').trim();
}

/** Every placeholder name used in a template text (values and sections). */
export function placeholdersIn(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\{[#^/]?(\w+)\}\}/g)].map((m) => m[1]!))];
}

// ------------------------------------------------------------------ SAN guardrail
/**
 * M-1: a token is "move-like" if chessops can parse it as UCI (e2e4, g1f3, e7e8q, N@f3) or it has SAN shape
 * (castling in any spelling, piece moves, pawn captures, bare squares/pawn pushes, promotions with or without '='),
 * AFTER normalising case, figurines (♘ -> N), the multiplication sign (N×f7 -> Nxf7), Unicode dashes, fullwidth forms
 * and zero-width characters. SAN has no position-free parser in chessops, so the SAN shape below mirrors the
 * grammar chessops' parseSan accepts (it is applied case-insensitively, so nf3, qxh7, o-o-o and e8=n are caught).
 * Tokens are delimited by anything outside [A-Za-z0-9=+#@-], so ordinary English words (no rank digit) never match.
 */
const FIGURINES: Record<string, string> = {
  '♔': 'K', '♕': 'Q', '♖': 'R', '♗': 'B', '♘': 'N', '♚': 'K', '♛': 'Q', '♜': 'R', '♝': 'B', '♞': 'N', '♙': '', '♟': '',
};
const SAN_SHAPES: RegExp[] = [
  /^[Oo0]-[Oo0](?:-[Oo0])?$/,                                    // castling (O-O, o-o-o, 0-0-0)
  /^[Oo]{2,3}$/,                                                  // castling without hyphens (OO, OOO)
  /^[KQRBN](?:[a-h][1-8]?|[1-8])?x?[a-h][1-8]$/i,                // piece move (Nf3, Raxd1, Qh4, R1e2)
  /^[KQRBN]?[a-h][1-8]x[a-h][1-8](?:=?[QRBN])?$/i,               // long-algebraic capture (e2xe4, Ng1xf3)
  /^[a-h]x[a-h][1-8](?:=?[QRBN])?$/i,                            // pawn capture (exd5, exd8=Q)
  /^[a-h][1-8](?:=?[QRBN])?$/i,                                  // pawn push / bare square / promotion (e4, e8=Q, e8n)
];

/** Letters of other alphabets that read as a Latin letter (L5 audit): "е4" with a Cyrillic е must count as the square e4. */
const CONFUSABLES: Record<string, string> = {
  'а': 'a', 'с': 'c', 'е': 'e', 'о': 'o', 'р': 'p', 'х': 'x', 'у': 'y', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd', 'ԛ': 'q',
  'А': 'A', 'В': 'B', 'С': 'C', 'Е': 'E', 'Н': 'H', 'К': 'K', 'М': 'M', 'О': 'O', 'Р': 'P', 'Т': 'T', 'Х': 'X', 'Ѕ': 'S', 'І': 'I', 'Ј': 'J', 'Ԛ': 'Q',
  'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X',
  'ο': 'o', 'ɑ': 'a', 'ɡ': 'g', 'ʙ': 'B', 'ᴀ': 'A', 'ᴄ': 'C', 'ᴅ': 'D', 'ᴇ': 'E', 'ᴋ': 'K', 'ɴ': 'N', 'ʀ': 'R', 'ꓚ': 'C', 'ꓖ': 'G', 'ꓒ': 'D', 'ꓰ': 'E',
};
/** ASCII value of a decimal digit written in another script (Arabic-Indic, Devanagari, Bengali...): NFKC only folds the fullwidth and math forms. */
function asciiDigit(c: string): string {
  let cp = c.codePointAt(0)!;
  const at = cp;
  while (/^\p{Nd}$/u.test(String.fromCodePoint(cp - 1))) cp -= 1; // start of this run of decimal digits (each script block is a run of 10)
  return String((at - cp) % 10);
}
function normalizeForGuard(text: string): string {
  return text.normalize('NFKC').normalize('NFD').replace(/\p{M}+/gu, '') // combining marks (e + U+0301 + 4) never hide a square
    .replace(/[­​-‏‪-‮⁠⁦-⁩﻿︀-️]|[\u{E0000}-\u{E007F}]/gu, '') // invisibles: zero-width, bidi controls, variation selectors, Unicode tag characters
    .replace(/[^\x00-\x7f]/g, (c) => (/^\p{Nd}$/u.test(c) ? asciiDigit(c) : c)) // Arabic-Indic / Devanagari / ... digits next to a file letter
    .replace(/[^\x00-\x7f]/g, (c) => CONFUSABLES[c] ?? c)
    .replace(/[♔♕♖♗♘♙♚♛♜♝♞♟]/g, (c) => ` ${FIGURINES[c] ?? ''}`)
    .replace(/[×✕✖⨯]/g, 'x')
    .replace(/[‐-―−]/g, '-')
    // A piece letter, file and rank split by spaces or hyphens is still one move ("N f 3", "N-f3", "Q h-5"); so is "e-4".
    .replace(/(?<![A-Za-z0-9])([KQRBN])[ \t\u00a0-]*([a-h])[ \t\u00a0-]*([1-8])(?![A-Za-z0-9])/g,
      (match: string, piece: string, file: string, rank: string, offset: number, source: string) =>
        /\bplan\s+$/i.test(source.slice(0, offset)) && /^B\s+[a-h][1-8]$/.test(match) ? match : `${piece}${file}${rank}`)
    // Castling split by spaces (a bare hyphen is the normal spelling and is left alone) ("O O", "O - O - O", "0 - 0", "o -o"): written back as the bare "OO" / "OOO", which the SAN
    // shapes reject and which never equals a whitelisted "O-O" (like the unsplit "OO", a split spelling is never the whitelisted move).
    .replace(/(?<![A-Za-z0-9])([Oo0])(?:[ \t\u00a0]+-?[ \t\u00a0]*|-[ \t\u00a0]+)([Oo0])(?:(?:[ \t\u00a0]+-?[ \t\u00a0]*|-[ \t\u00a0]+)([Oo0]))?(?![A-Za-z0-9])/g,
      (_m, a: string, b: string, c?: string) => 'O'.repeat(c ? 3 : 2))
    // A pawn square split by ONE separator ("e-4", "e_4", "e.4", "e/4", "e 4"). The article "a 4-move" is prose, so the file letter a is
    // only joined across a non-space separator.
    .replace(/(?<![A-Za-z0-9])([a-h])([_./-])([1-8])(?![A-Za-z0-9])/g, '$1$3')
    .replace(/(?<![A-Za-z0-9])([b-h])[ \t\u00a0]([1-8])(?![A-Za-z0-9])/g, '$1$2');
}

function isMoveLike(core: string): boolean {
  if (/^[a-h][1-8][a-h][1-8][qrbnk]?$/i.test(core) || /^[qrbnk]@[a-h][1-8]$/i.test(core)) return true;
  if (parseUci(core.toLowerCase())) return true;
  return SAN_SHAPES.some((re) => re.test(core));
}

/** Every move-like token of `text` (SAN, UCI, figurine, any case), normalised for spelling, suffixes kept. */
export function extractSanTokens(text: string): string[] {
  const out: string[] = [];
  const norm = normalizeForGuard(text);
  // A run that mixes a letter outside ASCII (no Latin lookalike) with a rank digit is a disguised square: always a violation.
  for (const m of norm.match(/[\p{L}\p{N}=+#@-]+/gu) ?? []) if (/[^\x00-\x7f]/.test(m) && /[1-8]/.test(m)) out.push(m);
  for (const raw of norm.match(/[A-Za-z0-9][A-Za-z0-9=+#@-]*/g) ?? []) {
    const tok = raw.replace(/[-=@]+$/, '');
    const core = tok.replace(/[+#]+$/, '');
    if (SAN_SHAPES[0]!.test(core)) { out.push(tok); continue; }
    // Hyphenated runs (e2-e4, Ng1-f3) are examined piece by piece.
    for (const part of core.includes('-') ? core.split('-').filter(Boolean) : [core]) {
      if (isMoveLike(part)) out.push(core.includes('-') ? part : tok);
    }
  }
  return out;
}
const sanCore = (s: string) => s.replace(/[+#!?]+$/, '');

/**
 * Verifies every move-like token in `text` is in the whitelist (compared without check/mate suffixes, spelling
 * normalised only for figurines and ×, never for case: `nf3` is not `Nf3`). UCI is never whitelisted.
 * Bare square tokens (e.g. "f7") are additionally accepted if listed in `squares` (fact-sheet squares such as
 * the threat target) — a square name and a pawn move are lexically identical in SAN.
 */
export function verifySan(text: string, whitelist: Iterable<string>, squares: Iterable<string> = []): { ok: boolean; violations: string[] } {
  const allowed = new Set([...whitelist].map(sanCore));
  const sqs = new Set(squares);
  const violations = extractSanTokens(text).filter((t) => {
    const core = sanCore(t);
    if (allowed.has(core)) return false;
    if (/^[a-h][1-8]$/.test(core) && sqs.has(core)) return false;
    return true;
  });
  return { ok: violations.length === 0, violations };
}

/** Whitelisted SAN set of a fact sheet (BRD §3.4 step 4). */
export function sanWhitelist(fs: CoachingFactSheet): Set<string> {
  const s = new Set<string>([...fs.refutation_line_san, ...fs.best_line_san, ...fs.alternative_moves_san, fs.played_move_san, fs.best_move_san]);
  if (fs.opponent_threat_before_move) s.add(fs.opponent_threat_before_move.san);
  s.delete('');
  return s;
}
/** Squares that may appear as plain square names in coaching text. */
export function squareAllowlist(fs: CoachingFactSheet): string[] {
  return [...fs.highlighted_squares, ...(fs.opponent_threat_before_move ? [fs.opponent_threat_before_move.target_square] : [])];
}

// ------------------------------------------------------------------ library
function validateTemplate(t: CoachTemplate, fileId: string): void {
  const where = `${fileId}/${t.id}`;
  if (!t.id || typeof t.version !== 'number' || !t.text) throw new Error(`template ${where}: id, version and text are required`);
  if (t.source !== 'Claude original' && !t.source) throw new Error(`template ${where}: source required`);
  if (!ALLOWED_LICENSES.has(t.license)) throw new Error(`template ${where}: licence ${t.license} not allowed`);
  const allowed: readonly string[] = t.layer === 'ROOT_CAUSE' ? ROOT_CAUSE_PLACEHOLDERS : LAYER_PLACEHOLDERS;
  for (const p of placeholdersIn(t.text)) if (!allowed.includes(p)) throw new Error(`template ${where}: unknown placeholder {{${p}}}`);
  const literal = t.text.replace(/\{\{[^}]*\}\}/g, ' ');
  const sans = extractSanTokens(literal);
  if (sans.length) throw new Error(`template ${where}: literal chess moves are not allowed (${sans.join(', ')})`);
}

/** Builds and validates a library. Throws on duplicate ids, bad licence, unknown placeholders, literal moves, missing generics. */
export function loadLibrary(files: TemplateFile[]): TemplateLibrary {
  const byId = new Map<string, CoachTemplate>();
  const templates: CoachTemplate[] = [];
  for (const f of files) {
    if (!ALLOWED_LICENSES.has(f.license) || !f.source) throw new Error(`template file ${f.id}: source/licence missing`);
    for (const t of f.templates) {
      validateTemplate(t, f.id);
      if (byId.has(t.id)) throw new Error(`duplicate template id ${t.id}`);
      byId.set(t.id, t);
      templates.push(t);
    }
  }
  for (const layer of LAYERS) {
    if (!templates.some((t) => t.layer === layer && t.code === CODE_GENERIC && !t.judgment)) throw new Error(`missing generic fallback for layer ${layer}`);
  }
  return { templates, byId };
}

export const BUNDLED_TEMPLATE_FILES: TemplateFile[] = [tacticalFile, positionalFile, judgmentFile, genericFile, rootCauseFile] as unknown as TemplateFile[];
let defaultLib: TemplateLibrary | null = null;
export function defaultLibrary(): TemplateLibrary { return (defaultLib ??= loadLibrary(BUNDLED_TEMPLATE_FILES)); }

/** For each motif/law, the layers that have at least one (non-judgment) template. */
export function templateCoverage(lib: TemplateLibrary = defaultLibrary()): Record<string, LayerNo[]> {
  const out: Record<string, LayerNo[]> = {};
  for (const code of [...TACTICAL_MOTIFS, ...POSITIONAL_LAWS]) {
    out[code] = LAYERS.filter((l) => lib.templates.some((t) => t.layer === l && t.code === code && !t.judgment));
  }
  return out;
}

// ------------------------------------------------------------------ rendering
const TIER_LABEL: Record<MistakeTier, string> = {
  BEST: 'a top move', GOOD: 'a reasonable move', INACCURACY: 'an inaccuracy (a small slip)',
  MISTAKE: 'a mistake', BLUNDER: 'a blunder (a serious error)',
};

/** Template variables, every one taken from the fact sheet. */
export function factSheetVars(fs: CoachingFactSheet): TemplateVars {
  return {
    played_move_san: fs.played_move_san,
    best_move_san: fs.best_move_san,
    refutation_line: fs.refutation_line_san.join(' '),
    refutation_first_san: fs.refutation_line_san[0] ?? '',
    best_line: fs.best_line_san.join(' '),
    alternatives: fs.alternative_moves_san.join(' or '),
    threat_move_san: fs.opponent_threat_before_move?.san ?? '',
    threat_square: fs.opponent_threat_before_move?.target_square ?? '',
    win_prob_drop: (Math.round(fs.win_prob_drop * 10) / 10).toFixed(1),
    tier_label: TIER_LABEL[fs.error_tier],
    phase_label: fs.phase.toLowerCase(),
    played_is_best: fs.played_move_san === fs.best_move_san,
  };
}

export type TemplateEventKind = 'TEMPLATE_GAP' | 'TEMPLATE_VIOLATION';
export interface TemplateEvent { event: TemplateEventKind; template_id: string | null; note: string; fact_sheet: CoachingFactSheet; }

/** Fallback chain for one code: (tier,phase) → (tier,*) → (*,phase) → (*,*). */
function pick(lib: TemplateLibrary, layer: LayerNo, code: string, tier: MistakeTier, phase: Phase, judgment: boolean): CoachTemplate | undefined {
  const pool = lib.templates.filter((t) => t.layer === layer && !!t.judgment === judgment && t.code === code);
  const order: Array<[string, string]> = [[tier, phase], [tier, '*'], ['*', phase], ['*', '*']];
  for (const [ti, ph] of order) {
    const hit = pool.find((t) => t.tier === ti && t.phase === ph);
    if (hit) return hit;
  }
  return undefined;
}

/** Code priority per layer: L1 tactics first, L2 laws first, L3/L4 primary (tactic-first) code. */
function codesFor(layer: LayerNo, fs: CoachingFactSheet): string[] {
  const m = fs.tactical_motifs_allowed, l = fs.positional_laws_broken;
  return layer === 2 ? [...l, ...m] : [...m, ...l];
}

const FINAL_SAFE_TEXT = 'Compare your move with the engine line.';

export interface RenderOptions { library?: TemplateLibrary; onEvent?: (e: TemplateEvent) => void; }

/** Renders all 4 layers and returns the autopsy plus template QA events (gaps, violations). */
export function renderAutopsy(fs: CoachingFactSheet, opts: RenderOptions = {}): { rendered: RenderedAutopsy; events: TemplateEvent[] } {
  const lib = opts.library ?? defaultLibrary();
  const events: TemplateEvent[] = [];
  const emit = (e: Omit<TemplateEvent, 'fact_sheet'>) => { const ev = { ...e, fact_sheet: fs }; events.push(ev); opts.onEvent?.(ev); };
  const vars = factSheetVars(fs);
  const whitelist = sanWhitelist(fs);
  const squares = squareAllowlist(fs);
  const texts: string[] = [];
  const ids: string[] = [];
  let usedGeneric = false;

  for (const layer of LAYERS) {
    let chosen: CoachTemplate | undefined;
    if (fs.is_near_equal) {
      chosen = pick(lib, layer, CODE_ANY, fs.error_tier, fs.phase, true);
      if (!chosen) emit({ event: 'TEMPLATE_GAP', template_id: null, note: `layer ${layer}: no judgment-call template` });
    } else {
      const codes = codesFor(layer, fs);
      for (const code of codes) {
        const t = pick(lib, layer, code, fs.error_tier, fs.phase, false);
        if (!t) emit({ event: 'TEMPLATE_GAP', template_id: null, note: `layer ${layer}: no template for ${code} (${fs.error_tier}, ${fs.phase})` });
        else { chosen = t; break; }
      }
      if (!codes.length) {
        chosen = pick(lib, layer, CODE_NONE, fs.error_tier, fs.phase, false);
        if (!chosen) emit({ event: 'TEMPLATE_GAP', template_id: null, note: `layer ${layer}: no ${CODE_NONE} template` });
      }
    }
    let text = chosen ? renderTemplate(chosen.text, vars) : '';
    if (chosen) {
      const v = verifySan(text, whitelist, squares);
      if (!v.ok) {
        emit({ event: 'TEMPLATE_VIOLATION', template_id: chosen.id, note: `layer ${layer}: non-whitelisted SAN ${v.violations.join(', ')}` });
        chosen = undefined;
      }
    }
    if (!chosen) {
      chosen = pick(lib, layer, CODE_GENERIC, fs.error_tier, fs.phase, false)!;
      text = renderTemplate(chosen.text, vars);
      usedGeneric = true;
      const v = verifySan(text, whitelist, squares);
      if (!v.ok) {
        emit({ event: 'TEMPLATE_VIOLATION', template_id: chosen.id, note: `generic layer ${layer}: ${v.violations.join(', ')}` });
        text = FINAL_SAFE_TEXT;
      }
    }
    texts.push(text);
    ids.push(chosen.id);
  }
  return {
    rendered: {
      layer1_tactical_refutation: texts[0]!,
      layer2_positional_cause: texts[1]!,
      layer3_missed_prophylaxis: texts[2]!,
      layer4_superior_plan: texts[3]!,
      template_ids: ids,
      generation_source: usedGeneric ? 'GENERIC_FALLBACK_TEMPLATE' : 'DETERMINISTIC_TEMPLATE',
    },
    events,
  };
}

/** render(factSheet) → RenderedAutopsy. Use `onEvent` (or renderAutopsy) to collect QA events. */
export function render(fs: CoachingFactSheet, opts: RenderOptions = {}): RenderedAutopsy {
  return renderAutopsy(fs, opts).rendered;
}

/** Writes template QA events to `template_events` (BRD §4). */
export async function persistTemplateEvents(db: Db, events: TemplateEvent[], ids: IdSource = cryptoIds): Promise<void> {
  if (!events.length) return;
  await db.transaction(async (db) => {
    for (const e of events) {
      await db.run(
        'INSERT INTO template_events (id, event, note, template_id, fact_sheet) VALUES (?, ?, ?, ?, ?)',
        [ids.newId(), e.event, e.note, e.template_id, JSON.stringify(e.fact_sheet)],
      );
    }
  });
}

/** Root-cause chain template for a structural law (falls back to the generic root-cause template). */
export function rootCauseTemplate(code: string | null, lib: TemplateLibrary = defaultLibrary()): CoachTemplate {
  const pool = lib.templates.filter((t) => t.layer === 'ROOT_CAUSE');
  const t = (code && pool.find((x) => x.code === code)) || pool.find((x) => x.code === CODE_GENERIC);
  if (!t) throw new Error('missing generic root-cause template');
  return t;
}
