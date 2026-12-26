import type { Db, IdSource, TimeSource } from '../shared/platform';
import { ensureProfile, getProfile, localDate, nextLocalDay, parseJson, eloUpdate } from './calibration';
import { detectPhase, positionFromFen, uciLineToSan, uciToMove } from './featureExtractor';
import { playUci } from './drawRules';
import openingContent from '../../../content/learn/openings.json';
import endgameContent from '../../../content/endgames/curriculum.json';
import { ACTIVE_JOURNAL_GRADE, isCorrectJournalAnswer, journalReply, recordJournalMiss, submit as submitJournal, type JournalRow } from './journal';
import { recordFailedExercise } from './failedReplay';

export type PracticeTheme = 'fork' | 'pin' | 'skewer' | 'mateIn1' | 'mateIn2' | 'backRankMate' | 'discoveredAttack';
export interface PracticeDefinition { id: string; theme: PracticeTheme | 'mistake' | 'custom'; fen: string; rating: number; solutionUci: string[]; hints: [string, string, string]; source: string; verification: unknown; journal?: JournalRow; sourceGameId?: string; reflection?: string; playedSan?: string }
export interface PracticePuzzle { id: string; fen: string; playerColor: 'WHITE' | 'BLACK'; rating: number; theme: PracticeTheme | 'mistake' | 'custom'; moveCount: number; sourceGameId?: string; reflection?: string; playedSan?: string; dailyResult?: PracticeResult }
export interface ThemeProgress { theme: PracticeTheme; name: string; total: number; done: number; rating: number | null; ratedAttempts: number }
export interface PracticeSession { id: string; minutes: 5 | 10 | 20; endsAt: string; remainingMs: number; ended: boolean; attempted: number; solved: number; score: number; ratingChange: number }
export interface PracticeRushSession { id: string; minutes: 3 | 5; endsAt: string; remainingMs: number; ended: boolean; attempted: number; solved: number; score: number }
export interface PracticeRushStats { minutes: 3 | 5; runs: number; bestSolved: number; lastSolved: number | null }
export interface PracticeRushAnswer { correct: boolean; solutionSan: string[] }
export interface SurvivalState { id: string; active: boolean; attempted: number; solved: number; score: number; targetRating: number; lastPuzzleRating: number; endReason: string | null }
export interface PracticeResult { correct: boolean; points: number; ratingBefore: number; ratingAfter: number; dueAt: string | null; graduated: boolean; solutionSan: string[] }
export interface PracticeOptions {
  theme?: PracticeTheme; area?: string; sessionId?: string; dueOnly?: boolean; mistakesOnly?: boolean; customOnly?: boolean;
  survivalId?: string; mateIn?: 1 | 2 | 3 | 4 | 5;
  sourceGameId?: string;
  minRating?: number; maxRating?: number; minMoves?: number; maxMoves?: number;
}
export { BOT_PRESETS, type BotPreset } from '../engine/beginnerOpponent';
export interface OpeningLine { id: string; name: string; fen: string; playerColor: 'WHITE' | 'BLACK' }
export interface OpeningDemo { lineId:string; fen:string; playerColor:'WHITE'|'BLACK'; plies:{uci:string;san:string;reason:string;playerColor:'WHITE'|'BLACK'}[] }
export interface OpeningCourse { id: string; name: string; playerColor: 'WHITE' | 'BLACK'; lines: OpeningLine[] }
export interface EndgameDrill { id: string; name: string; idea: string; fen: string; playerColor: 'WHITE' | 'BLACK'; goal: 'WIN' | 'DRAW' }
export const PRACTICE_THEMES: Readonly<Record<PracticeTheme, string>> = {
  fork: 'Fork — attack two targets', pin: 'Pin — a piece guards something behind it', skewer: 'Skewer — move the front piece to win the one behind',
  mateIn1: 'Mate in 1 — finish with one move', mateIn2: 'Mate in 2 — finish on your second move', backRankMate: 'Back rank — a king trapped on its home row',
  discoveredAttack: 'Discovered attack — move one piece to uncover another',
};
interface Served { id: string; hints: number; sessionId?: string; survivalId?: string; dailyDate?: string; result?: PracticeResult; resultDate?: string }
interface Review { dueAt: string; clean: number; graduated: boolean }
interface SessionData { id: string; minutes: 5 | 10 | 20; endsAt: string; startRating: number; lastRating: number; attempted: number; solved: number; score: number }
interface RushData { id: string; minutes: 3 | 5; endsAt: string; finishedAt?: string; targetRating: number; puzzleId: string | null; results: Record<string, PracticeRushAnswer> }
type RushRuns = Record<string, RushData>;
interface ThemeRating { rating: number; attempts: number }
interface Attempt { theme: PracticeTheme | 'mistake' | 'custom'; phase: string; correct: boolean }
interface State { rating: number; served: Record<string, Served>; reviews: Record<string, Review>; done: string[]; playedDates: string[]; sessions: Record<string, SessionData>; recent: Attempt[];
  survivals?: Record<string, SurvivalState>; themeRatings?: Partial<Record<PracticeTheme, ThemeRating>> }
const HINT_COST = [0, 30, 50, 100] as const;
const INTERVALS = [1, 3, 7, 21] as const;
const RATING_BAND = 200;
const RATING_K = 24;
const RUSH_MINUTES = [3, 5] as const;
const dateOrdinal = (date: string): number => Date.parse(`${date}T00:00:00Z`) / 86400000;
const playerMoves = (puzzle: PracticeDefinition): number => Math.ceil(puzzle.solutionUci.length / 2);
function isDue(p: PracticeDefinition, state: State, now: number): boolean {
  if (p.theme === 'custom') return false;
  if (p.journal) return Date.parse(p.journal.srs_next_review_at) <= now;
  const review = state.reviews[p.id];
  return !!review && !review.graduated && Date.parse(review.dueAt) <= now;
}
const isPracticeTheme = (theme: string): theme is PracticeTheme => Object.hasOwn(PRACTICE_THEMES, theme);

function validPracticeRange(min: number | undefined, max: number | undefined, bottom: number): boolean {
  return [min, max].every((value) => value === undefined || Number.isSafeInteger(value) && value >= bottom) &&
    (min === undefined || max === undefined || min <= max);
}

type PuzzleLine = Pick<PracticeDefinition, 'fen' | 'solutionUci' | 'journal'>;
export function puzzleReply(puzzle: PuzzleLine, uciLine: string[]): { replyUci: string | null; done: boolean } {
  if (puzzle.journal) return journalReply(puzzle.fen, puzzle.solutionUci, uciLine);
  let fen = puzzle.fen;
  for (const uci of uciLine) fen = playUci(fen, uci);
  const onTrack = uciLine.every((uci, index) => puzzle.solutionUci[index] === uci);
  if (!onTrack || uciLine.length >= puzzle.solutionUci.length || positionFromFen(fen).isEnd()) return { replyUci: null, done: true };
  return { replyUci: uciLine.length % 2 === 1 ? puzzle.solutionUci[uciLine.length]! : null, done: false };
}

export function correctPuzzleAnswer(puzzle: PuzzleLine, uciLine: string[]): boolean {
  if (puzzle.journal) return isCorrectJournalAnswer(puzzle.fen, puzzle.solutionUci, uciLine);
  if (uciLine.length !== puzzle.solutionUci.length) return false;
  let fen = puzzle.fen;
  try {
    for (const uci of uciLine) {
      if (!uciToMove(positionFromFen(fen), uci)) return false;
      fen = playUci(fen, uci);
    }
  } catch {
    return false;
  }
  return uciLine.every((uci, index) => uci === puzzle.solutionUci[index]) || positionFromFen(fen).isCheckmate();
}

function recordPracticeMiss(db: Db, time: TimeSource, puzzle: PracticeDefinition): Promise<void> {
  return recordFailedExercise(db, time, { id: puzzle.id, source: puzzle.theme === 'custom' ? 'CUSTOM' : 'PRACTICE',
    fen: puzzle.fen, rating: puzzle.rating, themes: [puzzle.theme], solutionUci: puzzle.solutionUci });
}

function rushData(runs: RushRuns, id: string): RushData {
  const run = Object.hasOwn(runs, id) ? runs[id] : undefined;
  if (!run) throw new Error('That puzzle rush could not be found.');
  return run;
}

const rushRemaining = (run: RushData, now: number): number => run.finishedAt ? 0 : Math.max(0, Date.parse(run.endsAt) - now);

function rushView(run: RushData, now: number): PracticeRushSession {
  const remainingMs = rushRemaining(run, now);
  const attempts = Object.values(run.results);
  const solved = attempts.filter((attempt) => attempt.correct).length;
  return { id: run.id, minutes: run.minutes, endsAt: run.endsAt, remainingMs, ended: remainingMs === 0, attempted: attempts.length, solved, score: solved };
}

/** All state lives in the account-bound profile, so full DB backup/restore carries practice with it. */
export class PracticeService {
  private puzzles: readonly PracticeDefinition[] = [];
  private median = 0;
  constructor(private readonly d: { db: Db; time: TimeSource; ids: IdSource; puzzles?: readonly PracticeDefinition[]; assertAnalysisAllowed?: (what:string)=>Promise<void> }) {
    if (d.puzzles) this.setBank(d.puzzles);
  }
  private setBank(bank: readonly PracticeDefinition[]): void {
    if (!bank?.length) throw new Error('The bundled practice puzzles are missing. Please install the complete app build.');
    this.puzzles = [...bank].sort((a, b) => a.id.localeCompare(b.id));
    this.median = [...bank].sort((a, b) => a.rating - b.rating)[Math.floor(bank.length / 2)]!.rating;
  }
  private async loadBank(): Promise<void> {
    if (this.puzzles.length) return;
    const bank = (await import('../../../content/learn/practice.json')).default;
    if (!this.puzzles.length) this.setBank(bank.puzzles as PracticeDefinition[]);
  }
  private async customAccess<T>(custom:boolean, fn:()=>Promise<T>):Promise<T> {
    const check=async()=>{if(custom){if(!this.d.assertAnalysisAllowed)throw new Error('Custom analysis exercises are unavailable until the live-game safety check is connected.');await this.d.assertAnalysisAllowed('Using a custom analysis exercise');}};
    await check();const value=await fn();await check();return value;
  }
  private async state(db = this.d.db): Promise<State> {
    await this.loadBank();
    const p = await ensureProfile(db, this.d.time), settings = parseJson<Record<string, unknown>>(p.settings, {});
    const median = this.median;
    return (settings.practice as State | undefined) ?? { rating: p.calibrated_puzzle_rating ?? median, served: {}, reviews: {}, done: [], playedDates: [], sessions: {}, recent: [] };
  }
  private async save(db: Db, state: State): Promise<void> {
    const p = (await getProfile(db))!, settings = parseJson<Record<string, unknown>>(p.settings, {});
    await db.run('UPDATE player_profile SET settings = ?, calibrated_puzzle_rating = ?, updated_at = ? WHERE id = 1',
      [JSON.stringify({ ...settings, practice: state }), state.rating, this.d.time.nowIso()]);
  }
  private async rushProgress(db = this.d.db): Promise<{ settings: Record<string, unknown>; runs: RushRuns }> {
    await this.loadBank();
    const profile = await ensureProfile(db, this.d.time);
    const settings = parseJson<Record<string, unknown>>(profile.settings, {});
    return { settings, runs: (settings.practiceRush as RushRuns | undefined) ?? {} };
  }
  private async saveRush(db: Db, settings: Record<string, unknown>, runs: RushRuns): Promise<void> {
    // Speed practice has its own evidence. Opening a rush before calibration must leave the overall rating unset.
    await db.run('UPDATE player_profile SET settings = ?, updated_at = ? WHERE id = 1',
      [JSON.stringify({ ...settings, practiceRush: runs }), this.d.time.nowIso()]);
  }
  private async definitions(db = this.d.db): Promise<PracticeDefinition[]> {
    await this.loadBank();
    const profile = await getProfile(db);
    const rows = await db.all<JournalRow & { game_id: string | null; san: string | null; player_reflection: string | null }>(
      `SELECT j.*,m.game_id,m.san,m.player_reflection FROM mistake_journal j LEFT JOIN game_moves m ON m.id=j.source_game_move_id WHERE j.is_mastered=0 AND ${ACTIVE_JOURNAL_GRADE}`,
    );
    const mistakes = rows.map((j): PracticeDefinition => {
      const line = parseJson<string[]>(j.best_line_uci, []), first = line[0]!, pos = positionFromFen(j.fen), move = uciToMove(pos, first);
      const piece = move && 'from' in move ? pos.board.get(move.from)?.role ?? 'piece' : 'piece';
      const san = uciLineToSan(j.fen, line, 1)[0] ?? 'the better move';
      return { id: `journal:${j.id}`, theme: 'mistake', fen: j.fen, rating: profile?.calibrated_puzzle_rating ?? 800,
        solutionUci: line, hints: [`Look at your ${piece}.`, `Look at square ${first.slice(2, 4)}.`, `Play ${san}.`], source: 'Your own finished game', verification: { sourceMoveId: j.source_game_move_id }, journal: j,
        ...(j.game_id ? { sourceGameId: j.game_id } : {}), ...(j.san ? { playedSan: j.san } : {}),
        ...(j.player_reflection ? { reflection: j.player_reflection } : {}) };
    });
    const customs=await db.all<{id:string;fen:string;rating:number;solution_uci:string;engine_source:string;analysis_depth:number}>('SELECT id,fen,rating,solution_uci,engine_source,analysis_depth FROM custom_exercises ORDER BY created_at,id');
    const exercises=customs.map((r):PracticeDefinition=>{
      const line=parseJson<string[]>(r.solution_uci,[]), first=line[0]!;
      const pos=positionFromFen(r.fen),move=uciToMove(pos,first),piece=move&&'from' in move?pos.board.get(move.from)?.role??'piece':'piece';
      return{id:`custom:${r.id}`,theme:'custom',fen:r.fen,rating:r.rating,solutionUci:line,hints:[`Look at your ${piece}.`,`Look at square ${first.slice(2,4)}.`,`Play ${uciLineToSan(r.fen,line,1)[0]}.`],source:r.engine_source,verification:{depth:r.analysis_depth}};
    });
    return [...this.puzzles, ...mistakes,...exercises];
  }
  private async puzzle(id: string, db = this.d.db): Promise<PracticeDefinition> {
    const p = (await this.definitions(db)).find((x) => x.id === id);
    if (!p) throw new Error('That puzzle could not be found. Choose another puzzle.');
    return p;
  }
  private view(p: PracticeDefinition): PracticePuzzle {
    return { id: p.id, fen: p.fen, playerColor: p.fen.split(' ')[1] === 'b' ? 'BLACK' : 'WHITE', rating: p.rating, theme: p.theme, moveCount: playerMoves(p),
      ...(p.sourceGameId ? { sourceGameId: p.sourceGameId } : {}), ...(p.playedSan ? { playedSan: p.playedSan } : {}),
      ...(p.reflection ? { reflection: p.reflection } : {}) };
  }
  async themes(): Promise<ThemeProgress[]> {
    const s = await this.state();
    return (Object.keys(PRACTICE_THEMES) as PracticeTheme[]).map((theme) => ({ theme, name: PRACTICE_THEMES[theme], total: this.puzzles.filter((p) => p.theme === theme).length,
      done: this.puzzles.filter((p) => p.theme === theme && s.done.includes(p.id)).length,
      rating: s.themeRatings?.[theme]?.rating ?? null, ratedAttempts: s.themeRatings?.[theme]?.attempts ?? 0 }));
  }
  async rating(): Promise<number> { return (await this.state()).rating; }
  async completedPuzzleIds():Promise<string[]> {
    const done=new Set((await this.state()).done);
    return [...new Set(this.puzzles.filter((p)=>done.has(p.id)&&p.theme!=='custom'&&p.theme!=='mistake').map((p)=>p.id.replace(/^lichess-/,'')))].sort();
  }
  private mateTurns(p: PracticeDefinition): number | null {
    const tags = (p.verification as {sourceThemes?:unknown[]})?.sourceThemes;
    const tag = Array.isArray(tags) ? tags.find((t) => typeof t === 'string' && /^mateIn[1-5]$/.test(t)) : undefined;
    return typeof tag === 'string' ? Number(tag.slice(6)) : p.theme === 'mateIn1' ? 1 : p.theme === 'mateIn2' ? 2 : null;
  }
  async checkmates(): Promise<{moves:number;total:number;done:number}[]> {
    const s = await this.state();
    return [1,2,3,4,5].map((moves) => ({moves,total:this.puzzles.filter((p)=>this.mateTurns(p)===moves).length,
      done:this.puzzles.filter((p)=>this.mateTurns(p)===moves&&s.done.includes(p.id)).length})).filter((g)=>g.total>0);
  }
  async startSurvival(): Promise<SurvivalState> {
    return this.d.db.transaction(async (tx) => {
      const s = await this.state(tx), id = this.d.ids.newId();
      const run:SurvivalState = {id,active:true,attempted:0,solved:0,score:0,targetRating:s.rating,lastPuzzleRating:0,endReason:null};
      s.survivals ??= {}; s.survivals[id]=run; await this.save(tx,s); return structuredClone(run);
    });
  }
  async survival(id: string): Promise<SurvivalState> {
    const run = (await this.state()).survivals?.[id];
    if (!run) throw new Error('Start a survival challenge first.'); return structuredClone(run);
  }
  openings(): OpeningCourse[] {
    return openingContent.courses.map((c) => ({ id: c.id, name: c.name, playerColor: c.playerColor as 'WHITE' | 'BLACK',
      lines: c.lines.map((l) => ({ id: l.id, name: l.name, fen: l.fen, playerColor: l.playerColor as 'WHITE' | 'BLACK' })) }));
  }
  async openingDemo(lineId:string):Promise<OpeningDemo> {
    if(!this.d.assertAnalysisAllowed)throw new Error('Opening demonstrations need the live-game safety check.');
    await this.d.assertAnalysisAllowed('Learning opening moves');
    const line=openingContent.courses.flatMap(course=>course.lines).find(item=>item.id===lineId);
    if(!line)throw new Error('Choose an opening line first.');
    if(!line.plies.length)throw new Error('This opening demonstration has no moves yet.');
    let fen=line.fen;
    const plies:OpeningDemo['plies']=line.plies.map(ply=>{
      const side=fen.split(' ')[1]==='b'?'BLACK':'WHITE';
      if(ply.fen!==fen||ply.playerColor!==side||!uciToMove(positionFromFen(fen),ply.uci)||uciLineToSan(fen,[ply.uci])[0]!==ply.san||!ply.reason.trim())throw new Error('This opening demonstration could not be prepared.');
      fen=playUci(fen,ply.uci);
      return{uci:ply.uci,san:ply.san,reason:ply.reason,playerColor:side};
    });
    // This read deliberately does not create a practice attempt, change a rating or mark a plan step complete.
    await this.d.assertAnalysisAllowed('Showing opening moves');
    return{lineId:line.id,fen:line.fen,playerColor:line.playerColor as 'WHITE'|'BLACK',plies};
  }
  async openingReply(lineId: string, uciLine: string[], playerColor?:'WHITE'|'BLACK'): Promise<{ correct: boolean; done: boolean; replyUci: string | null; expectedSan: string; reason: string }> {
    // Standalone content tests may omit this port. Real composition always supplies the full account/live guard.
    await this.d.assertAnalysisAllowed?.('Practising opening moves');
    const line = openingContent.courses.flatMap((c) => c.lines).find((l) => l.id === lineId);
    if (!line) throw new Error('Choose an opening line first.');
    const side=playerColor??line.playerColor;
    if(side!=='WHITE'&&side!=='BLACK')throw new Error('Choose White or Black for this opening.');
    if(!Array.isArray(uciLine)||uciLine.some(move=>typeof move!=='string')||uciLine.length>line.plies.length)throw new Error('This opening line is finished or its moves could not be read.');
    const result=(()=>{
      let fen=line.fen;
      for(let i=0;i<uciLine.length;i++){
        const expected=line.plies[i]!,pos=positionFromFen(fen),played=uciToMove(pos,uciLine[i]!);
        if(!played)throw new Error('That opening move is not legal here.');
        const book=uciToMove(pos,expected.uci);if(!book)throw new Error('This opening line could not be prepared.');
        // Chessground/keypad castling can use king-to-rook UCI; compare the same legal move, not raw spelling.
        if(played.from!==book.from||played.to!==book.to||played.promotion!==book.promotion)return{correct:false,done:true,replyUci:null,expectedSan:expected.san,reason:expected.reason};
        fen=playUci(fen,uciLine[i]!);
      }
      const next=line.plies[uciLine.length],reply=next&&next.playerColor!==side?next:null;
      const shown=reply??line.plies[uciLine.length-1];
      return{correct:true,done:uciLine.length+Number(!!reply)>=line.plies.length,replyUci:reply?.uci??null,expectedSan:'',reason:shown?.reason??''};
    })();
    await this.d.assertAnalysisAllowed?.('Showing opening feedback');
    return result;
  }
  endgameDrills(): EndgameDrill[] {
    const source = (id: string) => { const l = endgameContent.items.find((x) => x.id === id); if (!l?.positions[0]) throw new Error('A required ending is missing.'); return l; };
    const pawn = source('eg-key-squares'), lucena = source('eg-lucena'), philidor = source('eg-philidor-third-rank');
    return [
      { id: 'queen-king', name: 'King and queen against king', idea: 'Bring your king closer while your queen makes the safe space smaller.', fen: '4k3/8/8/8/8/8/8/3QK3 w - - 0 1', playerColor: 'WHITE', goal: 'WIN' },
      { id: 'rook-king', name: 'King and rook against king', idea: 'Your rook makes a wall. Bring your king up to help.', fen: '4k3/8/8/8/8/8/8/R3K3 w - - 0 1', playerColor: 'WHITE', goal: 'WIN' },
      { id: 'pawn-king', name: 'King and pawn against king', idea: 'Your king must win space in front of the pawn.', fen: pawn.positions[0]!.fen, playerColor: pawn.positions[0]!.side_to_move as 'WHITE' | 'BLACK', goal: pawn.goal as 'WIN' | 'DRAW' },
      { id: 'lucena', name: 'Lucena — build a bridge', idea: 'Put your rook where it can block checks while your king steps out.', fen: lucena.positions[0]!.fen, playerColor: lucena.positions[0]!.side_to_move as 'WHITE' | 'BLACK', goal: 'WIN' },
      { id: 'philidor', name: 'Philidor — hold the draw', idea: 'Keep the other king out, then check from behind when the pawn comes forward.', fen: philidor.positions[0]!.fen, playerColor: philidor.positions[0]!.side_to_move as 'WHITE' | 'BLACK', goal: 'DRAW' },
    ];
  }
  async endgameResult(drillId: string, gameId: string): Promise<{ complete: boolean; message: string }> {
    const drill = this.endgameDrills().find((d) => d.id === drillId);
    const game = await this.d.db.get<{ status: string; source: string; starting_fen: string; result: string; player_color: string }>('SELECT status, source, starting_fen, result, player_color FROM games WHERE id = ?', [gameId]);
    const norm = (fen: string) => fen.split(' ').slice(0, 4).join(' ');
    if (!drill || !game || game.source !== 'IN_APP_ENDGAME' || norm(game.starting_fen) !== norm(drill.fen) || game.player_color !== drill.playerColor) throw new Error('Finish the matching ending drill first.');
    const win = game.result === (game.player_color === 'WHITE' ? '1-0' : '0-1');
    const complete = game.status === 'COMPLETED' && (drill.goal === 'WIN' ? win : win || game.result === '1/2-1/2');
    return { complete, message: complete ? `Well done. You used ${drill.name}.` : `Keep practising ${drill.name}. ${drill.idea}` };
  }
  async mistakes(): Promise<PracticePuzzle[]> {
    const s = await this.state();
    return (await this.definitions()).filter((p) => p.journal && !s.done.includes(p.id)).map((p) => this.view(p));
  }
  async customs():Promise<PracticePuzzle[]> {
    return this.customAccess(true,async()=>{const s=await this.state();return(await this.definitions()).filter((p)=>p.theme==='custom'&&!s.done.includes(p.id)).map((p)=>this.view(p));});
  }
  async next(opts: PracticeOptions = {}): Promise<PracticePuzzle | null> {
    const { minRating, maxRating, minMoves, maxMoves } = opts;
    if (!validPracticeRange(minRating, maxRating, 0)) throw new Error('Choose a valid rating range.');
    if (!validPracticeRange(minMoves, maxMoves, 1)) throw new Error('Choose a valid move range.');
    const includesRating = minRating !== undefined || maxRating !== undefined;
    const custom=opts.customOnly || opts.area==='custom';
    return this.customAccess(!!custom,()=>this.d.db.transaction(async (tx) => {
      const s = await this.state(tx), session = opts.sessionId ? s.sessions[opts.sessionId] : null;
      if (opts.sessionId && opts.survivalId) throw new Error('Choose either timed practice or a survival challenge.');
      const survival = opts.survivalId ? s.survivals?.[opts.survivalId] : undefined;
      if (opts.survivalId && !survival) throw new Error('Start a survival challenge first.');
      if (survival && !survival.active) return null;
      if (opts.sessionId && !session) throw new Error('Start a timed session first.');
      if (session && Date.parse(session.endsAt) <= this.d.time.nowMs()) return null;
      const eligible = (await this.definitions(tx)).filter((p) =>
        p.rating >= (minRating ?? -Infinity) && p.rating <= (maxRating ?? Infinity) &&
        playerMoves(p) >= (minMoves ?? 0) && playerMoves(p) <= (maxMoves ?? Infinity) &&
        (!opts.theme || p.theme === opts.theme) && (!opts.area || p.theme === opts.area || detectPhase(p.fen) === opts.area)
        && (custom ? p.theme==='custom' : p.theme!=='custom')
        && (!opts.mistakesOnly || !!p.journal) && (!opts.sourceGameId || p.sourceGameId === opts.sourceGameId)
        && (!opts.mateIn || this.mateTurns(p)===opts.mateIn));
      const dueDate = (p: PracticeDefinition) => p.journal?.srs_next_review_at ?? s.reviews[p.id]?.dueAt;
      const due = eligible.filter((p) => !survival && dueDate(p) && !s.reviews[p.id]?.graduated && Date.parse(dueDate(p)!) <= this.d.time.nowMs())
        .sort((a, b) => dueDate(a)!.localeCompare(dueDate(b)!) || a.id.localeCompare(b.id));
      // Due reviews repair an earlier mistake and skip adaptive selection. In normal practice an explicit rating
      // filter sets the available range. Survival keeps its increasing difficulty target.
      const theme = opts.theme ?? (opts.area && isPracticeTheme(opts.area) ? opts.area : undefined);
      const themeRating = theme ? s.themeRatings?.[theme]?.rating : undefined;
      const targetRating = survival?.targetRating ?? themeRating ?? s.rating;
      const enforceAdaptiveBand = !custom && !opts.mistakesOnly && (Boolean(survival) || !includesRating);
      const pool = eligible.filter((p) => (!enforceAdaptiveBand || Math.abs(p.rating - targetRating) <= RATING_BAND) && !s.served[p.id]?.result && !s.reviews[p.id]
        && (!survival || !p.journal && p.rating>=survival.lastPuzzleRating)).sort((a,b)=>Math.abs(a.rating-targetRating)-Math.abs(b.rating-targetRating)||a.id.localeCompare(b.id));
      if (!due.length && !Object.values(opts).some(value => value !== undefined && value !== false) && s.recent.length) {
        // A missed or assisted theme gets twice the practice. Stable ties keep the closest rating first.
        const exposure = new Map<Attempt['theme'], number>();
        for (const a of s.recent) exposure.set(a.theme, (exposure.get(a.theme) ?? 0) + (a.correct ? 2 : 1));
        pool.sort((a,b) => (exposure.get(a.theme) ?? 0) - (exposure.get(b.theme) ?? 0));
      }
      const p = due[0] ?? (opts.dueOnly ? undefined : pool.find((x) => !s.done.includes(x.id)) ?? pool[0]);
      if (!p) { if (survival) { survival.active=false;survival.endReason='You finished the available challenges at this level.';await this.save(tx,s); } return null; }
      const previous = s.served[p.id];
      s.served[p.id] = { id: p.id, hints: previous && !previous.result ? previous.hints : 0, ...(opts.sessionId ? { sessionId: opts.sessionId } : {}), ...(opts.survivalId ? {survivalId:opts.survivalId} : {}) };
      await this.save(tx, s);
      return this.view(p);
    }));
  }
  async hint(puzzleId: string): Promise<{ level: 1 | 2 | 3; text: string; costPct: number }> {
    return this.customAccess(puzzleId.startsWith('custom:'),()=>this.d.db.transaction(async (tx) => {
      const s = await this.state(tx), p = await this.puzzle(puzzleId, tx), served = s.served[puzzleId];
      if (!served || served.result) throw new Error('Choose a puzzle before asking for a hint.');
      served.hints = Math.min(3, served.hints + 1);
      await this.save(tx, s);
      const level = served.hints as 1 | 2 | 3;
      return { level, text: p.hints[level - 1]!, costPct: HINT_COST[level] };
    }));
  }
  async reply(puzzleId: string, uciLine: string[]): Promise<{ replyUci: string | null; done: boolean }> {
    return this.customAccess(puzzleId.startsWith('custom:'),async()=>{
      const p = await this.puzzle(puzzleId), s = await this.state();
      if (!s.served[puzzleId] || s.served[puzzleId]?.result) throw new Error('Choose a puzzle first.');
      return puzzleReply(p, uciLine);
    });
  }
  async submit(puzzleId: string, uciLine: string[]): Promise<PracticeResult> {
    return this.customAccess(puzzleId.startsWith('custom:'),()=>this.d.db.transaction(async (tx) => {
      const s = await this.state(tx), served = s.served[puzzleId];
      if (!served) throw new Error('Choose a puzzle before sending an answer.');
      if (served.result) return served.result;
      const p = await this.puzzle(puzzleId, tx);
      const session = served.sessionId ? s.sessions[served.sessionId] : undefined;
      const survival = served.survivalId ? s.survivals?.[served.survivalId] : undefined;
      if (survival && !survival.active) throw new Error('This survival challenge is finished. Start another when you are ready.');
      if (session && Date.parse(session.endsAt) <= this.d.time.nowMs()) throw new Error('Time is up. Your earlier answers are saved.');
      const correct = correctPuzzleAnswer(p, uciLine);
      const cost = HINT_COST[served.hints] ?? 100, points = correct ? 100 - cost : 0;
      const ratingBefore = s.rating;
      // A full reveal still completes the puzzle; it is not evidence of an unassisted win.
      // User-assigned exercise levels are not independently measured rating evidence.
      if (p.theme !== 'custom') s.rating = eloUpdate(ratingBefore, p.rating, points / 100, RATING_K);
      if (isPracticeTheme(p.theme)) {
        const old = s.themeRatings?.[p.theme];
        s.themeRatings ??= {};
        s.themeRatings[p.theme] = { rating: eloUpdate(old?.rating ?? ratingBefore, p.rating, points / 100, RATING_K), attempts: (old?.attempts ?? 0) + 1 };
      }
      const old = s.reviews[puzzleId]; let dueAt: string | null = null, graduated = false;
      if (p.journal) {
        dueAt = p.journal.srs_next_review_at;
        // The immediate correction clears the Review card, but only a later due review trains long-term recall.
        if (this.d.time.nowMs() >= Date.parse(dueAt)) {
          const r = await submitJournal(tx, this.d.ids, this.d.time, p.journal.id, uciLine, 0, undefined, served.hints > 0);
          dueAt = r.mastered ? null : r.nextReviewAt; graduated = r.mastered;
        } else if (!correct) {
          await recordJournalMiss(tx, this.d.time, p.journal, p.solutionUci);
        }
      } else if (!correct || served.hints > 0 || old) {
        if (!correct) await recordPracticeMiss(tx, this.d.time, p);
        const clean = correct && served.hints === 0 ? (old?.clean ?? 0) + 1 : 0;
        graduated = clean >= 4;
        dueAt = graduated ? null : nextLocalDay(this.d.time.nowIso(), INTERVALS[Math.min(clean, 3)]!);
        s.reviews[puzzleId] = { clean, graduated, dueAt: dueAt ?? this.d.time.nowIso() };
      }
      if (correct && !s.done.includes(puzzleId)) s.done.push(puzzleId);
      const playedDate = localDate(this.d.time.nowIso());
      if (!s.playedDates.includes(playedDate)) s.playedDates.push(playedDate);
      if(p.theme!=='custom'){s.recent.push({ theme: p.theme, phase: detectPhase(p.fen), correct: correct && served.hints === 0 }); s.recent = s.recent.slice(-20);}
      if (session) { session.attempted++; if (correct) session.solved++; session.score += points; session.lastRating = s.rating; }
      if (survival) { survival.attempted++;survival.score+=points;
        if(correct){survival.solved++;survival.lastPuzzleRating=p.rating;survival.targetRating=Math.max(survival.targetRating+75,p.rating+75);}
        else {survival.active=false;survival.endReason='Good practice. Try another challenge when you are ready.';} }
      const result: PracticeResult = { correct, points, ratingBefore, ratingAfter: s.rating, dueAt, graduated, solutionSan: uciLineToSan(p.fen, p.solutionUci) };
      served.result = result; served.resultDate = playedDate;
      await this.save(tx, s);
      if(p.theme!=='custom')await tx.run("INSERT INTO rating_history (id, source, rating, recorded_at) VALUES (?, 'APP_PUZZLE', ?, ?)", [this.d.ids.newId(), s.rating, this.d.time.nowIso()]);
      return result;
    }));
  }
  async due(): Promise<PracticePuzzle[]> {
    const s = await this.state();
    const definitions = await this.definitions(), now = this.d.time.nowMs();
    return definitions.filter((p) => isDue(p, s, now)).map((p) => this.view(p));
  }
  /** Home needs a count, not every position, hint and move in the review queue. */
  async todaySummary(): Promise<{ due: number; streak: Awaited<ReturnType<PracticeService['streak']>> }> {
    const s = await this.state(), now = this.d.time.nowMs();
    const journal = await this.d.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM mistake_journal j WHERE j.is_mastered=0
       AND julianday(j.srs_next_review_at) <= julianday(?) AND ${ACTIVE_JOURNAL_GRADE}`,
      [new Date(now).toISOString()],
    );
    let due = Number(journal?.n ?? 0);
    for (const p of this.puzzles) if (isDue(p, s, now)) due++;
    return { due, streak: this.streakFrom(s) };
  }
  async startTimed(minutes: 5 | 10 | 20): Promise<PracticeSession> {
    if (![5, 10, 20].includes(minutes)) throw new Error('Choose 5, 10 or 20 minutes.');
    const id = this.d.ids.newId();
    await this.d.db.transaction(async (tx) => {
      const s = await this.state(tx);
      s.sessions[id] = { id, minutes, endsAt: new Date(this.d.time.nowMs() + minutes * 60000).toISOString(), startRating: s.rating, lastRating: s.rating, attempted: 0, solved: 0, score: 0 };
      await this.save(tx, s);
    });
    return this.timed(id);
  }
  async timed(id: string): Promise<PracticeSession> {
    const s = await this.state(), x = s.sessions[id];
    if (!x) throw new Error('That timed session could not be found.');
    const remainingMs = Math.max(0, Date.parse(x.endsAt) - this.d.time.nowMs());
    return { id, minutes: x.minutes, endsAt: x.endsAt, remainingMs, ended: remainingMs === 0, attempted: x.attempted, solved: x.solved, score: x.score, ratingChange: (x.lastRating ?? x.startRating) - x.startRating };
  }
  async startRush(minutes: 3 | 5): Promise<PracticeRushSession> {
    if (!RUSH_MINUTES.includes(minutes)) throw new Error('Choose a three- or five-minute puzzle rush.');
    return this.d.db.transaction(async (tx) => {
      const { settings, runs } = await this.rushProgress(tx);
      const { rating } = await this.state(tx);
      const id = this.d.ids.newId(), now = this.d.time.nowMs();
      const run: RushData = { id, minutes, endsAt: new Date(now + minutes * 60_000).toISOString(), targetRating: rating, puzzleId: null, results: {} };
      runs[id] = run;
      await this.saveRush(tx, settings, runs);
      return rushView(run, now);
    });
  }
  async rush(id: string): Promise<PracticeRushSession> {
    const { runs } = await this.rushProgress();
    return rushView(rushData(runs, id), this.d.time.nowMs());
  }
  async rushStats(): Promise<PracticeRushStats[]> {
    const { runs } = await this.rushProgress();
    const now = this.d.time.nowMs();
    const finished = Object.values(runs).reverse()
      .sort((a, b) => (b.finishedAt ?? b.endsAt).localeCompare(a.finishedAt ?? a.endsAt))
      .map((run) => rushView(run, now)).filter((run) => run.ended && run.attempted > 0);
    return RUSH_MINUTES.map((minutes) => {
      const runs = finished.filter((run) => run.minutes === minutes);
      const bestSolved = runs.reduce((best, run) => Math.max(best, run.solved), 0);
      return { minutes, runs: runs.length, bestSolved, lastSolved: runs[0]?.solved ?? null };
    });
  }
  async nextRush(id: string): Promise<PracticePuzzle | null> {
    return this.d.db.transaction(async (tx) => {
      const { settings, runs } = await this.rushProgress(tx), run = rushData(runs, id);
      if (!rushRemaining(run, this.d.time.nowMs())) return null;
      if (run.puzzleId !== null) return this.view(this.currentRushPuzzle(run, run.puzzleId));
      const next = this.puzzles.filter((p) => isPracticeTheme(p.theme) && !Object.hasOwn(run.results, p.id) && Math.abs(p.rating - run.targetRating) <= RATING_BAND)
        .sort((a, b) => Math.abs(a.rating - run.targetRating) - Math.abs(b.rating - run.targetRating) || a.id.localeCompare(b.id))[0];
      if (next) run.puzzleId = next.id;
      else run.finishedAt = this.d.time.nowIso();
      await this.saveRush(tx, settings, runs);
      return next ? this.view(next) : null;
    });
  }
  private currentRushPuzzle(run: RushData, puzzleId: string): PracticeDefinition {
    if (!rushRemaining(run, this.d.time.nowMs())) throw new Error('Time is up. Your earlier answers are saved.');
    if (run.puzzleId !== puzzleId) throw new Error('Answer the current puzzle in this rush.');
    const puzzle = this.puzzles.find((p) => p.id === puzzleId && isPracticeTheme(p.theme));
    if (!puzzle) throw new Error('The current puzzle is no longer available. Start a new rush.');
    return puzzle;
  }
  async replyRush(id: string, puzzleId: string, uciLine: string[]): Promise<{ replyUci: string | null; done: boolean }> {
    const { runs } = await this.rushProgress();
    return puzzleReply(this.currentRushPuzzle(rushData(runs, id), puzzleId), uciLine);
  }
  async submitRush(id: string, puzzleId: string, uciLine: string[]): Promise<PracticeRushAnswer> {
    return this.d.db.transaction(async (tx) => {
      const { settings, runs } = await this.rushProgress(tx), run = rushData(runs, id);
      if (Object.hasOwn(run.results, puzzleId)) return run.results[puzzleId]!;
      const puzzle = this.currentRushPuzzle(run, puzzleId);
      // The board plays the authored replies. An alternative final mate can score only after that continuation.
      const followsContinuation = uciLine.slice(0, -1).every((uci, index) => uci === puzzle.solutionUci[index]);
      const result = { correct: followsContinuation && correctPuzzleAnswer(puzzle, uciLine), solutionSan: uciLineToSan(puzzle.fen, puzzle.solutionUci) };
      run.results[puzzleId] = result;
      run.puzzleId = null;
      await this.saveRush(tx, settings, runs);
      if (!result.correct) await recordPracticeMiss(tx, this.d.time, puzzle);
      return result;
    });
  }
  async daily(): Promise<PracticePuzzle> {
    return this.d.db.transaction(async (tx) => {
      const date = localDate(this.d.time.nowIso()), s = await this.state(tx);
      // Stable calendar hash, stable bundled IDs: independent of install, account, rating and attempts.
      const p = this.puzzles[((Math.floor(dateOrdinal(date)) % this.puzzles.length) + this.puzzles.length) % this.puzzles.length]!;
      const current = s.served[p.id];
      // New answers carry their own date. Older receipts keep any known same-day credit intact.
      const completedEarlier = current?.result && (current.resultDate ? current.resultDate !== date : !s.playedDates.includes(date));
      const receiptDate = current?.resultDate ?? current?.dailyDate;
      if (!current || receiptDate && receiptDate !== date || completedEarlier) s.served[p.id] = { id: p.id, hints: 0, dailyDate: date };
      else {
        // Daily retains hints and same-day credit, but is never part of another challenge.
        current.dailyDate = date;
        delete current.sessionId;
        delete current.survivalId;
      }
      await this.save(tx, s);
      const dailyResult = s.served[p.id]?.result;
      return dailyResult ? { ...this.view(p), dailyResult } : this.view(p);
    });
  }
  async streak(): Promise<{ count: number; lastPlayedDate: string | null; missed: boolean; message: string }> {
    return this.streakFrom(await this.state());
  }
  private streakFrom(s: State) {
    const dates = [...new Set(s.playedDates)].sort(), lastPlayedDate = dates.at(-1) ?? null;
    const today = dateOrdinal(localDate(this.d.time.nowIso())), missed = lastPlayedDate !== null && today - dateOrdinal(lastPlayedDate) > 1;
    let count = 0;
    if (lastPlayedDate && !missed) { let day = dateOrdinal(lastPlayedDate); for (let i = dates.length - 1; i >= 0 && dateOrdinal(dates[i]!) === day; i--, day--) count++; }
    return { count, lastPlayedDate, missed, message: missed ? 'A new day is a fresh start. Try one puzzle when you are ready.' : count ? 'One puzzle at a time. Keep going when you feel ready.' : 'Try today’s puzzle to start your streak.' };
  }
  async weaknesses(): Promise<{ area: string; attempts: number; successRate: number }[]> {
    const s = await this.state(), groups = new Map<string, { attempts: number; wins: number }>();
    for (const a of s.recent.slice(-20)) for (const area of [a.theme, a.phase]) { const g = groups.get(area) ?? { attempts: 0, wins: 0 }; g.attempts++; g.wins += Number(a.correct); groups.set(area, g); }
    return [...groups].filter(([, g]) => g.attempts >= 5).map(([area, g]) => ({ area, attempts: g.attempts, successRate: g.wins / g.attempts }))
      .sort((a, b) => a.successRate - b.successRate || b.attempts - a.attempts || a.area.localeCompare(b.area)).slice(0, 2);
  }
}
