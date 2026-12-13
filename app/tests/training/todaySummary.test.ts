import { expect, it, vi } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from '../training/helpers';
import { PracticeService, type PracticeDefinition } from '../../src/domain/practice';

it('matches the actual review queue without loading journal positions or custom exercises', async () => {
  const db = await freshDb();
  try {
    const time = new FakeTime();
    const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const puzzles: PracticeDefinition[] = ['due','later','done','custom'].map(id => ({
      id, fen, rating:800, hints:['a','b','c'], solutionUci:['e2e4'], theme:id === 'custom' ? 'custom' : 'fork',
      source:'test', verification:{},
    }));
    const practice = new PracticeService({ db, time, ids:seqIds('today'), puzzles });
    await practice.streak();
    const reviews = Object.fromEntries(puzzles.map(p => [p.id, {
      dueAt:new Date(time.ms + (p.id === 'later' ? 1 : 0)).toISOString(), graduated:p.id === 'done', clean:0,
    }]));
    await db.run('UPDATE player_profile SET settings=? WHERE id=1', [JSON.stringify({practice:{reviews, playedDates:['2026-12-01']}})]);
    await db.run(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<202)
      INSERT INTO mistake_journal(id,fen,player_color,mistake_tier,best_line_uci,srs_next_review_at,is_mastered,consecutive_clean_solves)
      SELECT 'item'||n,?,'WHITE','MISTAKE','["e2e4"]',CASE WHEN n=201 THEN ? ELSE ? END,n=202,CASE WHEN n=202 THEN 3 ELSE 0 END FROM ids`,
      [fen,new Date(time.ms+1).toISOString(),time.nowIso()]);
    const all = vi.spyOn(db,'all');
    const summary = await practice.todaySummary();
    expect(all.mock.calls.some(([sql]) => /custom_exercises|mistake_journal/.test(sql))).toBe(false);
    expect(summary.due).toBe(201);
    expect(summary).toEqual({due:(await practice.due()).length,streak:await practice.streak()});
    time.advanceDays(1);
    expect((await practice.todaySummary()).due).toBe(203);
  } finally { await db.close(); }
});
