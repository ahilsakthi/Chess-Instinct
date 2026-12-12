import {expect,it,vi} from 'vitest';
import {freshDb} from '../shared/testDb';
import {FakeTime,seqIds} from '../training/helpers';
import {PracticeService} from '../../src/domain/practice';
import {playUci} from '../../src/domain/drawRules';
import {uciLineToSan} from '../../src/domain/featureExtractor';

it('demonstrates every actual beginner line with legal moves and ideas without writing any progress',async()=>{
  const db=await freshDb(),guard=vi.fn(async()=>undefined);
  try{
    const p=new PracticeService({db,time:new FakeTime(),ids:seqIds('demo'),assertAnalysisAllowed:guard});
    const before=await db.exportBytes();let count=0;
    for(const course of p.openings())for(const line of course.lines){
      const demo=await p.openingDemo(line.id);expect(demo).toMatchObject({lineId:line.id,fen:line.fen,playerColor:line.playerColor});
      expect(demo.plies.length).toBeGreaterThan(0);let fen=demo.fen;
      for(const ply of demo.plies){expect(ply.reason.trim()).not.toBe('');expect(ply.san).toBe(uciLineToSan(fen,[ply.uci])[0]);expect(ply.playerColor).toBe(fen.split(' ')[1]==='b'?'BLACK':'WHITE');fen=playUci(fen,ply.uci);}
      demo.plies[0]!.reason='Changed caller copy';expect((await p.openingDemo(line.id)).plies[0]!.reason).not.toBe('Changed caller copy');count++;
    }
    expect(count).toBe(20);expect(guard).toHaveBeenCalledTimes(count*4);expect(await db.exportBytes()).toEqual(before);
  }finally{await db.close();}
});

it('fails closed without fair-play wiring, while live, and if the account/live guard rejects the post-read check',async()=>{
  const db=await freshDb();try{
    const deps={db,time:new FakeTime(),ids:seqIds('guard')};
    await expect(new PracticeService(deps).openingDemo('italian-1')).rejects.toThrow(/safety|game/i);
    const blocked=new PracticeService({...deps,assertAnalysisAllowed:async()=>{throw new Error('Finish your live game first.');}});
    await expect(blocked.openingDemo('italian-1')).rejects.toThrow(/live/);
    let calls=0;const changes=new PracticeService({...deps,assertAnalysisAllowed:async()=>{if(++calls===2)throw new Error('Sign in to continue.');}});
    await expect(changes.openingDemo('italian-1')).rejects.toThrow(/sign in/i);expect(calls).toBe(2);
    const ready=new PracticeService({...deps,assertAnalysisAllowed:async()=>undefined});await expect(ready.openingDemo('missing')).rejects.toThrow(/opening/i);
  }finally{await db.close();}
});
