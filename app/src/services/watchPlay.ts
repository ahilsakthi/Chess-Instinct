import { makeFen } from 'chessops/fen';
import { makeSan } from 'chessops/san';
import { BOT_PRESETS, type BotPreset } from '../engine/beginnerOpponent';
import { evaluateDrawState, positionFromFen } from '../domain/drawRules';
import { uciToMove } from '../domain/featureExtractor';
import { stdUci } from '../domain/srsScheduler';
import type { Db, IdSource, TimeSource } from '../shared/platform';
import type { EngineMoveProvider, MoveDecision } from '../shared/ports';
import type { StudyService } from './studyService';

export interface WatchState {
  id: string; studyId: string; nodeId: string; fen: string; whiteBotId: string; blackBotId: string;
  status: 'PAUSED' | 'RUNNING' | 'COMPLETED'; result: '*' | '1-0' | '0-1' | '1/2-1/2'; reason: string | null; plies: number;
}
interface Row extends Record<string, unknown> {
  id: string; study_id: string; node_id: string; fen: string; white_bot_id: string; black_bot_id: string;
  status: WatchState['status']; result: WatchState['result']; reason: string | null; plies: number; generation: number; owner_token: string | null;
}
interface WatchDeps {
  db: Db; ids: IdSource; time: TimeSource; engine: EngineMoveProvider;
  study: Pick<StudyService, 'createStudy' | 'tree' | 'addMove'>;
  assertAnalysisAllowed(what: string): Promise<void>;
}
const view = (r: Row): WatchState => ({ id: r.id,studyId: r.study_id,nodeId: r.node_id,fen: r.fen,whiteBotId: r.white_bot_id,blackBotId: r.black_bot_id,status: r.status,result: r.result,reason: r.reason,plies: r.plies });

/** Computer-versus-computer is a saved analysis branch, with no personal game, score or rating. */
export class WatchPlay {
  private readonly owner: string;
  private readonly pending = new Map<string, Promise<WatchState>>();
  constructor(private readonly d: WatchDeps) { this.owner = d.ids.newId(); }
  private async row(id: string, db = this.d.db): Promise<Row> {
    const r = await db.get<Row>('SELECT w.*,n.fen FROM watch_sessions w JOIN analysis_nodes n ON n.id=w.node_id WHERE w.id=?', [id]);
    if (!r) throw new Error('This computer game could not be found. Start another.'); return r;
  }
  async start(input: { whiteBotId: string; blackBotId: string; fen?: string }): Promise<WatchState> {
    await this.d.assertAnalysisAllowed('Watching computer play');
    const white = BOT_PRESETS.find((b) => b.id === input.whiteBotId), black = BOT_PRESETS.find((b) => b.id === input.blackBotId);
    if (!white || !black) throw new Error('Choose a computer for each side.');
    if (input.fen) positionFromFen(input.fen); // Validate before creating any saved content.
    const label = (bot: BotPreset) => bot.name === 'Stockfish' && !bot.fullStrength ? `${bot.name} ${bot.rating}` : bot.name;
    const study = await this.d.study.createStudy({ title: `${label(white)} vs ${label(black)}`, ...(input.fen ? { fen: input.fen } : {}) });
    const tree = await this.d.study.tree(study.id), root = tree.nodes.find((n) => n.parentId === null)!;
    const id = this.d.ids.newId(), now = this.d.time.nowIso();
    const end = evaluateDrawState([root.fen]).automatic;
    await this.d.db.run(`INSERT INTO watch_sessions(id,study_id,node_id,white_bot_id,black_bot_id,status,result,reason,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`, [id,study.id,root.id,white.id,black.id,end ? 'COMPLETED' : 'PAUSED',end === 'CHECKMATE' ? root.fen.split(' ')[1] === 'w' ? '0-1' : '1-0' : end ? '1/2-1/2' : '*',end ? this.reason(end) : null,now,now]);
    return this.current(id);
  }
  async current(id: string): Promise<WatchState> {
    await this.d.assertAnalysisAllowed('Showing computer play');
    let r = await this.row(id);
    // A new app instance never silently restarts a persisted simulation.
    if (r.status === 'RUNNING' && r.owner_token !== this.owner) {
      await this.d.db.run("UPDATE watch_sessions SET status='PAUSED',generation=generation+1,owner_token=NULL,updated_at=? WHERE id=? AND owner_token IS ?", [this.d.time.nowIso(),id,r.owner_token]); r = await this.row(id);
    }
    return view(r);
  }
  async pause(id: string): Promise<WatchState> {
    await this.d.db.run("UPDATE watch_sessions SET status='PAUSED',generation=generation+1,owner_token=NULL,updated_at=? WHERE id=? AND status!='COMPLETED'", [this.d.time.nowIso(),id]);
    return this.current(id);
  }
  async resume(id: string): Promise<WatchState> {
    await this.d.assertAnalysisAllowed('Starting computer play');
    await this.d.db.run("UPDATE watch_sessions SET status='RUNNING',generation=generation+1,owner_token=?,updated_at=? WHERE id=? AND status!='COMPLETED'", [this.owner,this.d.time.nowIso(),id]);
    return this.current(id);
  }
  async stop(id: string): Promise<WatchState> {
    await this.d.db.run("UPDATE watch_sessions SET status='COMPLETED',result='*',reason='Stopped. The moves are saved in your analysis.',generation=generation+1,owner_token=NULL,updated_at=? WHERE id=? AND status!='COMPLETED'", [this.d.time.nowIso(),id]);
    return this.current(id);
  }
  step(id: string): Promise<WatchState> {
    const existing = this.pending.get(id); if (existing) return existing;
    const operation = this.play(id).finally(() => { this.pending.delete(id); });
    this.pending.set(id,operation); return operation;
  }
  private async play(id: string): Promise<WatchState> {
    await this.d.assertAnalysisAllowed('Computer move');
    const r = await this.row(id);
    if (r.status !== 'RUNNING' || r.owner_token !== this.owner) return this.current(id);
    const tree = await this.d.study.tree(r.study_id), byId = new Map(tree.nodes.map((n) => [n.id,n]));
    const history: string[] = []; let node = byId.get(r.node_id);
    while (node) { history.unshift(node.fen); node = node.parentId ? byId.get(node.parentId) : undefined; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let decision: MoveDecision;
    try {
      // Bound an unresponsive engine; a late result never gains a second route into the tree.
      decision = await Promise.race([this.d.engine.chooseMove({ fen: r.fen,casualBotId: r.fen.split(' ')[1] === 'w' ? r.white_bot_id : r.black_bot_id,
        profile: 'LADDER_SPARRING_HUMANLIKE',mode: 'COACHING',history,remainingMs: 30000 }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The computer took too long. Resume to try again.')),15000); })]);
      await this.d.assertAnalysisAllowed('Showing the computer move');
      await this.d.db.transaction(async (tx) => {
        const latest = await this.row(id,tx);
        if (latest.generation !== r.generation || latest.status !== 'RUNNING' || latest.owner_token !== this.owner || latest.node_id !== r.node_id) return;
        const pos = positionFromFen(r.fen), move = uciToMove(pos,decision.uci);
        if (!move) throw new Error('The computer returned an illegal move. Resume to try again.');
        const uci = stdUci(pos,move), san = makeSan(pos,move); pos.play(move); const fen = makeFen(pos.toSetup());
        let child = await tx.get<{ id: string }>('SELECT id FROM analysis_nodes WHERE study_id=? AND parent_id=? AND uci=?', [r.study_id,r.node_id,uci]);
        if (!child) { child = { id: this.d.ids.newId() }; await tx.run('INSERT INTO analysis_nodes(id,study_id,parent_id,uci,san,fen,created_at) VALUES(?,?,?,?,?,?,?)', [child.id,r.study_id,r.node_id,uci,san,fen,this.d.time.nowIso()]); }
        const end = evaluateDrawState([...history,fen]).automatic;
        const result = end === 'CHECKMATE' ? pos.turn === 'white' ? '0-1' : '1-0' : end ? '1/2-1/2' : '*';
        await tx.run('UPDATE watch_sessions SET node_id=?,plies=plies+1,status=?,result=?,reason=?,updated_at=? WHERE id=?', [child.id,end ? 'COMPLETED' : 'RUNNING',result,end ? this.reason(end) : null,this.d.time.nowIso(),id]);
        await tx.run('UPDATE analysis_studies SET updated_at=? WHERE id=?', [this.d.time.nowIso(),r.study_id]);
      });
      return this.current(id);
    } catch (error) {
      await this.d.db.run("UPDATE watch_sessions SET status='PAUSED',generation=generation+1,owner_token=NULL WHERE id=? AND generation=? AND status='RUNNING'", [id,r.generation]);
      throw error;
    } finally { if (timer) clearTimeout(timer); }
  }
  private reason(end: string): string {
    return ({ CHECKMATE: 'Checkmate.',STALEMATE: 'Draw by stalemate.',INSUFFICIENT_MATERIAL: 'Draw. Neither side can checkmate.',SEVENTY_FIVE_MOVE: 'Draw by the 75-move rule.',FIVEFOLD: 'Draw by fivefold repetition.' } as Record<string,string>)[end] ?? 'Finished.';
  }
}
