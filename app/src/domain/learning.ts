import type { Db, IdSource, TimeSource } from '../shared/platform';
import { audit, parseJson } from './calibration';
import { positionFromFen, uciToMove } from './featureExtractor';
import curriculum from '../../../content/learn/curriculum.json';

export interface LearningStep { fen: string; playerColor: 'WHITE' | 'BLACK'; instruction: string; acceptedUci: string[]; hint: string; wrongMove: string }
export interface LearningLesson { id: string; level: number; title: string; purpose: string; minutes: number; summary: string; steps: LearningStep[] }
export interface LearningLevel { number: number; name: string; goal: string; lessonIds: string[]; completed: number; unlocked: boolean; current: boolean }
export interface PlacementQuestion { id: string; prompt: string; choices: { id: string; label: string }[]; fen?: string }
export interface LearningStatus { placementDone: boolean; currentLevel: number; completedLessonIds: string[]; nextLessonId: string | null; stepProgress: Record<string, number> }
interface LearningState { placementDone: boolean; startingLevel: number; stepProgress: Record<string, number> }
export const LEARNING_LESSONS: readonly LearningLesson[] = curriculum.lessons as LearningLesson[];
const EVENT = 'LEARNING_PROGRESS';
const QUESTIONS = [
  ['How does a pawn move when it is not taking a piece?', 'Straight forward', 'Backwards', 'Like a knight'],
  ['Which piece can jump over other pieces?', 'Knight', 'Rook', 'Bishop'],
  ['Which piece moves one square in any direction?', 'King', 'Queen', 'Rook'],
  ['Your king is in check. What must you do?', 'Make the king safe now', 'Attack any pawn', 'Ignore it'],
  ['What is a fork?', 'One piece attacks two targets', 'Two kings touch', 'A pawn moves back'],
  ['Why can a pinned piece be hard to move?', 'It guards something important behind it', 'It is outside the board', 'It has no owner'],
  ['What is checkmate?', 'A checked king has no safe answer', 'A queen is taken', 'A pawn reaches the middle'],
  ['What is a safe opening plan?', 'Bring out pieces and protect the king', 'Move only the queen', 'Move every pawn first'],
  ['How do king and queen finish against a lone king?', 'Work together and leave no safe answer', 'Leave your queen unguarded', 'Keep your king far away'],
  ['In a rook ending, what is a bridge?', 'Your rook blocks checks so your king can help the pawn', 'A knight jumps twice', 'Both rooks leave the board'],
] as const;

/** Progress belongs to the injected account database and is included in ordinary full backups. */
export class LearningService {
  constructor(private readonly d: { db: Db; time: TimeSource; ids: IdSource }) {}
  private async state(db = this.d.db): Promise<LearningState> {
    const r = await db.get<{ detail: string }>('SELECT detail FROM audit_log WHERE event = ? ORDER BY rowid DESC LIMIT 1', [EVENT]);
    return parseJson(r?.detail, { placementDone: false, startingLevel: 1, stepProgress: {} });
  }
  private statusOf(s: LearningState): LearningStatus {
    const completedLessonIds = LEARNING_LESSONS.filter((l) => (s.stepProgress[l.id] ?? 0) >= l.steps.length).map((l) => l.id);
    let currentLevel = s.startingLevel;
    while (currentLevel < 10 && LEARNING_LESSONS.filter((l) => l.level === currentLevel).every((l) => completedLessonIds.includes(l.id))) currentLevel++;
    const next = LEARNING_LESSONS.find((l) => l.level >= s.startingLevel && !completedLessonIds.includes(l.id));
    return { placementDone: s.placementDone, currentLevel, completedLessonIds, nextLessonId: next?.id ?? null, stepProgress: { ...s.stepProgress } };
  }
  async status(): Promise<LearningStatus> { return this.statusOf(await this.state()); }
  async levels(): Promise<LearningLevel[]> {
    const s = await this.status();
    return curriculum.levels.map((l) => ({ ...l, completed: l.lessonIds.filter((id) => s.completedLessonIds.includes(id)).length,
      unlocked: s.placementDone && l.number <= s.currentLevel, current: s.placementDone && l.number === s.currentLevel }));
  }
  async lesson(id: string): Promise<LearningLesson> {
    const l = LEARNING_LESSONS.find((x) => x.id === id);
    if (!l) throw new Error('That lesson could not be found.');
    const s = await this.status();
    if (!s.placementDone || l.level > s.currentLevel) throw new Error('This level is locked. Finish your current level first.');
    return structuredClone(l);
  }
  async submitStep(lessonId: string, stepIndex: number, uci: string): Promise<{ correct: boolean; message: string; stepComplete: boolean; lessonComplete: boolean; unlockedLevel: number | null }> {
    return this.d.db.transaction(async (tx) => {
      const state = await this.state(tx), before = this.statusOf(state);
      const lesson = LEARNING_LESSONS.find((l) => l.id === lessonId);
      if (!lesson || !before.placementDone || lesson.level > before.currentLevel) throw new Error('Finish your current level first.');
      const progress = state.stepProgress[lessonId] ?? 0;
      if (!Number.isInteger(stepIndex) || stepIndex !== progress || !lesson.steps[stepIndex]) throw new Error('Finish the current step first.');
      const step = lesson.steps[stepIndex]!, p = positionFromFen(step.fen);
      const correct = !!uciToMove(p, uci) && step.acceptedUci.includes(uci);
      if (!correct) return { correct, message: step.wrongMove, stepComplete: false, lessonComplete: false, unlockedLevel: null };
      state.stepProgress[lessonId] = progress + 1;
      await audit(tx, this.d.ids, this.d.time, EVENT, { ...state });
      const after = this.statusOf(state), lessonComplete = progress + 1 === lesson.steps.length;
      return { correct, message: lessonComplete ? lesson.summary : 'Right. Try the next position.', stepComplete: true, lessonComplete,
        unlockedLevel: after.currentLevel > before.currentLevel ? after.currentLevel : null };
    });
  }
  placement(): PlacementQuestion[] {
    // Balance the three columns by question weight (19, 18, 18). Keep IDs stable for scoring.
    const correctSlots = [0, 1, 2, 0, 2, 0, 1, 0, 1, 2];
    return QUESTIONS.map(([prompt, ...labels], i) => {
      const choices = labels.map((label, n) => ({ id: String(n), label }));
      choices.splice(correctSlots[i]!, 0, choices.shift()!);
      return { id: `placement-${i + 1}`, prompt, choices };
    });
  }
  async submitPlacement(answers: { questionId: string; answer: string }[]): Promise<{ level: number; score: number }> {
    if (answers.length !== QUESTIONS.length || new Set(answers.map((a) => a.questionId)).size !== QUESTIONS.length
      || answers.some((a) => !this.placement().some((q) => q.id === a.questionId && q.choices.some((c) => c.id === a.answer)))) throw new Error('Answer each of the ten questions once, or skip the check.');
    // Later skills count more; a child who knows only piece moves still begins with safe-capture practice.
    const score = answers.reduce((n, a) => n + (a.answer === '0' ? Number(a.questionId.split('-')[1]) : 0), 0);
    const level = Math.min(10, 1 + Math.floor(score * 9 / 55));
    await this.changeLevel(level);
    return { level, score };
  }
  async skipPlacement(): Promise<void> { await this.changeLevel(1); }
  async changeLevel(level: number): Promise<void> {
    if (!Number.isInteger(level) || level < 1 || level > 10) throw new Error('Choose a level from 1 to 10.');
    await this.d.db.transaction(async (tx) => {
      const state = await this.state(tx);
      await audit(tx, this.d.ids, this.d.time, EVENT, { ...state, placementDone: true, startingLevel: level });
    });
  }
  async next(): Promise<{ kind: 'LESSON'; lessonId: string; title: string } | { kind: 'DAILY'; title: string }> {
    const s = await this.status(), l = LEARNING_LESSONS.find((x) => x.id === s.nextLessonId);
    return l ? { kind: 'LESSON', lessonId: l.id, title: l.title } : { kind: 'DAILY', title: 'Try today’s puzzle' };
  }
}
