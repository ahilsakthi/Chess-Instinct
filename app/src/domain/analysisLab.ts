import { SF_MAX_UCI_ELO, SF_MIN_UCI_ELO } from '../engine/orchestrator';
import type { EngineImpl, PvLine } from '../shared/types';
import { positionFromFen, uciToMove } from './featureExtractor';

export interface AnalysisLabSettings {
  depth: number;
  movetimeMs: number;
  multiPv: number;
  strengthElo: number | null;
}

export const ANALYSIS_LAB_LIMITS = {
  depth: { min: 4, max: 30 }, movetimeMs: { min: 50, max: 30_000 }, multiPv: { min: 1, max: 5 },
  strengthElo: { min: SF_MIN_UCI_ELO, max: SF_MAX_UCI_ELO },
} as const;

export const DEFAULT_ANALYSIS_LAB_SETTINGS: Readonly<AnalysisLabSettings> = {
  depth: 16, movetimeMs: 2000, multiPv: 3, strengthElo: null,
};

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const between = (value: unknown, limits: { min: number; max: number }): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= limits.min && value <= limits.max;

/** Recover settings from profiles and backups created before the Lab controls were added. */
export function readAnalysisLabSettings(raw: unknown): AnalysisLabSettings {
  if (!record(raw)) return { ...DEFAULT_ANALYSIS_LAB_SETTINGS };
  const limits = ANALYSIS_LAB_LIMITS, defaults = DEFAULT_ANALYSIS_LAB_SETTINGS;
  return {
    depth: between(raw.depth, limits.depth) ? raw.depth : defaults.depth,
    movetimeMs: between(raw.movetimeMs, limits.movetimeMs) ? raw.movetimeMs : defaults.movetimeMs,
    multiPv: between(raw.multiPv, limits.multiPv) ? raw.multiPv : defaults.multiPv,
    strengthElo: between(raw.strengthElo, limits.strengthElo) ? raw.strengthElo : null,
  };
}

export function validateAnalysisLabSettings(input: Partial<AnalysisLabSettings>): AnalysisLabSettings {
  const defaults = DEFAULT_ANALYSIS_LAB_SETTINGS;
  const { depth = defaults.depth, movetimeMs = defaults.movetimeMs, multiPv = defaults.multiPv, strengthElo = defaults.strengthElo } = input;
  const limits = ANALYSIS_LAB_LIMITS;
  if (!between(depth, limits.depth)) throw new Error(`Choose a depth from ${limits.depth.min} to ${limits.depth.max}.`);
  if (!between(movetimeMs, limits.movetimeMs)) throw new Error('Choose a search time from 0.05 to 30 seconds.');
  if (!between(multiPv, limits.multiPv)) throw new Error('Choose between 1 and 5 candidate lines.');
  if (strengthElo !== null && !between(strengthElo, limits.strengthElo)) {
    throw new Error(`Choose full strength or a practice strength from ${limits.strengthElo.min} to ${limits.strengthElo.max} Elo.`);
  }
  return { depth, movetimeMs, multiPv, strengthElo };
}

/** Scores are from White's point of view even when Black is to move. */
export interface AnalysisLabCandidate {
  multipv: number;
  depth: number;
  cp: number | null;
  mate: number | null;
  pvUci: string[];
}

export interface StudyEvaluationDetails {
  engine: EngineImpl;
  engineVersion: string | null;
  requestedLines: number;
  strengthElo: number | null;
  chosenUci: string | null;
  lines: AnalysisLabCandidate[];
}

const ENGINES: readonly EngineImpl[] = ['STOCKFISH_NATIVE', 'STOCKFISH_WASM', 'STOCKFISH_LIMITED', 'LICHESS_CLOUD', 'LC0', 'LC0_MAIA'];
const score = (cp: unknown, mate: unknown): boolean => (cp === null && typeof mate === 'number' && Number.isSafeInteger(mate))
  || (mate === null && typeof cp === 'number' && Number.isSafeInteger(cp));
const depthIsValid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function analysisLineIsLegal(fen: string, raw: unknown): raw is string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 256) return false;
  const pos = positionFromFen(fen);
  for (const uci of raw) {
    const move = typeof uci === 'string' ? uciToMove(pos, uci) : undefined;
    if (!move) return false;
    pos.play(move);
  }
  return true;
}

export function collectAnalysisLabCandidates(fen: string, lines: readonly PvLine[], requestedLines: number): AnalysisLabCandidate[] {
  const seen = new Set<number>();
  const sign = positionFromFen(fen).turn === 'black' ? -1 : 1;
  return [...lines].sort((a, b) => a.multipv - b.multipv).flatMap((line) => {
    if (!between(line.multipv, { min: 1, max: requestedLines }) || seen.has(line.multipv) || !depthIsValid(line.depth)
      || !score(line.cp, line.mate) || !analysisLineIsLegal(fen, line.moves)) return [];
    seen.add(line.multipv);
    return [{ multipv: line.multipv, depth: line.depth, cp: line.cp ? sign * line.cp : line.cp,
      mate: line.mate ? sign * line.mate : line.mate, pvUci: [...line.moves] }];
  });
}

export function analysisMatchesSource(engine: EngineImpl, source: string): boolean {
  if (source === 'STOCKFISH') return engine === 'STOCKFISH_NATIVE' || engine === 'STOCKFISH_WASM' || engine === 'STOCKFISH_LIMITED';
  if (source === 'LICHESS_CLOUD') return engine === 'LICHESS_CLOUD';
  return engine === 'LC0' || engine === 'LC0_MAIA';
}

/** Validates persisted metadata before rendering or restoring it. Legacy rows have no metadata. */
export function readStudyEvaluationDetails(raw: string, fen: string): StudyEvaluationDetails {
  const invalid = () => new Error('The saved analysis has invalid candidate lines.');
  const data: unknown = JSON.parse(raw);
  if (!record(data) || !ENGINES.some((e) => e === data.engine) || !between(data.requestedLines, ANALYSIS_LAB_LIMITS.multiPv)
    || (data.engineVersion !== null && (typeof data.engineVersion !== 'string' || data.engineVersion.length > 200))
    || (data.strengthElo !== null && !between(data.strengthElo, ANALYSIS_LAB_LIMITS.strengthElo))
    || (data.chosenUci !== null && (data.strengthElo === null || !analysisLineIsLegal(fen, [data.chosenUci])))
    || !Array.isArray(data.lines) || data.lines.length < 1 || data.lines.length > data.requestedLines) throw invalid();
  if (data.engine === 'LICHESS_CLOUD' && data.strengthElo !== null) throw invalid();
  const requestedLines = data.requestedLines;
  let previous = 0;
  for (const line of data.lines) {
    if (!record(line) || !between(line.multipv, { min: 1, max: requestedLines }) || line.multipv <= previous
      || (previous === 0 && line.multipv !== 1) || !depthIsValid(line.depth) || !score(line.cp, line.mate)
      || !analysisLineIsLegal(fen, line.pvUci)) throw invalid();
    previous = line.multipv;
  }
  return data as unknown as StudyEvaluationDetails;
}
