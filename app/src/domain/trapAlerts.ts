// Trap & anti-theory alerts (FR-OPEN-07) and line -> model-game links (FR-OPEN-03).
//
// Data sources (BRD §4 gives the `repertoire_nodes.trap_alerts` / `linked_model_game_ids` columns but no feed for them):
//   * trap_alerts: whatever the player (or a later content feed) wrote into the column, plus
//   * the shipped opening briefing attached to the node (concept_briefing.opponent_threats): what the opponent is
//     threatening in this line, which is exactly the "natural-looking move that walks into something" warning.
//   * model games: shipped GM Solitaire games (content_items MODEL_GAME) whose ECO code falls in the node's ECO code or in
//     the ECO range of the briefing attached to the node.
// Pure reads. Nothing is generated: every sentence is shipped content (D-02, no generated text).
import type { Db } from '../shared/platform';
import type { Color } from '../shared/types';
import { ecoInSpec } from '../data/seedContent';
import { fullMoveNumberAtPly, STANDARD_START_FEN } from './startPosition';

export interface TrapAlertRow {
  nodeId: string; arsenalId: string; arsenalName: string; moveNumber: number; san: string; fen: string; playerColor: Color;
  alerts: string[]; source: 'REPERTOIRE_NOTE' | 'BRIEFING';
}
export interface ModelGameRow { exerciseId: string; title: string; gameTitle: string | null; moveNumber: number | null; ecoCode: string | null }

interface NodeRow { id: string; repertoire_id: string; name: string; color: Color; ply: number; san: string; fen_before: string; trap_alerts: string; concept_briefing: string }

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((x) => (typeof x === 'string' && x.trim() ? [x.trim()] : x && typeof x === 'object' && typeof (x as { text?: unknown }).text === 'string' ? [String((x as { text: string }).text).trim()] : [])) : []);
const parse = (s: string): unknown => { try { return JSON.parse(s); } catch { return null; } };
export const readSavedTrapAlerts = (value: string): string[] => strings(parse(value));

/** Move number of a repertoire node: the fullmove counter of the position before the move; repertoires start from the standard position, so that is the fallback. */
function moveNumberBeforeMove(fenBefore: string, ply: number): number {
  const n = Number.parseInt(fenBefore.trim().split(/\s+/)[5] ?? '', 10);
  return Number.isInteger(n) && n > 0 ? n : fullMoveNumberAtPly(STANDARD_START_FEN, ply);
}

/** Alerts for the player's own moves in his arsenals (optionally one arsenal), most useful (shallowest) first. */
export async function listTrapAlerts(db: Db, arsenalId?: string, nodeIds?: readonly string[]): Promise<TrapAlertRow[]> {
  const rows = await db.all<NodeRow>(
    `SELECT n.id, n.repertoire_id, r.name, r.color, n.ply, n.san, n.fen_before, n.trap_alerts, n.concept_briefing
       FROM repertoire_nodes n JOIN repertoires r ON r.id = n.repertoire_id
      WHERE n.is_player_move = 1 AND r.is_active = 1 AND (n.trap_alerts <> '[]' OR n.concept_briefing LIKE '%opponent_threats%')
        ${arsenalId ? 'AND n.repertoire_id = ?' : ''} ORDER BY n.ply, n.id`, arsenalId ? [arsenalId] : []);
  const out: TrapAlertRow[] = [];
  for (const n of rows) {
    if (nodeIds && !nodeIds.includes(n.id)) continue;
    const own = readSavedTrapAlerts(n.trap_alerts);
    const threats = strings((parse(n.concept_briefing) as { opponent_threats?: unknown } | null)?.opponent_threats);
    const alerts = own.length ? own : threats;
    if (alerts.length === 0) continue;
    out.push({ nodeId: n.id, arsenalId: n.repertoire_id, arsenalName: n.name, moveNumber: moveNumberBeforeMove(n.fen_before, n.ply), san: n.san, fen: n.fen_before, playerColor: n.color, alerts, source: own.length ? 'REPERTOIRE_NOTE' : 'BRIEFING' });
  }
  return out;
}

/** Shipped model games (GM Solitaire) that belong to a repertoire line, one row per game. */
export async function modelGamesForNode(db: Db, nodeId: string): Promise<ModelGameRow[]> {
  const node = await db.get<{ eco_code: string | null; concept_briefing: string; linked: string }>(
    'SELECT eco_code, concept_briefing, linked_model_game_ids AS linked FROM repertoire_nodes WHERE id = ?', [nodeId]);
  if (!node) return [];
  const specs = new Set<string>();
  if (node.eco_code) specs.add(node.eco_code);
  const cb = parse(node.concept_briefing) as { source_content_id?: string } | null;
  if (cb?.source_content_id) {
    const item = await db.get<{ body: string }>('SELECT body FROM content_items WHERE id = ? AND published = 1', [cb.source_content_id]);
    for (const e of strings((parse(item?.body ?? '{}') as { eco_codes?: unknown } | null)?.eco_codes)) specs.add(e);
  }
  const explicit = new Set(strings(parse(node.linked)));
  const ex = await db.all<{ id: string; eco_code: string | null; content_item_id: string | null }>(
    "SELECT id, eco_code, content_item_id FROM middlegame_exercises WHERE pillar = 'GM_SOLITAIRE' ORDER BY id");
  const byGame = new Map<string, ModelGameRow>();
  for (const e of ex) {
    const match = explicit.has(e.id) || (!!e.eco_code && [...specs].some((s) => ecoInSpec(e.eco_code!, s)));
    if (!match) continue;
    const item = e.content_item_id ? await db.get<{ title: string; body: string }>('SELECT title, body FROM content_items WHERE id = ? AND published = 1', [e.content_item_id]) : undefined;
    if (e.content_item_id && !item) continue; // unpublished content never shows
    const body = (parse(item?.body ?? '{}') ?? {}) as { game_id?: string; game_title?: string; positions?: unknown; move_number?: number };
    const key = body.game_id ?? e.id;
    const row: ModelGameRow = { exerciseId: e.id, title: item?.title ?? e.id, gameTitle: body.game_title ?? null, moveNumber: typeof body.move_number === 'number' ? body.move_number : null, ecoCode: e.eco_code };
    const have = byGame.get(key);
    if (!have || (row.moveNumber ?? 99) < (have.moveNumber ?? 99)) byGame.set(key, row);
  }
  return [...byGame.values()];
}
