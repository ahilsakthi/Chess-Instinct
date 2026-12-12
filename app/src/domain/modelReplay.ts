/** Safe metadata shown before the player chooses a move and plan. */
export interface ModelPlanChoice { id: string; label: string }
export interface ModelCheckpoint {
  gameId: string;
  gameTitle: string;
  moveNumber: number;
  checkpoint: number;
  checkpoints: number;
  planChoices: ModelPlanChoice[];
}

export interface ModelReplayStep { uci: string; san: string; fen: string }
export interface PackedModelCheckpoint extends ModelCheckpoint {
  originUci: string[];
  recorded: { uci: string; san: string } | null;
  nextExerciseId: string | null;
  replay: ModelReplayStep[];
  acceptedPlanId: string;
  evidence: string[];
}

export interface ModelAssessment {
  move: 'VERIFIED_SOLUTION' | 'ENGINE_NEAR_EQUAL' | 'OUTSIDE_VERIFIED_BAND' | 'UNSCORED';
  planMatched: boolean;
  referencePlan: string;
  evidence: string[];
  recorded: { status: 'MATCH' | 'DIFFERENT'; san: string } | { status: 'UNAVAILABLE' };
  nextExerciseId: string | null;
  replay: ModelReplayStep[];
}

export function publicModelCheckpoint(model: PackedModelCheckpoint): ModelCheckpoint {
  const { gameId, gameTitle, moveNumber, checkpoint, checkpoints, planChoices } = model;
  return { gameId, gameTitle, moveNumber, checkpoint, checkpoints, planChoices };
}
