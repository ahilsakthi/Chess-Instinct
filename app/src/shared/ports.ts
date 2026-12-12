// Cross-workstream ports. Implementers: noted per port. Consumers depend ONLY on these signatures.
import type {
  AnalysisResult, CoachingFactSheet, EngineImpl, EngineProfile, GameMode, MistakeTier, Phase, RenderedAutopsy, SearchLimits,
} from './types';

// ---- implemented by ENGINE: app/src/domain/drawRules.ts -------------------------------------
export type AutomaticEnd = 'CHECKMATE' | 'STALEMATE' | 'INSUFFICIENT_MATERIAL' | 'SEVENTY_FIVE_MOVE' | 'FIVEFOLD';
export type ClaimableDraw = 'FIFTY_MOVE' | 'THREEFOLD';
export interface DrawState { automatic: AutomaticEnd | null; claimable: ClaimableDraw[]; }
/** fens: every position of the game in order, starting position first, current position last. */
export type EvaluateDrawState = (fens: string[]) => DrawState;

// ---- implemented by ENGINE: app/src/domain/complexityIndex.ts -------------------------------
export type WinProb = (cp: number) => number;              // 0..100
export type ClassifyMove = (input: {
  cpBestBefore: number; cpPlayedAfter: number;              // both from the MOVER's perspective
  mateLost?: boolean; tablebaseWinToLoss?: boolean;
}) => { deltaW: number; tier: MistakeTier };

// ---- implemented by ENGINE: app/src/engine/orchestrator.ts ----------------------------------
export interface MoveRequest {
  fen: string;
  /** Explicitly registered casual beginner bot; absent for all tournament/human games. */
  casualBotId?: string;
  profile: EngineProfile;
  mode: GameMode;
  strengthCap?: number;           // target Elo for capped modes
  history: string[];              // all FENs so far (for draw avoidance)
  remainingMs?: number;           // engine's clock
}
export interface MoveDecision { uci: string; impl: EngineImpl; analysis?: AnalysisResult; }
export interface EngineMoveProvider { chooseMove(req: MoveRequest): Promise<MoveDecision>; }

/** Optional on-device Lc0 (Maia weights for human-like Sparring, standard net for Boa). Implemented by ANDROID. */
export interface Lc0Port {
  chooseMove(fen: string, opts: { style: 'MAIA' | 'BOA'; targetElo?: number; limits: SearchLimits }): Promise<string>;
}

/** Generic analysis service (post-game, coaching). Implemented by ENGINE (engineBridge). */
export interface AnalysisProvider { analyse(fen: string, limits: SearchLimits): Promise<AnalysisResult>; }

// ---- implemented by COACH: app/src/services/coachService.ts ---------------------------------
export interface AutopsyInput {
  history?: import('./types').EnginePositionHistory;
  fenBefore: string;
  playedUci: string;
  moverColor: 'WHITE' | 'BLACK';
  phase?: Phase;
  analysisBefore?: AnalysisResult; // optional precomputed (multipv>=2) to save time
  analysisAfter?: AnalysisResult;
}
export interface AutopsyOutput { factSheet: CoachingFactSheet; rendered: RenderedAutopsy; }
export interface CoachPort { autopsy(input: AutopsyInput): Promise<AutopsyOutput>; }

// ---- implemented by DATA: app/src/services/gameService.ts -----------------------------------
/** Called when a game completes; integrator wires it to the background analysis pipeline. */
export type GameCompletedHook = (gameId: string) => Promise<void>;

// ---- implemented by LICHESS: app/src/lichess/explorer.ts ------------------------------------
export interface ExplorerMove { uci: string; san: string; white: number; draws: number; black: number; }
export interface ExplorerResult { moves: ExplorerMove[]; white: number; draws: number; black: number; fromCache: boolean; }
export interface ExplorerPort {
  /** Returns null when offline / no token / rate-limited and no cache (callers must degrade gracefully). */
  lookup(db: 'masters' | 'lichess' | 'player', fen: string, opts?: { ratings?: number[]; speeds?: string[]; player?: string; color?: 'white' | 'black' }): Promise<ExplorerResult | null>;
}
export interface TablebaseResult { wdl: number; dtz: number | null; bestMoves: string[]; category: string; }
export interface TablebasePort { probe(fen: string, opts?: { interactive?: boolean }): Promise<TablebaseResult | null>; }
