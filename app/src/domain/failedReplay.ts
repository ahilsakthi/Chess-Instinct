import type { Db, IdSource, TimeSource } from '../shared/platform';
import type { Color } from '../shared/types';
import { playUci } from './drawRules';

type ExerciseSource = 'PRACTICE' | 'CUSTOM' | 'JOURNAL';
export interface FailedExercise {
  id: string;
  source: ExerciseSource;
  fen: string;
  rating: number;
  themes: string[];
  solutionUci: string[];
}
interface FailedEntry extends FailedExercise {
  firstFailedAt: string;
  timesFailed: number;
}
interface PackCandidate { id: string; source: 'PACK'; firstFailedAt: string }
type Candidate = FailedEntry | PackCandidate;
interface ReplayPuzzle {
  id: string;
  fen: string;
  rating: number;
  themes: string[];
  playerColor: Color;
  blind?: boolean;
  moves?: number;
}
interface ReplayReply { replyUci: string | null; done: boolean }
interface ReplayResult { correct: boolean; solutionSan: string[] }
interface Ticket { attemptId: string; candidate: Candidate; result?: ReplayResult }
interface ReplayState {
  entries: Record<string, FailedEntry>;
  reviewed: Record<string, number>;
  sequence: number;
  current?: Ticket;
}
interface ReplayDeps {
  db: Db;
  time: TimeSource;
  ids: IdSource;
  ensureProfile(db: Db): Promise<unknown>;
  mutate?<T>(work: (tx: Db) => Promise<T>): Promise<T>;
  assertCustomAllowed(): Promise<void>;
  pack: {
    assertAllowed?(puzzleId: string): Promise<void>;
    view(db: Db, puzzleId: string): Promise<ReplayPuzzle | null>;
    matches(db: Db, puzzleId: string, exercise: FailedExercise): Promise<boolean>;
    reply(puzzleId: string, line: string[]): Promise<ReplayReply>;
    grade(db: Db, puzzleId: string, line: string[]): Promise<ReplayResult>;
  };
  exercise: {
    reply(puzzle: FailedExercise, line: string[]): ReplayReply;
    grade(puzzle: FailedExercise, line: string[]): ReplayResult;
  };
}

const keyOf = ({ source, id }: Candidate | FailedExercise): string => `${source}:${id}`;

async function load(db: Db): Promise<ReplayState> {
  const row = await db.get<{ replay: string | null }>("SELECT json_extract(settings, '$.failedReplay') AS replay FROM player_profile WHERE id=1");
  return row?.replay ? JSON.parse(row.replay) as ReplayState : { entries: {}, reviewed: {}, sequence: 0 };
}

async function save(db: Db, time: TimeSource, state: ReplayState): Promise<void> {
  await db.run("UPDATE player_profile SET settings=json_set(settings, '$.failedReplay', json(?)),updated_at=? WHERE id=1",
    [JSON.stringify(state), time.nowIso()]);
}

/** Uses the pack-backed set also used by legacy tactics and Woodpecker. Call with the attempt's transaction. */
export async function recordFailedPackPuzzle(db: Db, time: TimeSource, puzzleId: string): Promise<void> {
  await db.run(
    `INSERT INTO failed_puzzles (puzzle_id, first_failed_at, times_failed) VALUES (?, ?, 1)
     ON CONFLICT(puzzle_id) DO UPDATE SET times_failed = times_failed + 1`, [puzzleId, time.nowIso()]);
}

/** Private snapshot keeps the verified exercise available even after its spaced-repetition cycle ends. */
export async function recordFailedExercise(db: Db, time: TimeSource, puzzle: FailedExercise): Promise<void> {
  if (!puzzle.solutionUci.length) return;
  try {
    puzzle.solutionUci.reduce((fen, uci) => playUci(fen, uci), puzzle.fen);
  } catch {
    return; // Some older journal data has no playable continuation.
  }
  const state = await load(db);
  const key = keyOf(puzzle), previous = state.entries[key];
  state.entries[key] = previous ? { ...previous, timesFailed: previous.timesFailed + 1 } : {
    ...puzzle, firstFailedAt: time.nowIso(), timesFailed: 1,
  };
  await save(db, time, state);
}

async function packs(db: Db): Promise<PackCandidate[]> {
  // Existing calibration attempts predate failed-set writes.
  const rows = await db.all<{ puzzle_id: string; first_failed_at: string }>(`
    SELECT puzzle_id,first_failed_at FROM failed_puzzles
    UNION ALL
    SELECT a.puzzle_id,MIN(a.attempted_at) FROM puzzle_attempts a
    WHERE a.mode='CALIBRATION' AND a.is_correct=0
      AND NOT EXISTS (SELECT 1 FROM failed_puzzles f WHERE f.puzzle_id=a.puzzle_id)
    GROUP BY a.puzzle_id`);
  return rows.map(({ puzzle_id, first_failed_at }) => ({ id: puzzle_id, firstFailedAt: first_failed_at, source: 'PACK' }));
}

function viewExercise(puzzle: FailedExercise): ReplayPuzzle {
  return { id: puzzle.id, fen: puzzle.fen, rating: puzzle.rating, themes: puzzle.themes,
    playerColor: puzzle.fen.split(' ')[1] === 'b' ? 'BLACK' : 'WHITE', moves: Math.ceil(puzzle.solutionUci.length / 2) };
}

function selected(state: ReplayState, attemptId: string): Ticket {
  if (state.current?.attemptId !== attemptId) throw new Error('Choose a missed puzzle before sending an answer.');
  return state.current;
}

/** Replay attempts use a single persisted ticket and a monotonically ordered cursor across all sources. */
export function createFailedReplay(d: ReplayDeps) {
  const { db, time } = d;
  const guard = async (candidate: Candidate) => {
    if (candidate.source === 'CUSTOM') await d.assertCustomAllowed();
    if (candidate.source === 'PACK') await d.pack.assertAllowed?.(candidate.id);
  };
  const view = (tx: Db, candidate: Candidate) => candidate.source === 'PACK' ? d.pack.view(tx, candidate.id) : viewExercise(candidate);
  const mutate = <T>(work: (tx: Db) => Promise<T>) => d.mutate ? d.mutate((handle) => handle.transaction(work)) : db.transaction(work);
  return {
    async next(): Promise<(ReplayPuzzle & { source: Candidate['source']; attemptId: string }) | null> {
      const preview = await load(db);
      let customError: unknown;
      let customAllowed = false;
      if (Object.values(preview.entries).some((entry) => entry.source === 'CUSTOM')) {
        try { await d.assertCustomAllowed(); customAllowed = true; } catch (error) { customError = error; }
      }
      const served = await mutate(async (tx) => {
        const state = await load(tx);
        const eligible = (candidate: Candidate) => candidate.source !== 'CUSTOM' || customAllowed;
        const attempt = state.current;
        if (attempt && !attempt.result && eligible(attempt.candidate)) {
          const puzzle = await view(tx, attempt.candidate);
          if (puzzle) return { puzzle, attempt };
        }
        const packEntries = await packs(tx);
        const packIds = new Set(packEntries.map(({ id }) => id));
        const candidates = [...Object.values(state.entries), ...packEntries].filter(eligible);
        candidates.sort((a, b) => (state.reviewed[keyOf(a)] ?? 0) - (state.reviewed[keyOf(b)] ?? 0) ||
          a.firstFailedAt.localeCompare(b.firstFailedAt) || keyOf(a).localeCompare(keyOf(b)));
        for (const candidate of candidates) {
          // Practice's Lichess exercises may use a shorter verified line than the corresponding pack entry.
          if (candidate.source === 'PRACTICE' && candidate.id.startsWith('lichess-')) {
            const packId = candidate.id.slice('lichess-'.length);
            if (packIds.has(packId) && await d.pack.matches(tx, packId, candidate)) continue;
          }
          const puzzle = await view(tx, candidate);
          if (!puzzle) continue;
          state.current = { attemptId: d.ids.newId(), candidate };
          await d.ensureProfile(tx);
          await save(tx, time, state);
          return { puzzle, attempt: state.current };
        }
        return null;
      });
      if (!served) {
        if (customError) throw customError;
        return null;
      }
      const { puzzle, attempt } = served;
      await guard(attempt.candidate);
      return { ...puzzle, id: keyOf(attempt.candidate), source: attempt.candidate.source, attemptId: attempt.attemptId };
    },
    async reply(attemptId: string, line: string[]): Promise<ReplayReply> {
      const attempt = selected(await load(db), attemptId);
      if (attempt.result) throw new Error('This attempt has already been saved.');
      const candidate = attempt.candidate;
      await guard(candidate);
      const reply = candidate.source === 'PACK' ? await d.pack.reply(candidate.id, line) : d.exercise.reply(candidate, line);
      await guard(candidate);
      return reply;
    },
    async submit(attemptId: string, line: string[]): Promise<ReplayResult> {
      const { candidate } = selected(await load(db), attemptId);
      await guard(candidate);
      const result = await mutate(async (tx) => {
        const state = await load(tx), attempt = selected(state, attemptId);
        if (attempt.result) return attempt.result;
        const grade = candidate.source === 'PACK' ? await d.pack.grade(tx, candidate.id, line) : d.exercise.grade(candidate, line);
        const key = keyOf(candidate);
        if (!grade.correct) {
          if (candidate.source === 'PACK') await recordFailedPackPuzzle(tx, time, candidate.id);
          else state.entries[key]!.timesFailed++;
        }
        state.reviewed[key] = ++state.sequence;
        attempt.result = grade;
        await save(tx, time, state);
        return grade;
      });
      await guard(candidate);
      return result;
    },
  };
}
