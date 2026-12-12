import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { INITIAL_FEN } from 'chessops/fen';
import { parseSquare } from 'chessops/util';
import type { Role } from 'chessops/types';
import { bareSan, playLine, positionFromFen, type PlayedStep } from './chess.ts';
import type { ContentItemDoc } from './content.ts';
import type { PackedModelCheckpoint, ModelPlanChoice } from '../../app/src/domain/modelReplay.ts';

const MODEL_RUBRICS = 'middlegame/_gm_solitaire_rubrics.json';
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const roles = new Set(['pawn', 'knight', 'bishop', 'rook', 'queen', 'king']);

/** Stockfish in standard chess expects the king's destination square for castling. */
function standardUci(step: PlayedStep): string {
  const san = bareSan(step.san);
  if (san !== 'O-O' && san !== 'O-O-O') return step.uci;
  return `${step.uci.slice(0, 2)}${san === 'O-O' ? 'g' : 'c'}${step.uci[1]}`;
}

function checkpointPly(doc: ContentItemDoc): number | null {
  const fields = doc.positions[0]?.fen.trim().split(/\s+/);
  const move = Number(fields?.[5]), turn = fields?.[1];
  if (!Number.isSafeInteger(move) || move < 12 || move > 38 || (turn !== 'w' && turn !== 'b')) return null;
  return (move - 1) * 2 + Number(turn === 'b');
}

function verifyPlans(input: unknown, doc: ContentItemDoc): Pick<PackedModelCheckpoint, 'acceptedPlanId' | 'planChoices' | 'evidence'> {
  const fail = (message: string): never => { throw new Error(`${doc.id}: ${message}`); };
  if (!isRecord(input) || !Array.isArray(input.choices) || input.choices.length < 2 || input.choices.length > 3
    || !Array.isArray(input.witnesses) || input.witnesses.length < 2 || input.witnesses.length > 5) return fail('expected two or three plan choices and precise line witnesses');
  const planChoices: ModelPlanChoice[] = input.choices.map((choice: unknown) => {
    if (!isRecord(choice) || typeof choice.id !== 'string' || !/^[a-z][a-z0-9-]{0,40}$/.test(choice.id)
      || typeof choice.label !== 'string' || !choice.label.trim() || choice.label.length > 180) return fail('invalid plan choice');
    return { id: choice.id, label: choice.label };
  });
  const accepted = planChoices.find(({ id }) => id === input.accepted);
  if (!accepted || new Set(planChoices.map(({ id }) => id)).size !== planChoices.length) return fail('invalid accepted plan or duplicate choice');
  const position = doc.positions[0]!;
  const line = playLine(position.fen, position.line ?? []);
  if (!line.ok || !line.steps.length) return fail('no verified continuation for this plan');
  const evidence = input.witnesses.map((witness: unknown) => {
    if (!isRecord(witness) || typeof witness.ply !== 'number' || !Number.isInteger(witness.ply) || witness.ply < 1
      || typeof witness.square !== 'string' || !/^[a-h][1-8]$/.test(witness.square)
      || typeof witness.role !== 'string' || !roles.has(witness.role)) return fail('invalid plan witness');
    const step = line.steps[witness.ply - 1], square = parseSquare(witness.square);
    const piece = step && square !== undefined ? positionFromFen(step.fenAfter).board.get(square) : undefined;
    const color = position.side_to_move === 'WHITE' ? 'white' : 'black';
    if (!step || piece?.role !== (witness.role as Role) || piece.color !== color) return fail(`the ${witness.role} does not occupy ${witness.square} after ply ${witness.ply}`);
    return `After ${step.san}, the ${witness.role} is on ${witness.square}.`;
  });
  return { planChoices, acceptedPlanId: accepted.id, evidence };
}

/** The sidecar adds board-checked teaching criteria without changing the hash of any certified game or engine line. */
export function compileModelCheckpoints(contentDir: string, docs: readonly ContentItemDoc[], eligible?: ReadonlySet<string>): Map<string, PackedModelCheckpoint> {
  const path = join(contentDir, MODEL_RUBRICS), result = new Map<string, PackedModelCheckpoint>();
  const solitaire = docs.filter((d) => d.kind === 'MIDDLEGAME_EXERCISE' && d.pillar === 'GM_SOLITAIRE');
  if (!existsSync(path)) {
    if (solitaire.some(({ plan_required }) => plan_required === true)) throw new Error('The curated model games require verified plan rubrics.');
    return result;
  }
  const rubrics: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isRecord(rubrics)) throw new Error('Model game plan rubrics must be an object keyed by checkpoint ID.');
  if (solitaire.length !== Object.keys(rubrics).length) throw new Error('Every verified model checkpoint needs one plan rubric.');
  const excludedByGame = new Map<string, Array<number | null>>();
  for (const doc of solitaire) {
    if (!eligible || eligible.has(doc.id) || typeof doc.game_id !== 'string') continue;
    const bounds = excludedByGame.get(doc.game_id) ?? [];
    bounds.push(checkpointPly(doc));
    excludedByGame.set(doc.game_id, bounds);
  }
  const entries = solitaire.filter((doc) => !eligible || eligible.has(doc.id)).map((doc) => {
    const p = doc.positions[0];
    if (!p || doc.positions.length !== 1 || p.prelude?.length || !p.origin_line || typeof doc.game_id !== 'string' || !doc.game_id.trim()
      || typeof doc.game_title !== 'string' || !doc.game_title.trim() || typeof doc.move_number !== 'number') throw new Error(`${doc.id}: invalid model game details`);
    const history = playLine(INITIAL_FEN, p.origin_line);
    if (!history.ok || history.finalFen !== p.fen || Number(p.fen.split(' ')[5]) !== doc.move_number || doc.move_number < 12 || doc.move_number > 38) {
      throw new Error(`${doc.id}: model history does not reach the exact checkpoint in moves 12–38`);
    }
    return { doc, gameId: doc.game_id, gameTitle: doc.game_title, moveNumber: doc.move_number, history: history.steps,
      plan: verifyPlans(rubrics[doc.id], doc) };
  });
  const groups = new Map<string, typeof entries>();
  for (const entry of entries) { const group = groups.get(entry.gameId) ?? []; group.push(entry); groups.set(entry.gameId, group); }
  const segments: Array<typeof entries> = [];
  for (const [gameId, group] of groups) {
    group.sort((a, b) => a.history.length - b.history.length);
    const excluded = excludedByGame.get(gameId) ?? [];
    let segment: typeof entries = [];
    for (const checkpoint of group) {
      const previous = segment.at(-1);
      // A checkpoint with unknown order prevents every replay link in its game.
      if (previous && excluded.some((ply) => ply === null || (ply >= previous.history.length && ply <= checkpoint.history.length))) {
        segments.push(segment);
        segment = [];
      }
      segment.push(checkpoint);
    }
    segments.push(segment);
  }
  for (const group of segments) {
    const longest = group.at(-1)!;
    for (const [i, checkpoint] of group.entries()) {
      const next = group[i + 1];
      const ply = checkpoint.history.length;
      if (checkpoint.gameTitle !== longest.gameTitle || (next && next.history.length <= ply)
        || !checkpoint.history.every((step, j) => step.uci === longest.history[j]?.uci)) throw new Error(`${checkpoint.doc.id}: model checkpoints do not share one recorded line`);
      const following = longest.history[ply];
      result.set(checkpoint.doc.id, {
        gameId: checkpoint.gameId, gameTitle: checkpoint.gameTitle, moveNumber: checkpoint.moveNumber,
        checkpoint: i + 1, checkpoints: group.length, ...checkpoint.plan,
        originUci: checkpoint.history.map(standardUci),
        recorded: following ? { uci: standardUci(following), san: following.san } : null,
        nextExerciseId: next?.doc.id ?? null,
        replay: next ? longest.history.slice(ply, next.history.length).map((step) => ({ uci: standardUci(step), san: step.san, fen: step.fenAfter })) : [],
      });
    }
  }
  return result;
}
