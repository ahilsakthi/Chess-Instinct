import { expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';
import { createFromMove, submit } from '../../src/domain/journal';
import { tortureFeedback } from '../../src/domain/endgames';
import { seedContent } from '../../src/data/seedContent';
import * as mg from '../../src/domain/middlegame';

it('does not turn immediate repeated journal solves into spaced recall', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds();
  const id = (await createFromMove(db, ids, time, { fen: '6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 1', playerColor: 'WHITE', tier: 'BLUNDER', bestLineUci: ['a1a8'] }))!;
  await expect(submit(db, ids, time, id, ['a1a8'])).rejects.toThrow(/due|tomorrow|later/i);
});

it('accepts a different legal checkmate without needing an engine or resetting recall', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds();
  const id = (await createFromMove(db, ids, time, { fen: '7k/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 1', playerColor: 'WHITE', tier: 'BLUNDER', bestLineUci: ['a1a8'] }))!;
  time.advanceDays(1);
  expect((await submit(db, ids, time, id, ['b1b8'])).clean).toBe(true);
});

it('does not praise a tablebase move that leaves the player losing', async () => {
  const db = await freshDb();
  const before = '8/8/8/4k3/8/8/8/4K2Q w - - 0 1', after = '8/8/8/4k3/8/8/7Q/4K3 b - - 1 1';
  await db.run("INSERT INTO games (id,source,player_color,opponent_name,time_control_initial_sec,time_control_increment_sec,starting_fen,current_fen,white_clock_ms,black_clock_ms,status) VALUES ('g','IN_APP_ENDGAME','WHITE','Bot',600,0,?,?,1000,1000,'ACTIVE')", [before,before]);
  await db.run("INSERT INTO game_moves (id,game_id,ply,side,fen_before,fen_after,uci,san) VALUES ('m','g',1,'WHITE',?,?,'h1h2','Qh2')", [before,after]);
  const tb = { probe: async (fen: string) => ({ wdl: fen === before ? -2 : 2, dtz: 5, bestMoves: [], category: 'loss' }) };
  const r = await tortureFeedback(db, tb, true, 'g');
  expect(r.message).not.toMatch(/^Good/);
  expect(r.message).toContain('losing');
});

it('does not mistake repeated rehearsal of one exercise for new weekly mastery', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds();
  await seedContent(db, { time });
  const ex = (await mg.getExercise(db, 'ac-win-a-pawn-and-trade'))!;
  await mg.submitAttempt(db, ids, time, { exerciseId: ex.id, uciLine: ['g1h1'] });
  for (let i = 0; i < 10; i++) await mg.submitAttempt(db, ids, time, { exerciseId: ex.id, uciLine: ['d1d5'] });
  expect(await mg.weeklyAssessment(db, time)).toMatchObject({ attempts: 1, passed: 0, passRate: 0 });
});
