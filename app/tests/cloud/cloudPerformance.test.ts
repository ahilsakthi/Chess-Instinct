import { expect,it } from 'vitest';
import { Chess,parseUci } from 'chessops';
import { makeFen } from 'chessops/fen';
import { makeSan } from 'chessops/san';
import { GoogleCloudService } from '../../src/services/googleCloud';
import { cloudFixture } from './helpers';

const wait=(ms:number) => new Promise<void>((resolve) => setTimeout(resolve,ms));
const summarize=(values:number[]) => {
  const sorted=[...values].sort((a,b) => a-b),at=(p:number) => sorted[Math.min(sorted.length-1,Math.floor(sorted.length*p))] ?? 0;
  return { samples:values.length,medianMs:at(.5),p95Ms:at(.95),maxMs:at(1) };
};

it('measures foreground durable enqueue/query latency during snapshot work and delayed Google HTTP',async () => {
  // Regular coverage stays small; the explicit100k-puzzle/1k-game desktop run is documented in the perf report.
  const puzzleCount=Number(process.env.CLOUD_BENCH_PUZZLES ?? 5000),gameCount=Number(process.env.CLOUD_BENCH_GAMES ?? 100);
  if(!Number.isInteger(puzzleCount) || puzzleCount<1 || puzzleCount>200000 || !Number.isInteger(gameCount) || gameCount<1 || gameCount>2000) throw new Error('Invalid benchmark fixture size');
  const f=await cloudFixture();let release!:()=>void,reached!:()=>void;
  const gate=new Promise<void>((resolve) => { release=resolve; }),entered=new Promise<void>((resolve) => { reached=resolve; });
  let running=false;let probe:Promise<void>|undefined;let timer:ReturnType<typeof setInterval>|undefined;
  try {
    const pos=Chess.default(),startFen=makeFen(pos.toSetup());
    const template:Array<{ ply:number;side:string;before:string;after:string;uci:string;san:string }>=[];
    for(let i=0;i<40;i++) {
      const uci=['g1f3','g8f6','f3g1','f6g8'][i%4]!,move=parseUci(uci)!;
      const before=makeFen(pos.toSetup()),side=pos.turn==='white'?'WHITE':'BLACK',san=makeSan(pos,move);pos.play(move);
      template.push({ ply:i+1,side,before,after:makeFen(pos.toSetup()),uci,san });
    }
    const finalFen=makeFen(pos.toSetup());
    await f.db.transaction(async (tx) => {
      for(let game=0;game<gameCount;game++) {
        const id=`bench-game-${game}`,stamp=new Date(f.time.nowMs()+game*1000).toISOString();
        await tx.run("INSERT INTO games(id,source,player_color,opponent_name,time_control_initial_sec,time_control_increment_sec,starting_fen,current_fen,white_clock_ms,black_clock_ms,status,result,started_at,completed_at) VALUES(?,'OTB_PGN_UPLOAD','WHITE','Fixture opponent',600,0,?,?,580000,580000,'COMPLETED','1/2-1/2',?,?)",[id,startFen,finalFen,stamp,stamp]);
        await tx.run(`INSERT INTO game_moves(id,game_id,ply,side,fen_before,fen_after,uci,san,time_spent_ms,win_prob_drop) VALUES ${template.map(() => '(?,?,?,?,?,?,?,?,?,?)').join(',')}`,template.flatMap((m) => [`${id}-${m.ply}`,id,m.ply,m.side,m.before,m.after,m.uci,m.san,1000,3]));
      }
      for(let begin=0;begin<puzzleCount;begin+=80) {
        const rows=Array.from({ length:Math.min(80,puzzleCount-begin) },(_,index) => begin+index);
        await tx.run(`INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes) VALUES ${rows.map(() => '(?,?,?,?,?,?,?,?)').join(',')}`,rows.flatMap((i) => [`bench-puzzle-${i}`,startFen,'["e2e4","e7e5"]',800+(i%1600),80,50,100,'["fork"]']));
      }
      await tx.run('INSERT INTO puzzle_themes(puzzle_id,theme) SELECT puzzle_id,\'fork\' FROM puzzles');
    });
    const cloud=new GoogleCloudService({ ...f,buildNumber:'perf' }),request=f.auth.request;
    let phase:'snapshot'|'http'|'after'='snapshot',lookups=0,preparationMs=0,start=0;
    f.auth.request=async (req) => {
      if(decodeURIComponent(req.url).includes("key='playerId'")) {
        lookups++;if(lookups===1) { preparationMs=performance.now()-start;phase='http';reached();await gate; }
      }
      return request(req);
    };
    const samples:{phase:string;enqueue:number;query:number}[]=[];const loopLag:{phase:string;ms:number}[]=[];
    const rssBefore=process.memoryUsage().rss;let peakRss=rssBefore,previous=performance.now();
    timer=setInterval(() => { const now=performance.now();loopLag.push({ phase,ms:Math.max(0,now-previous-5) });previous=now;peakRss=Math.max(peakRss,process.memoryUsage().rss); },5);
    running=true;probe=(async () => {
      while(running) {
        const samplePhase=phase,begin=performance.now();await cloud.enqueueSave('PERF_FOREGROUND');const saved=performance.now();
        await f.db.all("SELECT id,result FROM games WHERE status='COMPLETED' ORDER BY started_at DESC LIMIT 30");
        await f.db.all('SELECT puzzle_id FROM puzzles WHERE rating BETWEEN 1100 AND 1250 LIMIT 20');
        samples.push({ phase:samplePhase,enqueue:saved-begin,query:performance.now()-saved });await wait(5);
      }
    })();
    start=performance.now();const syncing=cloud.sync({ trigger:'AUTO' });await entered;
    await wait(200);running=false;await probe;phase='after';release();await syncing;
    peakRss=Math.max(peakRss,process.memoryUsage().rss);clearInterval(timer);timer=undefined;
    const saved=JSON.parse(f.server.save()!.body!);
    expect(saved.snapshot.tables.puzzles).toHaveLength(puzzleCount);expect(saved.snapshot.games).toHaveLength(gameCount);
    expect(saved.snapshot.tables.game_moves).toHaveLength(gameCount*40);expect(samples.filter((sample) => sample.phase==='http').length).toBeGreaterThan(5);
    expect(cloud.status().phase).toBe('IDLE');expect(lookups).toBeLessThanOrEqual(2);
    const metrics={ node:process.version,platform:process.platform,arch:process.arch,puzzleCount,gameCount,moves:gameCount*40,preparationMs,totalSyncMs:performance.now()-start,
      snapshotEnqueue:summarize(samples.filter((s) => s.phase==='snapshot').map((s) => s.enqueue)),httpEnqueue:summarize(samples.filter((s) => s.phase==='http').map((s) => s.enqueue)),
      snapshotQuery:summarize(samples.filter((s) => s.phase==='snapshot').map((s) => s.query)),httpQuery:summarize(samples.filter((s) => s.phase==='http').map((s) => s.query)),
      maxSnapshotLoopLagMs:Math.max(0,...loopLag.filter((s) => s.phase==='snapshot').map((s) => s.ms)),maxLoopLagMs:Math.max(0,...loopLag.map((s) => s.ms)),
      rssBeforeMiB:rssBefore/1048576,observedPeakRssMiB:peakRss/1048576,payloadMiB:Buffer.byteLength(f.server.save()!.body!)/1048576,passes:lookups };
    console.info('CLOUD_QOS_BENCHMARK',JSON.stringify(metrics));
  } finally { running=false;release?.();await probe?.catch(() => undefined);if(timer) clearInterval(timer);await f.db.close(); }
},120000);
