import { describe, expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';
import { LearningService, LEARNING_LESSONS } from '../../src/domain/learning';
import { positionFromFen, uciToMove } from '../../src/domain/featureExtractor';

describe('R18 beginner curriculum', () => {
  it('varies answer positions without changing the answer IDs or weighted scores', async () => {
    const s = new LearningService({ db: await freshDb(), time: new FakeTime(), ids: seqIds() });
    const questions = s.placement();
    expect(s.placement()).toEqual(questions);
    for (let index = 0; index < 3; index++) {
      const sameButton = questions.map(q => ({ questionId: q.id, answer: q.choices[index]!.id }));
      const result = await s.submitPlacement(sameButton);
      expect(result.score).toBeGreaterThan(0);
      expect(result.score).toBeLessThan(22);
    }
    const correct = questions.map(q => ({ questionId: q.id, answer: q.choices.find(c => c.id === '0')!.id }));
    expect(await s.submitPlacement(correct)).toEqual({ level: 10, score: 55 });
  });
  it('ships thirty completable lessons, three per named level, with legal accepted answers', () => {
    expect(LEARNING_LESSONS).toHaveLength(30);
    for (const lesson of LEARNING_LESSONS) {
      expect(lesson.minutes).toBeGreaterThanOrEqual(3);
      expect(lesson.minutes).toBeLessThanOrEqual(5);
      expect(lesson.steps.length).toBeGreaterThanOrEqual(3);
      for (const step of lesson.steps) {
        const p = positionFromFen(step.fen);
        for (const u of step.acceptedUci) expect(uciToMove(p, u), `${lesson.id}: ${u}`).not.toBeNull();
      }
    }
  });
  it('persists each correct step and unlocks only after all three lessons', async () => {
    const db = await freshDb(), time = new FakeTime(), ids = seqIds();
    const service = new LearningService({ db, time, ids });
    await service.skipPlacement();
    await expect(service.lesson('lesson-04')).rejects.toThrow(/locked|finish/i);
    const first = await service.lesson('lesson-01');
    expect((await service.submitStep(first.id, 0, 'a1a8')).correct).toBe(false);
    await expect(service.submitStep(first.id, 1, first.steps[1]!.acceptedUci[0]!)).rejects.toThrow(/first|order|step/i);
    for (const lesson of LEARNING_LESSONS.filter((l) => l.level === 1)) {
      for (const [i, step] of lesson.steps.entries()) await service.submitStep(lesson.id, i, step.acceptedUci[0]!);
    }
    expect((await new LearningService({ db, time, ids }).levels()).find((l) => l.number === 2)!.unlocked).toBe(true);
    expect((await service.status()).completedLessonIds).toHaveLength(3);
  });
  it('places from ten questions and changing level preserves completed work', async () => {
    const db = await freshDb(), time = new FakeTime(), ids = seqIds();
    const s = new LearningService({ db, time, ids });
    expect(s.placement()).toHaveLength(10);
    await s.skipPlacement();
    const lesson = await s.lesson('lesson-01');
    for (const [i, step] of lesson.steps.entries()) await s.submitStep(lesson.id, i, step.acceptedUci[0]!);
    await s.changeLevel(5);
    expect((await s.status()).completedLessonIds).toContain('lesson-01');
    expect((await s.status()).currentLevel).toBe(5);
  });
});
