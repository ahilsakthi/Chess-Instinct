import { expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';
import { ensureProfile } from '../../src/domain/calibration';
import { PracticeService } from '../../src/domain/practice';
import bank from '../../../content/learn/practice.json';

it('keeps twenty real-source answers within the adaptive band and records only the latest twenty for weakness evidence',async()=>{
 const db=await freshDb(),time=new FakeTime(),ids=seqIds('bank');await ensureProfile(db,time);
 await db.run('UPDATE player_profile SET calibrated_puzzle_rating=800 WHERE id=1');
 const p=new PracticeService({db,time,ids}),seen=new Set<string>();
 for(let i=0;i<20;i++){
  const rating=await p.rating(),puzzle=(await p.next())!;
  expect(puzzle).not.toBeNull();expect(Math.abs(puzzle.rating-rating)).toBeLessThanOrEqual(200);expect(seen.has(puzzle.id)).toBe(false);seen.add(puzzle.id);
  const original=bank.puzzles.find((x)=>x.id===puzzle.id)!;
  expect((await p.submit(puzzle.id,original.solutionUci)).correct).toBe(true);
 }
 expect((await p.themes()).reduce((sum,x)=>sum+x.total,0)).toBe(700);
 expect(await p.checkmates()).toEqual(expect.arrayContaining([expect.objectContaining({moves:3,total:50}),expect.objectContaining({moves:4,total:5})]));
 const evidence=await p.weaknesses();for(const e of evidence){expect(e.attempts).toBeGreaterThanOrEqual(5);expect(e.attempts).toBeLessThanOrEqual(20);expect(e.successRate).toBe(1);}
});
