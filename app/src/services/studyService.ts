import { ChildNode, defaultGame, emptyHeaders, makePgn, parsePgn, type Node as PgnNode, type PgnNodeData } from 'chessops/pgn';
import { makeSan } from 'chessops/san';
import { makeFen } from 'chessops/fen';
import type { Db, IdSource, TimeSource } from '../shared/platform';
import type { AnalysisProvider, ExplorerPort } from '../shared/ports';
import type { AnalysisResult, Color, SearchLimits } from '../shared/types';
import { PlayerProfileRepo } from '../data/repositories/playerProfileRepo';
import { analysisLineIsLegal, analysisMatchesSource, collectAnalysisLabCandidates, readAnalysisLabSettings, readStudyEvaluationDetails,
  validateAnalysisLabSettings, type AnalysisLabSettings, type StudyEvaluationDetails } from '../domain/analysisLab';
import { parseJson } from '../domain/calibration';
import { readStudyMarks, validateStudyMarks, type StudyMark } from '../domain/studyMarks';
import { positionFromFen, uciToMove } from '../domain/featureExtractor';
import { stdUci, START_FEN } from '../domain/srsScheduler';
import { buildDossier, type Dossier } from '../domain/dossier';
import { extractResearchFeatures, normalizedResearchFen, pawnStructureSimilarity, positionSimilarity, RESEARCH_THEMES, sacrificeEvidence,
  type ResearchTheme, type SacrificeEvidence, type StrategicTheme } from '../domain/chessResearch';

export interface GameCollection { id: string; name: string; gameCount: number; createdAt: string }
export interface StudyGame { id: string; date: string; white: string; black: string; result: string; eco: string | null; opening: string | null }
export interface AnalysisStudy { id: string; title: string; rootFen: string; sourceGameId: string | null; createdAt: string; updatedAt: string }
/** cp/mate are always from White's perspective, including Black-to-move positions. */
export interface StudyEvaluation { source: string; label: string; cp: number | null; mate: number | null; depth: number; pvUci: string[]; at: string; details?: StudyEvaluationDetails }
export interface StudyNode { id: string; studyId: string; parentId: string | null; uci: string | null; san: string | null; fen: string; comment: string; evaluations: StudyEvaluation[]; marks?: StudyMark[] }
export interface StudyTree { study: AnalysisStudy; nodes: StudyNode[] }
export interface StudyBranch { fromPly: number; moves: string[] }
export interface GameFilter { collectionId?: string; player?: string; eco?: string; result?: string; fromDate?: string; toDate?: string }
export interface ResearchQuery extends GameFilter { theme?: StrategicTheme; pawnFen?: string; similarFen?: string; endgamesOnly?: boolean; sacrifice?: 'ANY' | SacrificeEvidence['piece']; limit?: number }
export interface ResearchHit { gameId: string; moveId: string; ply: number; fen: string; san: string; score: number; evidence: string[]; themes: ResearchTheme[]; sacrifice: SacrificeEvidence | null; game: StudyGame }
export interface ResearchResult { dataset: string; totalPositions: number; invalidPositions: number; matches: ResearchHit[] }
export interface OpeningTrend { period: string; eco: string; opening: string | null; games: number; whiteScore: number | null; sharePct: number }
export interface PlanExplorerResult { dataset: string; plans: { title: string; source: string; ideas: string[]; nodeId?: string; similarity: number }[]; moves: { san: string; uci: string; games: number; whiteScore: number | null }[] }
export interface CustomExercise { id: string; title: string; fen: string; rating: number; source: string }
export interface GuessState { id: string; gameId: string; fen: string; playerColor: Color; moveNumber: number; attempted: number; correct: number; done: boolean; sourceLabel: string }
export interface StudyDeps {
  db: Db; ids: IdSource; time: TimeSource; analysis: AnalysisProvider;
  limitedAnalysis?: (fen: string, limits: SearchLimits, elo: number) => Promise<AnalysisResult>;
  /** Must check every human/in-app/persisted-bot live lock; called again after asynchronous engine work. */
  assertAnalysisAllowed(what: string): Promise<void>;
  /** Captures the account before preflight; edit and cloud outbox entry commit on the supplied transaction. */
  mutation?<T>(edit:(tx:Db)=>Promise<T>,prepare?:()=>Promise<void>):Promise<T>;
  cloud?: { evaluate(fen: string, opts?: { multiPv?: number; interactive?: boolean }): Promise<AnalysisResult | null> };
  explorer?: ExplorerPort;
  /** Include only genuinely available analysis engines. A second Stockfish instance is not a second engine. */
  extraEngines?: { id: string; label: string; analyse: AnalysisProvider['analyse'] }[];
}
interface StudyRow { id: string; title: string; root_fen: string; source_game_id: string | null; created_at: string; updated_at: string }
interface NodeRow { id: string; study_id: string; parent_id: string | null; uci: string | null; san: string | null; fen: string; comment: string; marks_json?: string | null }
interface GameRow { id: string; started_at: string; player_color: Color; opponent_name: string; pgn_full: string | null; result: string; eco_code: string | null; opening_name: string | null }
interface GuessRow { id: string; game_id: string; player_color: Color; next_ply: number; first_try: number; attempted: number; correct: number; completed: number }
const DATASET = 'Your imported and saved games';
const studyView = (r: StudyRow): AnalysisStudy => ({ id: r.id, title: r.title, rootFen: r.root_fen, sourceGameId: r.source_game_id, createdAt: r.created_at, updatedAt: r.updated_at });
const nodeView = (r: NodeRow): StudyNode => ({ id: r.id, studyId: r.study_id, parentId: r.parent_id, uci: r.uci, san: r.san, fen: r.fen, comment: r.comment, evaluations: [], marks: readStudyMarks(r.marks_json) });
const safeText = (value: string, max: number, what: string): string => { const text = value.trim(); if (!text || text.length > max) throw new Error(`Give ${what} a name of 1 to ${max} letters.`); return text; };
function legalStep(fen: string, input: string): { uci: string; san: string; fen: string } {
  const pos = positionFromFen(fen), move = uciToMove(pos, input);
  if (!move) throw new Error('That move is not legal in this position.');
  const uci = stdUci(pos, move), san = makeSan(pos, move); pos.play(move);
  return { uci, san, fen: makeFen(pos.toSetup()) };
}

export class StudyService {
  constructor(private readonly d: StudyDeps) {}
  async collections(): Promise<GameCollection[]> {
    return (await this.d.db.all<{ id: string; name: string; created_at: string; n: number }>(`SELECT c.id,c.name,c.created_at,COUNT(g.game_id) AS n FROM game_collections c LEFT JOIN collection_games g ON g.collection_id=c.id GROUP BY c.id ORDER BY c.created_at,c.id`))
      .map((r) => ({ id: r.id, name: r.name, gameCount: r.n, createdAt: r.created_at }));
  }
  async createCollection(name: string): Promise<GameCollection> {
    const c = { id: this.d.ids.newId(), name: safeText(name, 80, 'your collection'), gameCount: 0, createdAt: this.d.time.nowIso() };
    await this.d.db.run('INSERT INTO game_collections(id,name,created_at) VALUES(?,?,?)', [c.id,c.name,c.createdAt]); return c;
  }
  async addGames(collectionId: string, gameIds: string[]): Promise<{ added: number }> {
    return this.d.db.transaction(async (tx) => {
      if (!(await tx.get('SELECT 1 FROM game_collections WHERE id=?', [collectionId]))) throw new Error('Choose an existing game collection.');
      let added = 0;
      for (const id of new Set(gameIds)) {
        if (!(await tx.get("SELECT 1 FROM games WHERE id=? AND status='COMPLETED'", [id]))) throw new Error('Only finished saved games can go in a collection.');
        added += (await tx.run('INSERT OR IGNORE INTO collection_games(collection_id,game_id,added_at) VALUES(?,?,?)', [collectionId,id,this.d.time.nowIso()])).changes;
      }
      return { added };
    });
  }
  async mergeCollections(targetId: string, sourceIds: string[]): Promise<{ added: number }> {
    return this.d.db.transaction(async (tx) => {
      for (const id of new Set([targetId,...sourceIds])) if (!(await tx.get('SELECT 1 FROM game_collections WHERE id=?', [id]))) throw new Error('One of those collections could not be found.');
      const r = await tx.run(`INSERT OR IGNORE INTO collection_games(collection_id,game_id,added_at) SELECT ?,game_id,? FROM collection_games WHERE collection_id IN(SELECT value FROM json_each(?))`, [targetId,this.d.time.nowIso(),JSON.stringify(sourceIds)]);
      return { added: r.changes };
    });
  }
  private async gameRows(filter: GameFilter = {}): Promise<GameRow[]> {
    const where = ["g.status='COMPLETED'"], params: unknown[] = [];
    if (filter.collectionId) { where.push('EXISTS(SELECT 1 FROM collection_games c WHERE c.game_id=g.id AND c.collection_id=?)'); params.push(filter.collectionId); }
    if (filter.eco) { if (!/^[A-E]\d{2}$/i.test(filter.eco)) throw new Error('Use an opening code such as C50.'); where.push('g.eco_code=?'); params.push(filter.eco.toUpperCase()); }
    if (filter.result) { if (!['1-0','0-1','1/2-1/2'].includes(filter.result)) throw new Error('Choose a win, loss or draw result.'); where.push('g.result=?'); params.push(filter.result); }
    for (const [key, op] of [['fromDate','>='],['toDate','<=']] as const) if (filter[key]) {
      const date = filter[key]!, ms = Date.parse(`${date}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0,10) !== date) throw new Error('Use a real date such as 2026-12-10.');
      where.push(`substr(g.started_at,1,10)${op}?`); params.push(filter[key]);
    }
    if (filter.fromDate && filter.toDate && filter.fromDate > filter.toDate) throw new Error('The starting date must come before the ending date.');
    const rows = await this.d.db.all<GameRow>(`SELECT g.id,g.started_at,g.player_color,g.opponent_name,g.pgn_full,g.result,g.eco_code,g.opening_name FROM games g WHERE ${where.join(' AND ')} ORDER BY g.started_at DESC,g.id`, params);
    if (!filter.player?.trim()) return rows;
    const query = filter.player.trim().toLowerCase();
    return rows.filter((r) => { const v = this.gameView(r); return v.white.toLowerCase().includes(query) || v.black.toLowerCase().includes(query); });
  }
  private gameView(r: GameRow): StudyGame {
    const headers = r.pgn_full ? parsePgn(r.pgn_full)[0]?.headers : undefined;
    return { id: r.id, date: r.started_at, white: headers?.get('White') ?? (r.player_color === 'WHITE' ? 'You' : r.opponent_name),
      black: headers?.get('Black') ?? (r.player_color === 'BLACK' ? 'You' : r.opponent_name), result: r.result, eco: r.eco_code, opening: r.opening_name };
  }
  async games(filter: GameFilter = {}): Promise<StudyGame[]> { return (await this.gameRows(filter)).map((r) => this.gameView(r)); }
  async studies(): Promise<AnalysisStudy[]> { return (await this.d.db.all<StudyRow>('SELECT * FROM analysis_studies ORDER BY updated_at DESC,id')).map(studyView); }
  private async study(id: string, db = this.d.db): Promise<StudyRow> {
    const r = await db.get<StudyRow>('SELECT * FROM analysis_studies WHERE id=?', [id]); if (!r) throw new Error('That saved analysis could not be found.'); return r;
  }
  private async node(studyId: string, id: string, db = this.d.db): Promise<NodeRow> {
    const r = await db.get<NodeRow>('SELECT * FROM analysis_nodes WHERE study_id=? AND id=?', [studyId,id]); if (!r) throw new Error('Choose a position from this saved analysis.'); return r;
  }
  async createStudy(input: { title: string; fen?: string; gameId?: string; branches?: StudyBranch[] }): Promise<AnalysisStudy> {
    const prepare = () => this.d.assertAnalysisAllowed('Setting up an analysis board');
    if (input.fen && input.gameId) throw new Error('Choose a game or a board position, rather than both.');
    const branches = input.branches ?? [];
    if (!Array.isArray(branches) || (branches.length && !input.gameId) ||
        branches.some(b => !b || !Number.isSafeInteger(b.fromPly) || b.fromPly < 0 ||
          !Array.isArray(b.moves) || !b.moves.length || b.moves.some(m => typeof m !== 'string'))) {
      throw new Error('Choose a line from the reviewed game.');
    }
    const title = safeText(input.title, 120, 'your analysis');
    const edit = async (tx: Db) => {
      if (await tx.get("SELECT 1 FROM games WHERE status='ACTIVE' LIMIT 1")) throw new Error('Finish the live game before saving analysis.');
      let rootFen = input.fen ?? START_FEN;
      if (input.gameId) {
        const g = await tx.get<{ starting_fen: string; status: string }>('SELECT starting_fen,status FROM games WHERE id=?', [input.gameId]);
        if (!g || g.status !== 'COMPLETED') throw new Error('Finish the game before opening its analysis.'); rootFen = g.starting_fen;
      }
      rootFen = makeFen(positionFromFen(rootFen).toSetup());
      const id = this.d.ids.newId(), rootId = this.d.ids.newId(), now = this.d.time.nowIso();
      await tx.run('INSERT INTO analysis_studies(id,title,root_fen,source_game_id,created_at,updated_at) VALUES(?,?,?,?,?,?)', [id,title,rootFen,input.gameId ?? null,now,now]);
      await tx.run('INSERT INTO analysis_nodes(id,study_id,fen,created_at) VALUES(?,?,?,?)', [rootId,id,rootFen,now]);
      if (input.gameId) {
        const moves = await tx.all<{ uci: string }>('SELECT uci FROM game_moves WHERE game_id=? ORDER BY ply', [input.gameId]);
        const main = [{ id: rootId, fen: rootFen }];
        const children = new Map<string, typeof main[number]>();
        const append = async (parent: typeof main[number], uci: string) => {
          const step = legalStep(parent.fen, uci);
          const key = parent.id + ':' + step.uci;
          const existing = children.get(key);
          if (existing) return existing;
          const node = { id: this.d.ids.newId(), fen: step.fen };
          await tx.run('INSERT INTO analysis_nodes(id,study_id,parent_id,uci,san,fen,created_at) VALUES(?,?,?,?,?,?,?)',
            [node.id,id,parent.id,step.uci,step.san,step.fen,now]);
          children.set(key, node);
          return node;
        };
        // Insert the played moves first so exported PGN keeps the game as its main line.
        for (const move of moves) main.push(await append(main[main.length - 1]!, move.uci));
        for (const branch of branches) {
          let parent = main[branch.fromPly];
          if (!parent) throw new Error('This line starts outside the game.');
          for (const uci of branch.moves) parent = await append(parent, uci);
        }
      }
      return studyView((await this.study(id, tx)));
    };
    // A committed save returns its receipt. Reading the board through tree() checks live play separately.
    if (this.d.mutation) return this.d.mutation(edit, prepare);
    await prepare();
    return this.d.db.transaction(edit);
  }
  async tree(studyId: string): Promise<StudyTree> {
    await this.d.assertAnalysisAllowed('Showing saved engine analysis');
    const study = await this.study(studyId), nodes = (await this.d.db.all<NodeRow>('SELECT * FROM analysis_nodes WHERE study_id=? ORDER BY created_at,rowid', [studyId])).map(nodeView);
    const evals = await this.d.db.all<{ node_id: string; source: string; label: string; cp: number | null; mate: number | null; depth: number; pv_uci: string; created_at: string; evaluation_details: string | null }>(
      `SELECT e.* FROM study_evaluations e JOIN analysis_nodes n ON n.id=e.node_id WHERE n.study_id=? AND NOT EXISTS (
        SELECT 1 FROM study_evaluations newer WHERE newer.node_id=e.node_id AND newer.source=e.source
        AND (newer.created_at,newer.rowid)>(e.created_at,e.rowid)) ORDER BY e.created_at,e.rowid`, [studyId]);
    const byId = new Map(nodes.map((n) => [n.id,n]));
    const labels = new Map(this.sources().map(({ id, label }) => [id, label]));
    for (const e of evals) {
      const node = byId.get(e.node_id)!;
      const details = e.evaluation_details === null ? undefined : readStudyEvaluationDetails(e.evaluation_details, node.fen);
      node.evaluations.push({ source: e.source, label: labels.get(e.source) ?? e.label, cp: e.cp, mate: e.mate, depth: e.depth,
        pvUci: parseJson(e.pv_uci, []), at: e.created_at, ...(details ? { details } : {}) });
    }
    await this.d.assertAnalysisAllowed('Showing saved engine analysis');
    return { study: studyView(study), nodes };
  }
  async addMove(studyId: string, parentNodeId: string, uci: string): Promise<StudyNode> {
    await this.d.assertAnalysisAllowed('Exploring an analysis move');
    const created = await this.d.db.transaction(async (tx) => {
      const parent = await this.node(studyId,parentNodeId,tx), step = legalStep(parent.fen,uci);
      const existing = await tx.get<NodeRow>('SELECT * FROM analysis_nodes WHERE study_id=? AND parent_id=? AND uci=?', [studyId,parentNodeId,step.uci]); if (existing) return nodeView(existing);
      const id = this.d.ids.newId(), now = this.d.time.nowIso();
      await tx.run('INSERT INTO analysis_nodes(id,study_id,parent_id,uci,san,fen,created_at) VALUES(?,?,?,?,?,?,?)', [id,studyId,parentNodeId,step.uci,step.san,step.fen,now]);
      await tx.run('UPDATE analysis_studies SET updated_at=? WHERE id=?', [now,studyId]);
      return nodeView(await this.node(studyId,id,tx));
    });
    await this.d.assertAnalysisAllowed('Showing an analysis move');
    return created;
  }
  async comment(studyId: string, nodeId: string, text: string): Promise<void> {
    if (text.length > 10000) throw new Error('Keep the note under 10,000 letters.');
    await this.node(studyId,nodeId);
    await this.d.db.run('UPDATE analysis_nodes SET comment=? WHERE study_id=? AND id=?', [text,studyId,nodeId]);
  }
  async saveMarks(studyId: string, nodeId: string, input: StudyMark[]): Promise<void> {
    const marks=validateStudyMarks(input);
    const prepare=async()=>{
      await this.d.assertAnalysisAllowed('Marking a saved analysis board');
      const node=await this.node(studyId,nodeId);positionFromFen(node.fen);
      await this.d.assertAnalysisAllowed('Saving board marks');
    };
    const edit=async(tx:Db)=>{
      // This transaction-level check closes the local-game race without reentering the outer DB guard.
      if (await tx.get("SELECT 1 FROM games WHERE status='ACTIVE' LIMIT 1")) throw new Error('Finish the live game before marking a saved board.');
      await this.node(studyId,nodeId,tx);
      await tx.run('UPDATE analysis_nodes SET marks_json=? WHERE study_id=? AND id=?',[marks.length?JSON.stringify(marks):null,studyId,nodeId]);
      await tx.run('UPDATE analysis_studies SET updated_at=? WHERE id=?',[this.d.time.nowIso(),studyId]);
    };
    if(this.d.mutation)return this.d.mutation(edit,prepare);
    await prepare();await this.d.db.transaction(edit);
  }
  async analysisSettings(): Promise<AnalysisLabSettings> {
    await this.d.assertAnalysisAllowed('Opening analysis settings');
    const profile = await new PlayerProfileRepo(this.d.db).get();
    return readAnalysisLabSettings(profile?.settings.analysis_lab);
  }
  async saveAnalysisSettings(input: AnalysisLabSettings): Promise<AnalysisLabSettings> {
    await this.d.assertAnalysisAllowed('Saving analysis settings');
    const settings = validateAnalysisLabSettings(input);
    await new PlayerProfileRepo(this.d.db).updateSettings({ analysis_lab: settings }, this.d.time.nowIso());
    return settings;
  }
  sources(): { id: string; label: string; available: boolean; detail: string }[] {
    return [{ id: 'STOCKFISH', label: 'Stockfish on this device', available: true, detail: 'Analyses on this device using your search settings.' },
      { id: 'LICHESS_CLOUD', label: 'Lichess shared Stockfish', available: !!this.d.cloud, detail: 'Lichess supplies the depth and available lines. Shared results may require an internet connection.' },
      ...(this.d.extraEngines ?? []).map((e) => ({ id: e.id, label: e.label, available: true, detail: 'A separately available analysis engine.' }))];
  }
  async evaluate(studyId: string, nodeId: string, opts: Partial<AnalysisLabSettings> & { source?: string } = {}): Promise<StudyEvaluation> {
    await this.d.assertAnalysisAllowed('Engine analysis');
    const node = await this.node(studyId,nodeId), source = opts.source ?? 'STOCKFISH', descriptor = this.sources().find((s) => s.id === source && s.available);
    if (!descriptor) throw new Error('That analysis source is not available on this phone.');
    const { strengthElo, ...limits } = validateAnalysisLabSettings(opts);
    const localStrength = source === 'STOCKFISH' ? strengthElo : null;
    if (localStrength !== null && !this.d.limitedAnalysis) throw new Error('Practice strength is unavailable on this device. Choose full strength.');
    await this.d.assertAnalysisAllowed('Engine analysis');
    const result = source === 'LICHESS_CLOUD' ? await this.d.cloud!.evaluate(node.fen, { multiPv: limits.multiPv, interactive: true }) : source === 'STOCKFISH'
      ? localStrength === null ? await this.d.analysis.analyse(node.fen, limits) : await this.d.limitedAnalysis!(node.fen, limits, localStrength)
      : await this.d.extraEngines!.find((e) => e.id === source)!.analyse(node.fen, limits);
    await this.d.assertAnalysisAllowed('Showing engine analysis');
    if (!result) throw new Error('Lichess has no shared answer for this position yet. Try Stockfish on this phone.');
    const unusable = 'The engine did not return a usable answer for this position. Try again.';
    if (!analysisMatchesSource(result.engine, source) || normalizedResearchFen(result.fen) !== normalizedResearchFen(node.fen)) throw new Error(unusable);
    const lines = collectAnalysisLabCandidates(node.fen, result.lines, limits.multiPv), line = lines[0];
    if (!line || line.multipv !== 1) throw new Error(unusable);
    const chosenUci = localStrength !== null && result.bestMove && analysisLineIsLegal(node.fen, [result.bestMove]) ? result.bestMove : null;
    const details: StudyEvaluationDetails = { engine: result.engine, engineVersion: result.engineVersion?.slice(0, 200) ?? null,
      requestedLines: limits.multiPv, strengthElo: localStrength, chosenUci, lines };
    const e: StudyEvaluation = { source, label: descriptor.label, cp: line.cp, mate: line.mate,
      depth: line.depth, pvUci: line.pvUci, at: this.d.time.nowIso(), details };
    await this.d.db.run('INSERT INTO study_evaluations(id,node_id,source,label,cp,mate,depth,pv_uci,created_at,evaluation_details) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [this.d.ids.newId(),nodeId,e.source,e.label,e.cp,e.mate,e.depth,JSON.stringify(e.pvUci),e.at,JSON.stringify(details)]);
    await this.d.assertAnalysisAllowed('Showing engine analysis');
    return e;
  }
  async exportFen(studyId: string, nodeId: string): Promise<string> {
    await this.d.assertAnalysisAllowed('Exporting an analysis position'); const node = await this.node(studyId,nodeId);
    await this.d.assertAnalysisAllowed('Exporting an analysis position'); return node.fen;
  }
  async createExercise(studyId: string, nodeId: string, opts: { title?: string; rating?: number; source?: string } = {}): Promise<CustomExercise> {
    const title = safeText(opts.title ?? 'My saved position',120,'your exercise'), rating = opts.rating ?? 800;
    if (!Number.isInteger(rating) || rating < 100 || rating > 3500) throw new Error('Choose a practice level from 100 to 3500. It is an estimate, not a measured puzzle rating.');
    const evaluation = await this.evaluate(studyId,nodeId,{ source:opts.source }), node = await this.node(studyId,nodeId);
    const line = evaluation.pvUci.slice(0,9); if (line.length % 2 === 0) line.pop();
    if (!line.length) throw new Error('The engine has no legal continuation to practise here. Choose another position.');
    await this.d.assertAnalysisAllowed('Saving an engine exercise');
    const id = this.d.ids.newId();
    await this.d.db.run('INSERT INTO custom_exercises(id,title,fen,solution_uci,rating,source_study_id,source_node_id,engine_source,analysis_depth,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [id,title,node.fen,JSON.stringify(line),rating,studyId,nodeId,evaluation.label,evaluation.depth,this.d.time.nowIso()]);
    return {id,title,fen:node.fen,rating,source:evaluation.label};
  }
  private async guessView(row: GuessRow, db = this.d.db): Promise<GuessState> {
    const move = await db.get<{fen_before:string}>('SELECT fen_before FROM game_moves WHERE game_id=? AND ply=?',[row.game_id,row.next_ply]);
    const last = !move ? await db.get<{fen_after:string}>('SELECT fen_after FROM game_moves WHERE game_id=? ORDER BY ply DESC LIMIT 1',[row.game_id]) : undefined;
    if (!move && !last) throw new Error('This game has no recorded moves to recall.');
    return {id:row.id,gameId:row.game_id,fen:move?.fen_before ?? last!.fen_after,playerColor:row.player_color,moveNumber:Math.ceil(row.next_ply/2),
      attempted:row.attempted,correct:row.correct,done:!!row.completed,sourceLabel:'The move played in your saved game; it may not be the engine’s best move.'};
  }
  async startGuess(gameId: string, playerColor: Color = 'WHITE'): Promise<GuessState> {
    await this.d.assertAnalysisAllowed('Recalling a saved game');
    if (!['WHITE','BLACK'].includes(playerColor)) throw new Error('Choose White or Black.');
    const result = await this.d.db.transaction(async(tx)=>{
      if (!await tx.get("SELECT 1 FROM games WHERE id=? AND status='COMPLETED'",[gameId])) throw new Error('Choose a finished saved game.');
      const move = await tx.get<{ply:number}>('SELECT ply FROM game_moves WHERE game_id=? AND side=? ORDER BY ply LIMIT 1',[gameId,playerColor]);
      if (!move) throw new Error('This game has no recorded moves for that side.');
      const row:GuessRow={id:this.d.ids.newId(),game_id:gameId,player_color:playerColor,next_ply:move.ply,first_try:1,attempted:0,correct:0,completed:0},now=this.d.time.nowIso();
      await tx.run('INSERT INTO guess_sessions(id,game_id,player_color,next_ply,created_at,updated_at) VALUES(?,?,?,?,?,?)',[row.id,gameId,playerColor,move.ply,now,now]);
      return this.guessView(row,tx);
    });
    await this.d.assertAnalysisAllowed('Showing saved-game recall'); return result;
  }
  async guessState(id: string): Promise<GuessState> {
    await this.d.assertAnalysisAllowed('Showing saved-game recall');
    const row = await this.d.db.get<GuessRow>('SELECT * FROM guess_sessions WHERE id=?',[id]);
    if (!row) throw new Error('Start a saved-game recall session first.');
    const state = await this.guessView(row); await this.d.assertAnalysisAllowed('Showing saved-game recall'); return state;
  }
  async guess(id: string, uci: string): Promise<{correct:boolean;expectedSan:string;explanation:string;state:GuessState}> {
    await this.d.assertAnalysisAllowed('Checking a recalled move');
    const result = await this.d.db.transaction(async(tx)=>{
      const row = await tx.get<GuessRow>('SELECT * FROM guess_sessions WHERE id=?',[id]);
      if (!row || row.completed) throw new Error('Start another saved-game recall session.');
      const move = await tx.get<{uci:string;san:string;fen_before:string}>('SELECT uci,san,fen_before FROM game_moves WHERE game_id=? AND ply=?',[row.game_id,row.next_ply]);
      if (!move) throw new Error('The recorded move could not be found.');
      const step = legalStep(move.fen_before,uci), correct = step.uci === legalStep(move.fen_before,move.uci).uci;
      if(row.first_try){row.attempted++;if(correct)row.correct++;} row.first_try=0;
      if(correct){const next=await tx.get<{ply:number}>('SELECT ply FROM game_moves WHERE game_id=? AND side=? AND ply>? ORDER BY ply LIMIT 1',[row.game_id,row.player_color,row.next_ply]);
        row.next_ply=next?.ply ?? row.next_ply+2;row.completed=Number(!next);row.first_try=1;}
      await tx.run('UPDATE guess_sessions SET next_ply=?,first_try=?,attempted=?,correct=?,completed=?,updated_at=? WHERE id=?',
        [row.next_ply,row.first_try,row.attempted,row.correct,row.completed,this.d.time.nowIso(),id]);
      return {correct,expectedSan:move.san,explanation:`The recorded move was ${move.san}. Compare what it attacks, protects or develops with your choice. This recalls the game rather than certifying its move as best.`,state:await this.guessView(row,tx)};
    });
    await this.d.assertAnalysisAllowed('Showing recalled-move feedback'); return result;
  }
  async exportPgn(studyId: string): Promise<string> {
    const tree = await this.tree(studyId), root = tree.nodes.find((n) => n.parentId === null)!;
    const game = defaultGame<PgnNodeData>(emptyHeaders); game.headers.set('Event', tree.study.title); game.headers.set('Result','*');
    if (root.fen !== START_FEN) { game.headers.set('SetUp','1'); game.headers.set('FEN',root.fen); }
    const stack: { parent: PgnNode<PgnNodeData>; id: string }[] = [{ parent: game.moves, id: root.id }];
    while (stack.length) {
      const next = stack.pop()!;
      for (const n of tree.nodes.filter((node) => node.parentId === next.id)) {
        const evaluation = n.evaluations[0], note = [n.comment, evaluation ? `[%eval ${evaluation.mate === null ? (evaluation.cp! / 100).toFixed(2) : `#${evaluation.mate}`},${evaluation.depth}]` : ''].filter(Boolean).join(' ');
        const child = new ChildNode<PgnNodeData>({ san: n.san!, ...(note ? { comments: [note] } : {}) }); next.parent.children.push(child); stack.push({ parent: child, id: n.id });
      }
    }
    return makePgn(game);
  }
  async research(query: ResearchQuery = {}): Promise<ResearchResult> {
    await this.d.assertAnalysisAllowed('Researching recorded chess positions');
    if (query.theme && !(query.theme in RESEARCH_THEMES)) throw new Error('Choose one of the listed strategic ideas.');
    if (query.pawnFen) positionFromFen(query.pawnFen); if (query.similarFen) positionFromFen(query.similarFen);
    const games = await this.gameRows(query), views = new Map(games.map((g) => [g.id,this.gameView(g)])), matches: ResearchHit[] = [];
    const limit = Math.max(1,Math.min(200,Math.floor(query.limit ?? 40))); let totalPositions = 0, invalidPositions = 0;
    for (let offset = 0; ; offset += 1000) {
      const rows = await this.d.db.all<{ id: string; game_id: string; ply: number; side: Color; fen_before: string; san: string; after_reply: string | null; win_prob_drop: number | null }>(
        `SELECT m.id,m.game_id,m.ply,m.side,m.fen_before,m.san,m.win_prob_drop,(SELECT r.fen_after FROM game_moves r WHERE r.game_id=m.game_id AND r.ply=m.ply+1) AS after_reply
         FROM game_moves m WHERE m.game_id IN(SELECT value FROM json_each(?)) ORDER BY m.game_id,m.ply LIMIT 1000 OFFSET ?`, [JSON.stringify(games.map((g) => g.id)),offset]);
      for (const r of rows) {
        totalPositions++; let f: ReturnType<typeof extractResearchFeatures>;
        try { f = extractResearchFeatures(r.fen_before); } catch { invalidPositions++; continue; }
        if (query.endgamesOnly && f.phase !== 'ENDGAME' || query.theme && !f.themes.some((t) => t.id === query.theme)) continue;
        let sacrifice: SacrificeEvidence | null = null;
        if (query.sacrifice) { if (!r.after_reply) continue; try { sacrifice = sacrificeEvidence(r.fen_before,r.after_reply,r.side,r.win_prob_drop); } catch { invalidPositions++; continue; }
          if (!sacrifice || query.sacrifice !== 'ANY' && sacrifice.piece !== query.sacrifice) continue; }
        const scores: number[] = [], evidence = f.themes.filter((t) => !query.theme || t.id === query.theme).map((t) => `${t.label}: ${t.squares.join(', ')}`);
        if (query.pawnFen) { const s = pawnStructureSimilarity(query.pawnFen,r.fen_before); scores.push(s); evidence.push(`Pawn formation match: ${Math.round(s*100)}%.`); }
        if (query.similarFen) { const s = positionSimilarity(query.similarFen,r.fen_before); scores.push(s); evidence.push(`Board similarity: ${Math.round(s*100)}%. This is not a winning-chance prediction.`); }
        if (sacrifice) evidence.push(sacrifice.explanation);
        const score = Math.round(100*(scores.length ? scores.reduce((a,b) => a+b,0)/scores.length : 1));
        matches.push({ gameId: r.game_id, moveId: r.id, ply: r.ply, fen: r.fen_before, san: r.san, score, evidence, themes: f.themes, sacrifice, game: views.get(r.game_id)! });
      }
      matches.sort((a,b) => b.score-a.score || b.game.date.localeCompare(a.game.date) || a.ply-b.ply); matches.splice(limit);
      if (rows.length < 1000) break;
    }
    await this.d.assertAnalysisAllowed('Showing recorded-position research');
    return { dataset: DATASET, totalPositions, invalidPositions, matches };
  }
  async openingTrends(filter: { collectionId?: string; eco?: string } = {}): Promise<OpeningTrend[]> {
    const games = await this.gameRows({ collectionId: filter.collectionId }), groups = new Map<string,{ period: string; eco: string; opening: string | null; games: number; points: number; scored: number }>(), totals = new Map<string,number>();
    if (filter.eco && !/^[A-E]\d{2}$/i.test(filter.eco)) throw new Error('Use an opening code such as C50.');
    for (const g of games) { const period = g.started_at.slice(0,7), eco = g.eco_code ?? 'Unclassified', key = `${period}|${eco}`;
      const v = groups.get(key) ?? { period,eco,opening:g.opening_name,games:0,points:0,scored:0 }; v.games++; totals.set(period,(totals.get(period)??0)+1);
      if (g.result !== '*') { v.points += g.result === '1-0' ? 1 : g.result === '1/2-1/2' ? 0.5 : 0; v.scored++; } groups.set(key,v); }
    return [...groups.values()].filter((g) => !filter.eco || g.eco === filter.eco.toUpperCase()).map((g) => ({ period:g.period,eco:g.eco,opening:g.opening,games:g.games,whiteScore:g.scored?g.points/g.scored:null,sharePct:100*g.games/totals.get(g.period)! })).sort((a,b) => a.period.localeCompare(b.period) || b.games-a.games);
  }
  async plans(fen: string, filter: { collectionId?: string } = {}): Promise<PlanExplorerResult> {
    await this.d.assertAnalysisAllowed('Exploring plans for a position'); positionFromFen(fen);
    const key = normalizedResearchFen(fen), plans: PlanExplorerResult['plans'] = [];
    const reps = await this.d.db.all<{ id: string; fen_before: string; concept_briefing: string }>('SELECT id,fen_before,concept_briefing FROM repertoire_nodes');
    for (const n of reps) if (normalizedResearchFen(n.fen_before) === key) { const b = parseJson<Record<string,unknown>>(n.concept_briefing,{});
      const ideas = ['pawn_breaks','ideal_piece_squares','good_trades','opponent_threats'].flatMap((k) => Array.isArray(b[k]) ? (b[k] as unknown[]).filter((v):v is string => typeof v==='string') : []);
      if (ideas.length) plans.push({ title:'Your preparation for this position',source:'Your repertoire',ideas,nodeId:n.id,similarity:1 }); }
    const guides = await this.d.db.all<{ title: string; body: string }>("SELECT title,body FROM content_items WHERE content_type='STRUCTURE_GUIDE' AND published=1");
    for (const g of guides) { const b = parseJson<{ summary?:string; plans?:Record<string,string[]>; positions?:{fen:string}[] }>(g.body,{});
      const similarity = Math.max(0,...(b.positions??[]).map((p) => pawnStructureSimilarity(fen,p.fen)));
      if (similarity >= 0.6) { const side = fen.split(' ')[1] === 'b' ? 'black':'white', ideas = b.plans?.[side] ?? (b.summary?[b.summary]:[]);
        if (ideas.length) plans.push({ title:g.title,source:'Bundled pawn-formation guide',ideas,similarity }); } }
    const rows = await this.gameRows(filter), ids = rows.map((g) => g.id), results = new Map(rows.map((g) => [g.id,g.result]));
    const moves = await this.d.db.all<{ fen_before:string;san:string;uci:string;game_id:string }>('SELECT fen_before,san,uci,game_id FROM game_moves WHERE game_id IN(SELECT value FROM json_each(?))',[JSON.stringify(ids)]);
    const byMove = new Map<string,{san:string;uci:string;games:Set<string>;points:number;scored:number}>();
    for (const m of moves) if (normalizedResearchFen(m.fen_before)===key) { const v = byMove.get(m.uci)??{san:m.san,uci:m.uci,games:new Set(),points:0,scored:0};
      if (!v.games.has(m.game_id)) { v.games.add(m.game_id); const r=results.get(m.game_id); if(r&&r!=='*'){v.points+=r==='1-0'?1:r==='1/2-1/2'?0.5:0;v.scored++;} } byMove.set(m.uci,v); }
    await this.d.assertAnalysisAllowed('Showing position plans');
    return { dataset:DATASET,plans:plans.sort((a,b)=>b.similarity-a.similarity).slice(0,8),moves:[...byMove.values()].map((m)=>({san:m.san,uci:m.uci,games:m.games.size,whiteScore:m.scored?m.points/m.scored:null})).sort((a,b)=>b.games-a.games) };
  }
  async playerDossier(name: string, filter: { collectionId?: string } = {}): Promise<Dossier> {
    const rows = await this.gameRows({...filter,player:name}), pgn = rows.map((g)=>g.pgn_full??'').filter(Boolean).join('\n\n');
    if (!pgn) throw new Error('No imported games with player names were found for this player. Import a PGN first.');
    return buildDossier(this.d.db,this.d.ids,this.d.time,{opponentName:name,pgnText:pgn});
  }
  async openingExplorer(fen: string): Promise<{ source: string; data: Awaited<ReturnType<ExplorerPort['lookup']>> }> {
    await this.d.assertAnalysisAllowed('Opening statistics'); positionFromFen(fen);
    if (!this.d.explorer) throw new Error('Link Lichess to load its opening statistics. Your saved-game plans are still available.');
    const data = await this.d.explorer.lookup('lichess',fen,{speeds:['rapid','classical']});
    await this.d.assertAnalysisAllowed('Showing opening statistics'); return {source:'Free Lichess opening statistics',data};
  }
}
