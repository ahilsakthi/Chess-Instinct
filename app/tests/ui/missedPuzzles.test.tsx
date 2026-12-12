import { act,fireEvent,screen,waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { TacticsScreen } from '../../src/screens/Tactics/TacticsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores,useNav } from '../../src/ui/stores';
import { recorder,renderUi } from './helpers';
import type { TrainingServices } from '../../src/ui/services';

type Review=NonNullable<TrainingServices['tactics']['failedReview']>;
const FEN='4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';
beforeEach(()=>resetUiStores());
function fixture(){
 const s=createDemoServices();s.practice={themes:async()=>[],due:async()=>[],mistakes:async()=>[],customs:async()=>[],checkmates:async()=>[]} as unknown as NonNullable<typeof s.practice>;
 const item:NonNullable<Awaited<ReturnType<Review['next']>>>={id:'custom:p',attemptId:'try1',source:'CUSTOM',fen:FEN,playerColor:'WHITE',rating:600,themes:['fork'],moves:1};
 const next=vi.fn<Review['next']>().mockResolvedValue(item);
 const reply=vi.fn<Review['reply']>().mockResolvedValue({done:true,replyUci:null});const submit=vi.fn<Review['submit']>().mockResolvedValue({correct:true,solutionSan:['e4']});
 s.training.tactics.failedReview={next,reply,submit};s.training.tactics.submit=vi.fn();s.training.tactics.nextPuzzle=vi.fn(async()=>null);
 return {s,next,reply,submit,item};
}
test('modern permanent missed entry uses attempt token, source label and unscored progression even when same puzzle returns',async()=>{
 const f=fixture(),r=recorder();renderUi(<TacticsScreen />,{services:f.s,adapter:r.factory});
 fireEvent.click(await screen.findByRole('button',{name:'Practise missed puzzles'}));expect(await screen.findByText('Your exercise')).toBeTruthy();
 expect(screen.queryByText(/The answer is/)).toBeNull();await waitFor(()=>expect(r.last()?.movable?.events?.after).toBeTypeOf('function'));
 await act(async()=>r.last().movable!.events!.after!('e2','e4',{} as never));
 expect(f.reply).toHaveBeenCalledWith('try1',['e2e4']);expect(f.submit).toHaveBeenCalledWith('try1',['e2e4']);expect(f.s.training.tactics.submit).not.toHaveBeenCalled();
 expect(await screen.findByText(/stays in Missed puzzles/)).toBeTruthy();f.next.mockResolvedValue({...f.item,attemptId:'try2'});
 fireEvent.click(screen.getByRole('button',{name:'Next missed puzzle'}));await waitFor(()=>expect(f.next).toHaveBeenCalledTimes(2));await waitFor(()=>expect(r.last().fen).toBe(FEN));
 fireEvent.click(screen.getByRole('button',{name:'All puzzles'}));expect(await screen.findByRole('button',{name:'Practise missed puzzles'})).toBeTruthy();
});
test('legacy missed tab loads without a pack and retries failures honestly',async()=>{
 const f=fixture();useNav.setState({params:{tab:'failed'}});f.next.mockRejectedValueOnce(new Error('Could not load saved puzzles')).mockResolvedValueOnce(null);
 f.s.puzzlePack.progress=()=>({status:'IMPORTING',imported:1,total:100});
 renderUi(<TacticsScreen />,{services:f.s});expect(await screen.findByText('Could not load saved puzzles')).toBeTruthy();
 expect(f.s.training.tactics.nextPuzzle).not.toHaveBeenCalled();fireEvent.click(screen.getByRole('button',{name:'Retry missed puzzles'}));expect(await screen.findByText('No missed puzzles yet')).toBeTruthy();
 expect(screen.queryByLabelText('Puzzle pack')).toBeNull();
});
test('legacy services without unified port retain their failed-puzzle path',async()=>{
 const f=fixture();delete f.s.training.tactics.failedReview;useNav.setState({params:{tab:'failed'}});renderUi(<TacticsScreen />,{services:f.s});await waitFor(()=>expect(f.s.training.tactics.nextPuzzle).toHaveBeenCalledWith('FAILED'));
});
