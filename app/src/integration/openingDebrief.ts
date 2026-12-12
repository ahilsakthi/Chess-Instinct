import { makeSan } from 'chessops/san';
import type { Db } from '../shared/platform';
import type { Color } from '../shared/types';
import type { OpeningDebrief } from '../ui/services';
import { positionKey } from '../domain/drawRules';
import { positionFromFen, uciToMove } from '../domain/featureExtractor';
import { STANDARD_START_FEN } from '../domain/startPosition';
import { LINE_TEST_EVENT, lineTestReport } from '../domain/openingsLab';

function preparedIdea(raw: string): string | undefined {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const briefing = value as Record<string, unknown>;
  if (typeof briefing.summary === 'string' && briefing.summary.trim()) return briefing.summary.trim();
  const parts: string[] = [];
  for (const [key, label] of [['pawn_breaks', 'Pawn breaks'], ['ideal_piece_squares', 'Useful squares'], ['good_trades', 'Useful trades'],
    ['bad_trades', 'Trades to avoid'], ['opponent_threats', 'Opponent threats']] as const) {
    const items = briefing[key];
    if (Array.isArray(items)) { const text = items.filter((item): item is string => typeof item === 'string' && !!item.trim()).map((item) => item.trim());
      if (text.length) parts.push(`${label}: ${text.join(', ')}.`); }
  }
  for (const [key, label] of [['king_safety', 'King safety'], ['target_endgame', 'Target ending']] as const) {
    const text = briefing[key]; if (typeof text === 'string' && text.trim()) parts.push(`${label}: ${text.trim()}.`);
  }
  return parts.length ? parts.join(' ') : undefined;
}

/** Batch ordinary enrichment: one game/move read, one registration read and at most one bounded preparation read. */
export async function readStoredOpeningDebriefs(db: Db, gameIds: readonly string[]): Promise<OpeningDebrief[]> {
  const ids = [...new Set(gameIds)]; if (!ids.length) return [];
  type Row = { id: string; status: string; player_color: Color; starting_fen: string; repertoire_exit_ply: number | null;
    repertoire_exit_by: 'PLAYER' | 'OPPONENT' | 'NONE' | null; played_san: string | null; move_fen: string | null };
  const rows = await db.all<Row>(`SELECT g.id,g.status,g.player_color,g.starting_fen,g.repertoire_exit_ply,g.repertoire_exit_by,
    m.san AS played_san,m.fen_before AS move_fen FROM games g LEFT JOIN game_moves m ON m.game_id=g.id AND m.ply=g.repertoire_exit_ply
    WHERE g.id IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)]);
  if (rows.length !== ids.length) throw new Error('That finished game could not be found.');
  if (rows.some((row) => row.status !== 'COMPLETED')) throw new Error('Finish the game before reading its opening debrief.');
  // Keep selected Line-Test paths authoritative, including their archived-path behavior.
  const registrations = await db.all<{ detail: string }>(`SELECT detail FROM audit_log WHERE event=?
    AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.gameId') END IN (SELECT value FROM json_each(?))
    ORDER BY created_at DESC,rowid DESC`, [LINE_TEST_EVENT, JSON.stringify(ids)]);
  const lineIds = new Map<string, string>();
  for (const row of registrations) {
    const value = JSON.parse(row.detail) as { gameId?: unknown; lineId?: unknown };
    if (typeof value.gameId === 'string' && typeof value.lineId === 'string' && value.lineId && !lineIds.has(value.gameId)) lineIds.set(value.gameId, value.lineId);
  }
  const needed = new Map<string, { color: Color; prefix: string; position: ReturnType<typeof positionFromFen> }>();
  const eligible = new Set<string>();
  const keyOf = (color: Color, fen: string) => `${color}|${positionKey(fen)}`;
  for (const row of rows) if (!lineIds.has(row.id) && row.move_fen && row.repertoire_exit_by && row.repertoire_exit_by !== 'NONE'
    && positionKey(row.starting_fen) === positionKey(STANDARD_START_FEN)) {
    eligible.add(row.id);
    needed.set(keyOf(row.player_color, row.move_fen), { color: row.player_color, prefix: `${row.move_fen.split(' ').slice(0, 2).join(' ')} `,
      position: positionFromFen(row.move_fen) });
  }
  const preparation = new Map<string, Map<string, Set<string>>>();
  if (needed.size) {
    const candidates = await db.all<{ color: Color; fen_before: string; uci: string; concept_briefing: string }>(
      `SELECT r.color,n.fen_before,n.uci,n.concept_briefing FROM repertoire_nodes n JOIN repertoires r ON r.id=n.repertoire_id
       WHERE r.is_active=1 AND EXISTS (SELECT 1 FROM json_each(?) p WHERE r.color=json_extract(p.value,'$.color')
         AND substr(n.fen_before,1,length(json_extract(p.value,'$.prefix')))=json_extract(p.value,'$.prefix'))`,
      [JSON.stringify([...needed.values()].map(({ color, prefix }) => ({ color, prefix })))]);
    for (const node of candidates) {
      const key = keyOf(node.color, node.fen_before), position = needed.get(key)?.position; if (!position) continue;
      const legal = uciToMove(position, node.uci); if (!legal) continue;
      const choices = preparation.get(key) ?? new Map<string, Set<string>>(), san = makeSan(position, legal), ideas = choices.get(san) ?? new Set<string>();
      const idea = preparedIdea(node.concept_briefing); if (idea) ideas.add(idea);
      choices.set(san, ideas); preparation.set(key, choices);
    }
  }
  const reports = new Map<string, OpeningDebrief>();
  for (const row of rows) {
    const lineId = lineIds.get(row.id);
    if (lineId) {
      const selected = await lineTestReport(db, row.id, lineId);
      reports.set(row.id, { gameId: row.id, exitPly: selected.exitPly, deviatedBy: selected.deviatedBy,
        ...(selected.playedSan ? { playedSan: selected.playedSan } : {}), ...(selected.bookSan ? { bookSan: selected.bookSan } : {}),
        ...(selected.idea ? { idea: selected.idea } : {}), lineTest: { lineId, completedLine: selected.completedLine } });
      continue;
    }
    const report: OpeningDebrief = { gameId: row.id, exitPly: row.repertoire_exit_ply, deviatedBy: row.repertoire_exit_by ?? 'NONE',
      ...(row.played_san ? { playedSan: row.played_san } : {}) };
    const choices = eligible.has(row.id) && row.move_fen ? preparation.get(keyOf(row.player_color, row.move_fen)) : undefined;
    if (choices?.size === 1) {
      const [san, ideas] = [...choices][0]!;
      if (san !== row.played_san) { report.bookSan = san; if (ideas.size === 1) report.idea = [...ideas][0]!; }
    }
    reports.set(row.id, report);
  }
  return ids.map((id) => reports.get(id)!);
}

/** Same selected-line/ordinary semantics on the single-game Review route. */
export async function readStoredOpeningDebrief(db: Db, gameId: string): Promise<OpeningDebrief> {
  return (await readStoredOpeningDebriefs(db, [gameId]))[0]!;
}
