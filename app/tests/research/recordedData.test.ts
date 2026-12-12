import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { freshDb } from '../shared/testDb';
import { FakeTime, insertGame, seqIds } from '../training/helpers';
import { StudyService } from '../../src/services/studyService';
import { applyUci, uciToSan } from '../../src/domain/featureExtractor';

async function recorded() {
  const db=await freshDb();await db.exec(readFileSync(new URL('../../src/data/migrations/009_analysis_research.sql',import.meta.url),'utf8'));
  const first='4k3/8/8/8/2P1P3/2P5/8/4K3 w - - 0 1',second='4k3/8/8/8/2PP4/8/8/4K3 w - - 0 1';
  for(const [id,fen,result] of [['isolated',first,'1-0'],['joined',second,'1/2-1/2']]){
    await insertGame(db,{id:id!,result:result!,completedAt:'2026-12-10T12:00:00Z',source:'OTB_PGN_UPLOAD'});
    const after=applyUci(fen!,'e1d2'),pgn=`[Event "Recorded example"]\n[White "Ada"]\n[Black "Ben"]\n[Result "${result}"]\n[SetUp "1"]\n[FEN "${fen}"]\n\n1. Kd2 ${result}`;
    await db.run('UPDATE games SET starting_fen=?,current_fen=?,pgn_full=?,eco_code=? WHERE id=?',[fen,after,pgn,id==='isolated'?'C50':'D00',id]);
    await db.run('INSERT INTO game_moves(id,game_id,ply,side,fen_before,fen_after,uci,san) VALUES(?,?,1,?,?,?,?,?)',[`${id}-m1`,id,'WHITE',fen,after,'e1d2',uciToSan(fen!,'e1d2')]);
  }
  const s=new StudyService({db,time:new FakeTime(),ids:seqIds(),assertAnalysisAllowed:async()=>{},analysis:{analyse:async()=>{throw new Error('Research must use the records, not invented engine output.');}}});
  return {db,s,first,second};
}

it('filters and ranks real saved positions with visible source and computed evidence',async()=>{
  const {s,first}=await recorded(),c=await s.createCollection('Examples');await s.addGames(c.id,['isolated','joined']);
  const r=await s.research({collectionId:c.id,theme:'isolatedPawns',similarFen:first});
  expect(r).toMatchObject({dataset:'Your imported and saved games',totalPositions:2,invalidPositions:0});
  expect(r.matches).toHaveLength(1);expect(r.matches[0]).toMatchObject({gameId:'isolated',score:100});
  expect(r.matches[0]!.evidence.join(' ')).toContain('c3');
  expect((await s.games({player:'Ada'})).map((g)=>g.white)).toEqual(['Ada','Ada']);
});

it('Plan Explorer counts actual continuations and a dossier is built from the recorded player games',async()=>{
  const {s,first}=await recorded();
  expect((await s.plans(first)).moves).toEqual([{san:'Kd2',uci:'e1d2',games:1,whiteScore:1}]);
  expect(await s.playerDossier('Ada')).toMatchObject({opponentName:'Ada',gamesAnalyzed:2});
});
