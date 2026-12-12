import { useState } from 'react';
import type { TrainingServices } from '../../ui/services';
import { useAsync } from '../../ui/hooks';
import { DrillBoard,scoreLine } from '../../components/board/DrillBoard';
import { EmptyState,ErrorNote,Loading } from '../../components/common/ui';

type FailedReview=NonNullable<TrainingServices['tactics']['failedReview']>;
const SOURCE={PACK:'Puzzle pack',PRACTICE:'Puzzle practice',CUSTOM:'Your exercise',JOURNAL:'Your game mistake'} as const;

/** Permanent replay is separate from rated answers and scheduled recalls. The attempt token owns all replies. */
export function MissedPuzzlePractice({review,onGoSolve}:{review:FailedReview;onGoSolve?():void}) {
  const [sequence,setSequence]=useState(0);
  const puzzle=useAsync(()=>review.next(),[review,sequence]);
  const p=puzzle.data;
  return <section aria-label="Missed puzzle practice">
    <p className="small muted">Missed puzzles stay here after a correct answer. Rating and review dates stay unchanged.</p>
    {puzzle.loading ? <Loading what="Loading missed puzzles" /> : puzzle.error ? <><ErrorNote error={puzzle.error} /><button type="button" className="btn" onClick={puzzle.reload}>Retry missed puzzles</button></>
      : !p ? <EmptyState title="No missed puzzles yet"><p>Missed puzzles appear here.</p>{onGoSolve && <button type="button" className="btn btn-primary" onClick={onGoSolve}>Solve a puzzle</button>}</EmptyState>
      : <DrillBoard key={`${p.attemptId}:${sequence}`} fen={p.fen} playerColor={p.playerColor} blind={p.blind}
        header={<><p className="puzzle-task">{p.playerColor==='WHITE'?'White':'Black'} to play. {p.moves && p.moves>1 ? `Find ${p.moves} moves. The replies play themselves.` : 'Find the best move.'}</p><p className="small muted">Source: <span>{SOURCE[p.source]}</span></p></>}
        onStep={(line)=>review.reply(p.attemptId,line)} onComplete={async(line)=>{
          const result=await review.submit(p.attemptId,line);
          return {correct:result.correct,text:result.correct ? 'Well done. This puzzle stays in Missed puzzles for whenever you want to practise.' : `The line is ${scoreLine(p.fen,result.solutionSan)}. It stays here to practise again.`};
        }} onNext={()=>setSequence((n)=>n+1)} nextLabel="Next missed puzzle" />}
  </section>;
}
