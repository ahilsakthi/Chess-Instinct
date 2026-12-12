export const STUDY_BRUSHES = ['green', 'red', 'blue', 'yellow'] as const;
export type StudyBrush = typeof STUDY_BRUSHES[number];
export interface StudyMark { orig: string; dest?: string; brush: StudyBrush }
// Bound saved SVG work and backup input. 128 allows a marked board plus many arrows without unbounded rendering.
export const MAX_STUDY_MARKS = 128;
export function validateStudyMarks(input: unknown): StudyMark[] {
  if (!Array.isArray(input) || input.length > MAX_STUDY_MARKS) throw new Error('Keep board marks to 128 squares or arrows.');
  const marks: StudyMark[] = [], seen = new Set<string>();
  for (const raw of input) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['orig','dest','brush'].includes(key))) throw new Error('That board mark is not valid.');
    const {orig,dest,brush} = raw as Record<string,unknown>;
    if (typeof orig !== 'string' || !/^[a-h][1-8]$/.test(orig) || (dest !== undefined && (typeof dest !== 'string' || !/^[a-h][1-8]$/.test(dest))) || !STUDY_BRUSHES.includes(brush as StudyBrush)) throw new Error('Use board squares a1 to h8 and a standard mark color.');
    const mark: StudyMark = {orig,...(dest && dest !== orig ? {dest:dest as string}:{}),brush:brush as StudyBrush};
    const key=JSON.stringify(mark);if (!seen.has(key)) { seen.add(key);marks.push(mark); }
  }
  return marks;
}
export function readStudyMarks(json: string | null | undefined): StudyMark[] {
  if (json == null) return [];
  let raw:unknown;try {raw=JSON.parse(json);} catch {throw new Error('Saved board marks could not be read.');}
  return validateStudyMarks(raw);
}
