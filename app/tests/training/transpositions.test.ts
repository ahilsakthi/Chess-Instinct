import { expect, it } from 'vitest';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from './helpers';
import { createRepertoire, importRepertoirePgn, mainlinePlies, openingDebrief, parsePgnGames, getRepertoireNodes, reviewNode, buildSessionItems, lineRetention } from '../../src/domain/srsScheduler';
import { positionKey } from '../../src/domain/drawRules';

it('retains learned recall state when a later import adds a move-order alias',async()=>{
 const db=await freshDb(),time=new FakeTime(),ids=seqIds('later');
 const id=await createRepertoire(db,ids,time,{name:'Queen pawn',color:'WHITE',coverage:'WHITE_ALL',arsenalType:'CLASSICAL_PRIMARY'});
 await importRepertoirePgn(db,ids,time,id,'1. d4 d5 2. c4 e6 3. Nf3 Nf6 4. Nc3 *');
 const known=(await getRepertoireNodes(db,id)).find((n)=>n.san==='Nc3')!;
 await reviewNode(db,ids,time,known.id,'b1c3');time.advanceDays(1);await reviewNode(db,ids,time,known.id,'b1c3');
 const before=(await getRepertoireNodes(db,id)).find((n)=>n.id===known.id)!;
 await importRepertoirePgn(db,ids,time,id,'1. d4 Nf6 2. c4 e6 3. Nf3 d5 4. Bf4 *');
 const alias=(await getRepertoireNodes(db,id)).find((n)=>n.san==='Bf4')!;
 expect(alias.srs_repetitions).toBe(before.srs_repetitions);expect(alias.srs_next_review_at).toBe(before.srs_next_review_at);expect(alias.last_reviewed_at).toBe(before.last_reviewed_at);
});

it('recognizes an opening move-order transposition that reaches the prepared position', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds();
  const id = await createRepertoire(db, ids, time, {name:'Queen pawn',color:'WHITE',coverage:'WHITE_ALL',arsenalType:'CLASSICAL_PRIMARY'});
  await importRepertoirePgn(db,ids,time,id,'1. d4 d5 2. c4 e6 3. Nf3 Nf6 4. Nc3 *');
  const moves = mainlinePlies(parsePgnGames('1. d4 Nf6 2. c4 e6 3. Nf3 d5 4. Nc3 *')[0]!);
  expect(await openingDebrief(db,moves,'WHITE')).toMatchObject({by:'NONE',reason:'GAME_ENDED_IN_BOOK'});
});

it('accepts a prepared continuation from the same normalized position reached through another parent', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds();
  const id = await createRepertoire(db, ids, time, {name:'Queen pawn',color:'WHITE',coverage:'WHITE_ALL',arsenalType:'CLASSICAL_PRIMARY'});
  await importRepertoirePgn(db,ids,time,id,'1. d4 d5 (1... Nf6 2. c4 e6 3. Nf3 d5 4. Bf4) 2. c4 e6 3. Nf3 Nf6 4. Nc3 *');
  const node = (await getRepertoireNodes(db,id)).find((n)=>n.san==='Nc3')!;
  expect((await reviewNode(db,ids,time,node.id,'c1f4')).correct).toBe(true);
  const equivalent = (await getRepertoireNodes(db,id)).find((n)=>n.san==='Bf4')!;
  expect(equivalent.last_reviewed_at).not.toBeNull();
  await db.run('UPDATE repertoire_nodes SET last_reviewed_at=?', [time.nowIso()]);
  time.advanceDays(1);
  const cards = (await buildSessionItems(db,time,{rng:()=>1})).filter((c)=>c.kind==='CARD');
  expect(new Set(cards.map((c)=>positionKey(c.fen))).size).toBe(cards.length);
  await reviewNode(db,ids,time,node.id,'c1f4');
  expect((await lineRetention(db,id)).map((l)=>l.retentionPct)).toEqual([100,100]);
});
