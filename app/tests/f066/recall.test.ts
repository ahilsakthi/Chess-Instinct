import{expect,it}from'vitest';import{makeUci}from'chessops/util';
import{PracticeService}from'../../src/domain/practice';import{freshDb}from'../shared/testDb';import{FakeTime,seqIds}from'../training/helpers';
import{positionFromFen,uciToMove}from'../../src/domain/featureExtractor';import{playUci}from'../../src/domain/drawRules';
it('plays either side of every real line, auto-plays only a legitimate opponent lead, accepts normalized castle UCI, and explains the last shown ply',async()=>{
 const db=await freshDb();try{
  const p=new PracticeService({db,time:new FakeTime(),ids:seqIds('either-side'),assertAnalysisAllowed:async()=>undefined}),before=await db.exportBytes();let runs=0,castles=0;
  for(const course of p.openings())for(const line of course.lines){const demo=await p.openingDemo(line.id);
   for(const side of ['WHITE','BLACK']as const){let fen=demo.fen;const history:string[]=[];
    const start=await p.openingReply(line.id,[],side);expect(start.correct).toBe(true);
    const lead=demo.plies[0]!.playerColor!==side?demo.plies[0]!.uci:null;expect(start.replyUci).toBe(lead);
    if(lead){history.push(lead);fen=playUci(fen,lead);expect(start.reason).toBe(demo.plies[0]!.reason);}
    while(history.length<demo.plies.length){const expected=demo.plies[history.length]!;expect(expected.playerColor).toBe(side);
     const uci=makeUci(uciToMove(positionFromFen(fen),expected.uci)!);if(uci!==expected.uci)castles++;
     history.push(uci);fen=playUci(fen,uci);const answer=await p.openingReply(line.id,history,side);expect(answer.correct).toBe(true);
     if(answer.replyUci){expect(answer.replyUci).toBe(demo.plies[history.length]!.uci);history.push(answer.replyUci);fen=playUci(fen,answer.replyUci);}
     expect(answer.reason).toBe(demo.plies[history.length-1]!.reason);expect(answer.done).toBe(history.length===demo.plies.length);
    }runs++;
   }
  }expect(runs).toBe(40);expect(castles).toBeGreaterThan(0);expect(await db.exportBytes()).toEqual(before);
 }finally{await db.close();}
});
it('withholds wrong-answer hints and bot replies when the guard fails before or after preparing recall output',async()=>{
 const db=await freshDb();try{
  const deps={db,time:new FakeTime(),ids:seqIds('recall-guard')};
  const blocked=new PracticeService({...deps,assertAnalysisAllowed:async()=>{throw new Error('Finish the live game first.');}});
  await expect(blocked.openingReply('italian-1',['d2d4'])).rejects.toThrow(/live/);await expect(blocked.openingReply('italian-1',['e2e4'])).rejects.toThrow(/live/);
  let n=0;const late=new PracticeService({...deps,assertAnalysisAllowed:async()=>{if(++n===2)throw new Error('The account changed.');}});
  await expect(late.openingReply('italian-1',['d2d4'])).rejects.toThrow(/account/);expect(n).toBe(2);
  const ready=new PracticeService({...deps,assertAnalysisAllowed:async()=>undefined});
  await expect(ready.openingReply('italian-1',[],'PURPLE' as never)).rejects.toThrow(/side|white|black/i);
  await expect(ready.openingReply('italian-1',['a1a8'],'WHITE')).rejects.toThrow(/legal/i);
 }finally{await db.close();}
});
it('accepts the board keypad king-to-rook castle form for a shipped standard-castle move',async()=>{
 const db=await freshDb();try{
  const p=new PracticeService({db,time:new FakeTime(),ids:seqIds('castle'),assertAnalysisAllowed:async()=>undefined}),demo=await p.openingDemo('italian-1');
  const index=demo.plies.findIndex(ply=>ply.uci==='e1g1');expect(index).toBeGreaterThan(0);let fen=demo.fen;const played:string[]=[];
  for(const ply of demo.plies.slice(0,index+1)){played.push(makeUci(uciToMove(positionFromFen(fen),ply.uci)!));fen=playUci(fen,ply.uci);}
  expect(played.at(-1)).toBe('e1h1');expect((await p.openingReply(demo.lineId,played,'WHITE')).correct).toBe(true);
 }finally{await db.close();}
});
