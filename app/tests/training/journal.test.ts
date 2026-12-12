// FR-COACH-04/05, FR-TAC-06, D-03, D-15
import { describe, expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';
import { createFromMove, due, isCleanSolve, journalReply, JOURNAL_THRESHOLD_DW, shouldJournal, submit } from '../../src/domain/journal';
import { START_FEN } from '../../src/domain/srsScheduler';

const FEN = 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 2 3';

describe('mistake journal', () => {
  it('only Inaccuracy/Mistake/Blunder (ΔW >= 7, fixed) become journal items', async () => {
    expect(JOURNAL_THRESHOLD_DW).toBe(7);
    expect(shouldJournal({ tier: 'GOOD', winProbDrop: 6 })).toBe(false);
    expect(shouldJournal({ tier: 'BEST' })).toBe(false);
    expect(shouldJournal({ tier: 'INACCURACY', winProbDrop: 8 })).toBe(true);
    expect(shouldJournal({ tier: 'MISTAKE' })).toBe(true);
    const db = await freshDb(); const time = new FakeTime(); const ids = seqIds();
    expect(await createFromMove(db, ids, time, { fen: FEN, playerColor: 'WHITE', tier: 'GOOD', winProbDrop: 5, bestLineUci: ['h5f7'] })).toBeNull();
    expect(await createFromMove(db, ids, time, { fen: FEN, playerColor: 'WHITE', tier: 'INACCURACY', winProbDrop: 9, bestLineUci: ['h5f7'] })).not.toBeNull();
  });

  it('R19.4 graduates after four spaced clean solves; a wrong answer resets the streak', async () => {
    const db = await freshDb(); const time = new FakeTime(); const ids = seqIds();
    const id = (await createFromMove(db, ids, time, { fen: FEN, playerColor: 'WHITE', tier: 'BLUNDER', winProbDrop: 30, bestLineUci: ['h5f7'] }))!;
    expect(await due(db, time)).toEqual([]);
    time.advanceDays(1);
    expect((await due(db, time)).map((r) => r.id)).toEqual([id]);

    const a = await submit(db, ids, time, id, ['h5f7']);
    expect(a).toMatchObject({ clean: true, consecutiveCleanSolves: 1, mastered: false });
    expect(await due(db, time)).toHaveLength(0); // scheduled in the future
    time.advanceDays(a.intervalDays);
    const b = await submit(db, ids, time, id, ['h5f7']);
    expect(b.consecutiveCleanSolves).toBe(2);
    expect(b.intervalDays).toBeGreaterThan(a.intervalDays);
    time.advanceDays(b.intervalDays);
    const wrong = await submit(db, ids, time, id, ['c4f7']);
    expect(wrong).toMatchObject({ clean: false, consecutiveCleanSolves: 0, intervalDays: 1, mastered: false });
    for (let i = 1; i <= 4; i++) {
      time.advanceDays(30);
      const r = await submit(db, ids, time, id, ['h5f7']);
      expect(r.consecutiveCleanSolves).toBe(i);
      expect(r.mastered).toBe(i === 4);
    }
    const row = await db.get<{ is_mastered: number; consecutive_clean_solves: number }>('SELECT * FROM mistake_journal WHERE id = ?', [id]);
    expect(row).toMatchObject({ is_mastered: 1, consecutive_clean_solves: 4 });
    expect((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM journal_attempts WHERE journal_id = ?', [id]))!.n).toBe(7);
    await expect(submit(db, ids, time, id, ['h5f7'])).rejects.toThrow(/mastered/);
    time.advanceDays(100);
    expect(await due(db, time)).toHaveLength(0);
  });

  it('DB CHECK forbids mastery with fewer than 3 clean solves', async () => {
    const db = await freshDb(); const time = new FakeTime(); const ids = seqIds();
    const id = (await createFromMove(db, ids, time, { fen: FEN, playerColor: 'WHITE', tier: 'MISTAKE', bestLineUci: ['h5f7'] }))!;
    await db.run('UPDATE mistake_journal SET consecutive_clean_solves = 2 WHERE id = ?', [id]);
    await expect(db.run('UPDATE mistake_journal SET is_mastered = 1 WHERE id = ?', [id])).rejects.toThrow(/CHECK/);
  });

  it('clean-solve rule', () => {
    expect(isCleanSolve(['a', 'b', 'c'], ['a', 'b', 'c'])).toBe(true);
    expect(isCleanSolve(['a', 'b', 'c'], ['a'])).toBe(false);
    expect(isCleanSolve(['a'], ['a', 'b'])).toBe(false);
    expect(isCleanSolve(['a', 'b', 'c'], ['a', 'x'])).toBe(false);
    expect(isCleanSolve(['a'], [])).toBe(false);
  });

  it('returns the final opposing reply of a previously stored even-length exercise', () => {
    expect(journalReply(START_FEN, ['e2e4', 'e7e5'], ['e2e4'])).toEqual({ replyUci: 'e7e5', done: true });
  });
});
