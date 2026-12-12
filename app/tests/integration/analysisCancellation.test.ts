import { expect, it } from 'vitest';
import { CoachService } from '../../src/services/coachService';
import { AnalysisPipeline } from '../../src/services/analysisPipeline';
import { JobCancelledError } from '../../src/integration/backgroundJobs';
import { importPgn } from '../../src/lichess/gamesSync';
import type { AnalysisProvider } from '../../src/shared/ports';
import { FakeTime, firstLegal, seqIds } from '../data/helpers';
import { deferred } from '../lichess/helpers';
import { freshDb } from '../shared/testDb';

it.each(['running', 'queued'] as const)('stops only the %s game and persists the stop until that game is retried', async (target) => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('cancel-review');
  const game = (move: string) => importPgn(db, `[White "Me"]\n[Black "Other"]\n[Result "1-0"]\n\n1. ${move} 1-0`, { playerName: 'Me' }, { ids, time });
  const [a] = (await game('e4')).gameIds, [b] = (await game('d4')).gameIds;
  const chosen = target === 'running' ? a! : b!;
  const untouched = target === 'running' ? b! : a!;
  const begun = deferred<void>(), release = deferred<void>();
  let pause = true;
  const analysis: AnalysisProvider = { async analyse(fen, limits) {
    if (pause) { pause = false; begun.resolve(); await release.promise; }
    const depth = limits.depth ?? 8;
    return { fen, engine: 'STOCKFISH_WASM', depth, lines: [{ moves: [firstLegal(fen)], cp: 0, mate: null, depth, multipv: 1 }] };
  } };
  const coach = new CoachService({ analysis, db, ids });
  const make = () => new AnalysisPipeline({ db, analysis, coach, journal: { createFromMove: async () => null }, time, ids });
  const pipeline = make();
  const going = pipeline.onGameCompleted(a!), waiting = pipeline.onGameCompleted(b!);
  try {
    await begun.promise;
    expect(pipeline.progressFor(a!)).toEqual({ done: 0, total: 2 });
    expect(pipeline.progressFor(b!)).toBeUndefined();
    await expect(pipeline.cancel(chosen)).resolves.toBe(true);
    await expect(make().cancelledGames([a!, b!])).resolves.toEqual(new Set([chosen]));
    release.resolve();
    await expect(going).resolves.toMatchObject({ gameId: a, outcome: target === 'running' ? 'CANCELLED' : 'DONE' });
    await expect(waiting).resolves.toMatchObject({ gameId: b, outcome: target === 'running' ? 'DONE' : 'SKIPPED' });
    await expect(make().analysePending(50, { includeFailed: true })).resolves.toEqual([]);
    await expect(pipeline.cancel(untouched)).resolves.toBe(false);
    await expect(pipeline.retryFailed({ gameId: chosen })).resolves.toEqual([expect.objectContaining({ gameId: chosen, outcome: 'DONE' })]);
    await expect(pipeline.cancelledGames([a!, b!])).resolves.toEqual(new Set());
    await db.run("UPDATE games SET analysis_status='FAILED' WHERE id=?", [untouched]);
    await pipeline.retryFailed({ gameId: '', requeueOnly: true });
    expect(await db.get('SELECT analysis_status FROM games WHERE id=?', [untouched])).toEqual({ analysis_status: 'FAILED' });
  } finally { release.resolve(); await Promise.allSettled([going, waiting]); await db.close(); }
});

it('ignores a delayed notification stop for a prior run after an explicit restart has queued', async () => {
  const db = await freshDb(), time = new FakeTime(), ids = seqIds('stale-notification');
  const [gameId] = (await importPgn(db, '[White "Me"]\n[Black "Other"]\n[Result "1-0"]\n\n1. e4 1-0', { playerName: 'Me' }, { ids, time })).gameIds;
  const search = deferred<void>(), finishSearch = deferred<void>(), stopped = deferred<void>(), finishStop = deferred<void>();
  let lateCancel = false;
  const analysis: AnalysisProvider = { async analyse(fen) {
    search.resolve(); await finishSearch.promise;
    return { fen, engine: 'STOCKFISH_WASM', depth: 8, lines: [{ moves: [firstLegal(fen)], cp: 0, mate: null, depth: 8, multipv: 1 }] };
  } };
  const coach = new CoachService({ analysis, db, ids });
  const p = new AnalysisPipeline({ db, analysis, coach, journal: { createFromMove: async () => null }, time, ids,
    runJob: (_id, run) => run({ guard() { if (lateCancel) throw new JobCancelledError('CANCELLED'); }, update() {} }) });
  const first = p.onGameCompleted(gameId!);
  let stopping: Promise<boolean> | undefined;
  try {
    await search.promise;
    stopping = p.cancel(gameId!, async (work) => {
      const result = await db.transaction(work); stopped.resolve(); await finishStop.promise; return result;
    });
    await stopped.promise;
    await p.retryFailed({ gameId: gameId!, requeueOnly: true });
    lateCancel = true;
    finishSearch.resolve();
    await expect(first).resolves.toMatchObject({ outcome: 'CANCELLED' });
    expect(await db.get('SELECT analysis_status FROM games WHERE id=?', [gameId!])).toEqual({ analysis_status: 'PENDING' });
    finishStop.resolve();
    await stopping;
    lateCancel = false;
    await expect(p.onGameCompleted(gameId!)).resolves.toMatchObject({ outcome: 'DONE' });
  } finally { finishStop.resolve(); finishSearch.resolve(); await Promise.allSettled([first, stopping]); await db.close(); }
});
it('stops the search that starts while an existing queued cancellation awaits its edit',async()=>{
 const db=await freshDb(),time=new FakeTime(),ids=seqIds('red126');
 const [id]=(await importPgn(db,'[White "Me"]\n[Black "Opponent"]\n[Result "1-0"]\n\n1. e4 1-0',{playerName:'Me'},{ids,time})).gameIds;
 const enteredEdit=deferred<void>(),allowEdit=deferred<void>(),enteredSearch=deferred<void>(),allowSearch=deferred<void>();
 let searches=0;
 const analysis:AnalysisProvider={async analyse(fen){
  if(++searches===1){enteredSearch.resolve();await allowSearch.promise;}
  return {fen,engine:'STOCKFISH_WASM',depth:8,lines:[{moves:[firstLegal(fen)],cp:0,mate:null,depth:8,multipv:1}]};
 }};
 const coach=new CoachService({analysis,db,ids});
 const pipeline=new AnalysisPipeline({db,coach,analysis,ids,time,journal:{createFromMove:async()=>null}});
 let run:Promise<unknown>|undefined;
 const cancel=pipeline.cancel(id!,async work=>{enteredEdit.resolve();await allowEdit.promise;return db.transaction(work);});
 try {
  await enteredEdit.promise;
  run=pipeline.onGameCompleted(id!);
  await enteredSearch.promise;
  allowEdit.resolve();
  await expect(cancel).resolves.toBe(true);
  expect(await db.get('SELECT analysis_status FROM games WHERE id=?',[id])).toEqual({analysis_status:'FAILED'});
  allowSearch.resolve();
  await expect(run).resolves.toMatchObject({outcome:'CANCELLED'});
  expect(searches).toBe(1);
  expect(await db.get('SELECT eval_after_cp FROM game_moves WHERE game_id=?',[id])).toEqual({eval_after_cp:null});
 }finally{allowSearch.resolve();allowEdit.resolve();await Promise.allSettled([cancel,run]);await db.close();}
});
it('a committed game cancellation prevents later engine searches and analysis writes before the API returns',async()=>{
 const db=await freshDb(),time=new FakeTime(),ids=seqIds('red126');
 const [id]=(await importPgn(db,'[White "Me"]\n[Black "Opponent"]\n[Result "1-0"]\n\n1. e4 1-0',{playerName:'Me'},{ids,time})).gameIds;
 const searchEntered=deferred<void>(),searchReturned=deferred<void>(),committed=deferred<void>(),returnEdit=deferred<void>();
 let searches=0;
 const analysis:AnalysisProvider={async analyse(fen){
  if(++searches===1){searchEntered.resolve();await searchReturned.promise;}
  return {fen,engine:'STOCKFISH_WASM',depth:8,lines:[{moves:[firstLegal(fen)],cp:0,mate:null,depth:8,multipv:1}]};
 }};
 const coach=new CoachService({analysis,db,ids});
 const pipeline=new AnalysisPipeline({db,coach,analysis,ids,time,journal:{createFromMove:async()=>null}});
 const run=pipeline.onGameCompleted(id!);
 let cancel:Promise<boolean>|undefined;
 try {
  await searchEntered.promise;
  cancel=pipeline.cancel(id!,async work=>{const result=await db.transaction(work);committed.resolve();await returnEdit.promise;return result;});
  await committed.promise;
  expect(await db.get('SELECT analysis_status FROM games WHERE id=?',[id])).toEqual({analysis_status:'FAILED'});
  searchReturned.resolve();
  await expect(run).resolves.toMatchObject({outcome:'CANCELLED'});
  const move=await db.get('SELECT eval_after_cp FROM game_moves WHERE game_id=?',[id]);
  expect({searches,move}).toEqual({searches:1,move:{eval_after_cp:null}});
 }finally{searchReturned.resolve();returnEdit.resolve();await Promise.allSettled([cancel,run]);await db.close();}
});
it('a committed cancellation during autopsy lookup never launches a new autopsy', async () => {
 const db=await freshDb(),time=new FakeTime(),ids=seqIds('red126');
 const [id]=(await importPgn(db,'[White "Me"]\n[Black "Opponent"]\n[Result "1-0"]\n\n1. e4 1-0',{playerName:'Me'},{ids,time})).gameIds;
 const lookup=deferred<void>(),finishLookup=deferred<void>(),committed=deferred<void>(),returnEdit=deferred<void>();
 const read=db.get.bind(db);
 db.get=async <T>(sql:string,args?: Parameters<typeof read>[1]) => {
  const result=await read<T>(sql,args);
  if(sql.includes('SELECT id, tactical_motifs FROM coaching_autopsies')){lookup.resolve();await finishLookup.promise;}
  return result;
 };
 const analysis:AnalysisProvider={async analyse(fen){
  const white=fen.includes(' w ');
  return {fen,engine:'STOCKFISH_WASM',depth:18,lines:[{moves:[white?'d2d4':'e7e5'],cp:600,mate:null,depth:18,multipv:1}]};
 }};
 let autopsies=0;
 const pipeline=new AnalysisPipeline({db,analysis,ids,time,coach:{async autopsy(){autopsies++;throw new Error('unexpected new autopsy after cancellation');},async saveAutopsy(){throw new Error('unused');}},journal:{createFromMove:async()=>null}});
 const run=pipeline.onGameCompleted(id!);
 let cancel:Promise<boolean>|undefined;
 try {
  await lookup.promise;
  cancel=pipeline.cancel(id!,async work=>{const result=await db.transaction(work);committed.resolve();await returnEdit.promise;return result;});
  await committed.promise;
  finishLookup.resolve();
  await expect(run).resolves.toMatchObject({outcome:'CANCELLED'});
  expect(autopsies).toBe(0);
 }finally{finishLookup.resolve();returnEdit.resolve();await Promise.allSettled([cancel,run]);await db.close();}
});
