import type { Db, TimeSource } from '../shared/platform';
import { moveAccuracy } from '../integration/realTraining';

export interface OutcomeCounts { games: number; wins: number; draws: number; losses: number; scorePct: number | null; }
export interface PlayerStatsSnapshot {
  asOf: string;
  overall: OutcomeCounts;
  byColor: { WHITE: OutcomeCounts; BLACK: OutcomeCounts };
  openings: Array<OutcomeCounts & { ecoCode: string | null; openingName: string }>;
  games: Array<{ gameId: string; accuracy: number | null; analysedMoves: number; totalOwnMoves: number }>;
  milestones: Array<{ id: string; label: string; evidence: number }>;
}
const counts = (): OutcomeCounts => ({ games: 0,wins: 0,draws: 0,losses: 0,scorePct: null });
function add(target: OutcomeCounts, outcome: 'wins' | 'draws' | 'losses'): void {
  target.games++; target[outcome]++; target.scorePct = 100 * (target.wins + target.draws / 2) / target.games;
}

/** Every number comes from the current account's saved rows. Missing analysis is represented as missing. */
export class PlayerStatsService {
  constructor(private readonly d: { db: Db; time: TimeSource; practiceCorrectPuzzleIds?: () => Promise<readonly string[]> }) {}
  async snapshot(): Promise<PlayerStatsSnapshot> {
    // The public practice method owns its state format; legacy/new puzzle identities are unioned, never summed.
    const owner = await this.d.db.get<{ player_id: string; signed_in: number }>('SELECT player_id,signed_in FROM cloud_session WHERE id=1');
    const practiceIds = await this.d.practiceCorrectPuzzleIds?.() ?? [];
    return this.d.db.exclusive(async (db) => {
      const current = await db.get<{ player_id: string; signed_in: number }>('SELECT player_id,signed_in FROM cloud_session WHERE id=1');
      if (current?.player_id !== owner?.player_id || current?.signed_in !== owner?.signed_in) throw new Error('The account changed while statistics were loading. Open statistics again.');
      const out: PlayerStatsSnapshot = { asOf: this.d.time.nowIso(),overall: counts(),byColor: { WHITE: counts(),BLACK: counts() },openings: [],games: [],milestones: [] };
      const openingGroups = new Map<string, PlayerStatsSnapshot['openings'][number]>();
      const games = await db.all<{ id: string; player_color: 'WHITE' | 'BLACK'; result: string; eco_code: string | null; opening_name: string | null }>(
        "SELECT id,player_color,result,eco_code,opening_name FROM games WHERE status='COMPLETED' AND result IN('1-0','0-1','1/2-1/2') AND COALESCE(termination_reason,'')<>'ABORT_BEFORE_FIRST_MOVE' ORDER BY COALESCE(completed_at,started_at) DESC,id");
      const moveRows = await db.all<{ game_id: string; win_prob_drop: number | null; best_move_san: string | null }>(
        "SELECT m.game_id,m.win_prob_drop,m.best_move_san FROM game_moves m JOIN games g ON g.id=m.game_id WHERE m.side=g.player_color AND g.status='COMPLETED' AND g.result IN('1-0','0-1','1/2-1/2') AND COALESCE(g.termination_reason,'')<>'ABORT_BEFORE_FIRST_MOVE'");
      const moves = new Map<string, { total: number; analysed: number; accuracy: number }>();
      for (const row of moveRows) {
        const group = moves.get(row.game_id) ?? { total: 0,analysed: 0,accuracy: 0 }; group.total++;
        // Earlier builds could store a synthetic value alongside no verified best move.
        if (row.best_move_san?.trim() && typeof row.win_prob_drop === 'number' && Number.isFinite(row.win_prob_drop)
          && row.win_prob_drop >= 0 && row.win_prob_drop <= 100) { group.analysed++; group.accuracy += moveAccuracy(row.win_prob_drop); }
        moves.set(row.game_id,group);
      }
      for (const game of games) {
        const won = game.result === (game.player_color === 'WHITE' ? '1-0' : '0-1');
        const outcome = game.result === '1/2-1/2' ? 'draws' : won ? 'wins' : 'losses';
        add(out.overall,outcome); add(out.byColor[game.player_color],outcome);
        const ecoCode = game.eco_code?.trim() || null, openingName = game.opening_name?.trim() || (ecoCode ? `Opening ${ecoCode}` : 'Unknown opening');
        const key = JSON.stringify([ecoCode,openingName]);
        const opening = openingGroups.get(key) ?? { ...counts(),ecoCode,openingName }; add(opening,outcome); openingGroups.set(key,opening);
        const own = moves.get(game.id);
        out.games.push({ gameId: game.id,accuracy: own?.analysed ? own.accuracy / own.analysed : null,analysedMoves: own?.analysed ?? 0,totalOwnMoves: own?.total ?? 0 });
      }
      out.openings = [...openingGroups.values()].sort((a,b) => b.games-a.games || a.openingName.localeCompare(b.openingName));
      for (const [threshold,id,label] of [[1,'game-first','First finished game'],[10,'game-10','10 finished games'],[100,'game-100','100 finished games']] as const)
        if (out.overall.games >= threshold) out.milestones.push({ id,label,evidence: out.overall.games });
      const correctIds = new Set(practiceIds);
      for (const row of await db.all<{ puzzle_id: string }>('SELECT DISTINCT puzzle_id FROM puzzle_attempts WHERE is_correct=1')) correctIds.add(row.puzzle_id);
      const scored = !!correctIds.size || !!await db.get('SELECT 1 FROM puzzle_attempts LIMIT 1') || !!await db.get("SELECT 1 FROM rating_history WHERE source='APP_PUZZLE' LIMIT 1");
      if (scored) out.milestones.push({ id: 'puzzle-first-scored',label: 'First scored puzzle',evidence: 1 });
      if (correctIds.size >= 10) out.milestones.push({ id: 'puzzle-10-correct',label: '10 puzzles solved correctly',evidence: correctIds.size });
      return out;
    });
  }
}
