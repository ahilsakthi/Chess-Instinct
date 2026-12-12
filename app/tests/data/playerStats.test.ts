import { expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { importPgn } from '../../src/lichess/gamesSync';
import { PlayerStatsService } from '../../src/services/playerStats';
import { moveAccuracy } from '../../src/integration/realTraining';
import { GameService } from '../../src/services/gameService';
import { FakeEngine, FakeTime, fakeDrawRules, seqIds } from './helpers';

it('derives outcomes by player color, opening results and accuracy from only analysed own moves', async () => {
  const db = await freshDb(), time = new FakeTime();
  try {
    const ids: string[] = [];
    for (const [round, color, result] of [[1,'WHITE','1-0'],[2,'WHITE','0-1'],[3,'BLACK','1/2-1/2']] as const) {
      const imported = await importPgn(db, `[White "A"]\n[Black "B"]\n[Date "2026.12.10"]\n[Round "${round}"]\n[Result "${result}"]\n${round === 3 ? '' : '[ECO "C20"]\n[Opening "King Pawn"]\n'}\n1. e4 e5 ${result}`, { playerColor: color }, { ids: seqIds(`stats-${round}`), time });
      ids.push(imported.gameIds[0]!);
    }
    await db.run("UPDATE game_moves SET win_prob_drop=CASE WHEN side='WHITE' THEN 10 ELSE 80 END, best_move_san=san WHERE game_id=?", [ids[0]!]);
    // Older reports could persist a zero and a Best label even without a legal scored variation.
    await db.run("UPDATE game_moves SET win_prob_drop=0, mistake_tier='BEST' WHERE game_id=?", [ids[1]!]);
    const result = await new PlayerStatsService({ db,time }).snapshot();
    expect(result.overall).toEqual({ games: 3,wins: 1,losses: 1,draws: 1,scorePct: 50 });
    expect(result.byColor.WHITE).toMatchObject({ games: 2,wins: 1,losses: 1,draws: 0 });
    expect(result.byColor.BLACK).toMatchObject({ games: 1,wins: 0,losses: 0,draws: 1 });
    expect(result.openings.find((o) => o.ecoCode === 'C20')).toMatchObject({ openingName: 'King Pawn',games: 2,wins: 1,losses: 1 });
    expect(result.openings.find((o) => o.ecoCode === null)?.openingName).toBe('Unknown opening');
    expect(result.games.find((g) => g.gameId === ids[0])?.accuracy).toBeCloseTo(moveAccuracy(10));
    expect(result.games.find((g) => g.gameId === ids[1])).toMatchObject({ accuracy: null, analysedMoves: 0, totalOwnMoves: 1 });
    expect(result.milestones.map((m) => m.id)).toEqual(['game-first']);
  } finally { await db.close(); }
});

it('keeps empty/aborted histories honest and merges distinct puzzle evidence without counting it twice', async () => {
  const db = await freshDb(), time = new FakeTime();
  try {
    const empty = await new PlayerStatsService({ db,time }).snapshot();
    expect(empty.overall).toEqual({ games: 0,wins: 0,losses: 0,draws: 0,scorePct: null });
    expect(empty.milestones).toEqual([]);
    const core = new GameService({ db,time,ids: seqIds('stats-abort'),engine: new FakeEngine(time),drawRules: fakeDrawRules() });
    const { game } = await core.createGame({ mode: 'SPARRING',engineProfile: 'LADDER_SPARRING_HUMANLIKE',playerColor: 'WHITE',timeControl: { initialSec: 60,incrementSec: 0 } });
    await core.abortBeforeFirstMove(game.gameId);
    for (let i=0;i<9;i++) {
      await db.run("INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes) VALUES(?,'f','[]',1200,80,90,1,'[]')", [`p${i}`]);
      await db.run("INSERT INTO puzzle_attempts(id,puzzle_id,mode,submitted_moves,is_correct,time_spent_ms) VALUES(?,?,'LADDER','[]',1,100)", [`a${i}`,`p${i}`]);
    }
    const result = await new PlayerStatsService({ db,time,practiceCorrectPuzzleIds: async () => ['p0','new-puzzle'] }).snapshot();
    expect(result.overall.games).toBe(0);
    expect(result.milestones).toEqual([{ id: 'puzzle-first-scored',label: 'First scored puzzle',evidence: 1 },{ id: 'puzzle-10-correct',label: '10 puzzles solved correctly',evidence: 10 }]);
  } finally { await db.close(); }
});

it('rejects a report if the account changes while the practice evidence is being read',async () => {
  const db=await freshDb();
  try {
    const stats=new PlayerStatsService({ db,time: new FakeTime(),practiceCorrectPuzzleIds: async () => {
      await db.run("INSERT INTO cloud_accounts(player_id,google_subject,name,last_seen_at) VALUES('b','subject-b','B','2026-12-10T00:00:00Z')");
      await db.run("INSERT INTO cloud_session(id,player_id,signed_in) VALUES(1,'b',1)");
      return ['old-account-puzzle'];
    } });
    await expect(stats.snapshot()).rejects.toThrow(/account changed/i);
  } finally { await db.close(); }
});
