import { act,fireEvent,screen,waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { OnlyMoveSprint } from '../../src/screens/Play/OnlyMoveSprint';
import { MiddlegameScreen } from '../../src/screens/Middlegame/MiddlegameScreen';
import { AnalysisScreen } from '../../src/screens/Review/AnalysisScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores,useNav } from '../../src/ui/stores';
import { recorder,renderUi } from './helpers';
import type { ExerciseResult,MiddlegameExercise } from '../../src/ui/services';

beforeEach(()=>resetUiStores());afterEach(()=>vi.useRealTimers());
const FEN='4k3/8/8/8/8/8/4P3/4K3 w - - 0 1';
const pressure={durationMs:180_000,decisionLimit:10};
function fixture(){const s=createDemoServices(),practice=s.training.middlegame.clockPressure!;practice.published=vi.fn(async()=>Array.from({length:10},(_,i):MiddlegameExercise=>({id:`sharp-${i}`,kind:'ONLY_MOVE',onlyMove:true,title:`Sharp ${i}`,fen:FEN,playerColor:'WHITE',prompt:'Find the only move.'})));const check=vi.fn(async():Promise<ExerciseResult>=>({correct:true,expectedSan:'e4',explanation:'Take the centre.'}));practice.checkPublished=check;const submit=vi.spyOn(s.training.middlegame,'submit');return{s,practice,check,submit};}
test('completed analysis links a distinct pressure route and Back preserves the source game',async()=>{
 const f=fixture();useNav.setState({params:{gameId:'sample-1'}});const first=renderUi(<AnalysisScreen />,{services:f.s});fireEvent.click(await screen.findByText('Clock details'));fireEvent.click(screen.getByRole('button',{name:'Practise against the clock'}));expect(useNav.getState()).toMatchObject({route:'middlegame',params:{tab:'pressure',gameId:'sample-1'}});first.unmount();
 renderUi(<MiddlegameScreen />,{services:f.s});expect(await screen.findByText('Up to 10 decisions in 3 minutes')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Start clock practice'}));expect((await screen.findByRole('timer')).textContent).toContain('3:00');fireEvent.click(screen.getByRole('button',{name:'Back to analysis'}));expect(useNav.getState()).toMatchObject({route:'analysis',params:{gameId:'sample-1'}});expect(f.submit).not.toHaveBeenCalled();
});
test('pressure ends after ten graded decisions, with no eleventh submission',async()=>{
 vi.useFakeTimers();const f=fixture(),r=recorder();renderUi(<OnlyMoveSprint {...pressure} onDone={()=>{}} />,{services:f.s,adapter:r.factory});await act(async()=>{});
 expect(screen.getByRole('timer').textContent).toContain('3:00');
 for(let i=0;i<10;i++){await act(async()=>r.last().movable!.events!.after!('e2','e4',{} as never));if(i<9)fireEvent.click(screen.getByRole('button',{name:'Next position'}));}
 expect(screen.getByText('Pressure drill finished')).toBeTruthy();expect(screen.getByRole('status').textContent).toContain('10 of 10');expect(f.check).toHaveBeenCalledTimes(10);act(()=>vi.advanceTimersByTime(180_000));expect(f.check).toHaveBeenCalledTimes(10);expect(f.submit).not.toHaveBeenCalled();
});
test('exact deadline blocks a queued answer and excludes an in-flight late result',async()=>{
 vi.useFakeTimers();let release!: (result:ExerciseResult)=>void;const f=fixture();f.check.mockImplementation(()=>new Promise(resolve=>{release=resolve;}));const r=recorder();renderUi(<OnlyMoveSprint {...pressure} onDone={()=>{}} />,{services:f.s,adapter:r.factory});await act(async()=>{});const stale=r.last().movable!.events!.after!;
 await act(async()=>stale('e2','e4',{} as never));act(()=>vi.advanceTimersByTime(179_999));expect(screen.queryByText('Pressure drill finished')).toBeNull();act(()=>vi.advanceTimersByTime(1));expect(screen.getByText('Pressure drill finished')).toBeTruthy();
 await act(async()=>release({correct:true,expectedSan:'e4',explanation:'Late response.'}));expect(screen.getByRole('status').textContent).toContain('0 of 0');await act(async()=>stale('e2','e4',{} as never));expect(f.check).toHaveBeenCalledTimes(1);expect(f.submit).not.toHaveBeenCalled();
});
test('pressure excludes exercises not marked as only-move and has retry and exit on load failure',async()=>{
 const f=fixture();f.practice.published=vi.fn().mockRejectedValueOnce(new Error('Could not load sharp positions')).mockResolvedValueOnce([{id:'ordinary',kind:'ONLY_MOVE',onlyMove:false,fen:FEN,playerColor:'WHITE',title:'Ordinary',prompt:'Untimed.'}]);const done=vi.fn();renderUi(<OnlyMoveSprint {...pressure} onDone={done} />,{services:f.s});expect(await screen.findByText('Could not load sharp positions')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Retry sprint positions'}));expect(await screen.findByText('No verified sharp positions are ready.')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Done'}));expect(done).toHaveBeenCalled();expect(f.check).not.toHaveBeenCalled();expect(f.submit).not.toHaveBeenCalled();
});
test('a short pressure deck keeps the final missed answer and explanation visible',async()=>{
 const f=fixture(),r=recorder();
 const items=await f.practice.published();
 f.practice.published=async()=>items.slice(0,1);
 f.check.mockResolvedValue({correct:false,expectedSan:'e4',explanation:'Take the centre.'});
 renderUi(<OnlyMoveSprint {...pressure} onDone={()=>{}} />,{services:f.s,adapter:r.factory});
 await screen.findByRole('timer');
 // The timer can render before the board adapter has registered its input handler.
 await waitFor(()=>expect(r.last()?.movable?.events?.after).toBeTypeOf('function'));
 await act(async()=>r.last().movable!.events!.after!('e2','e3',{} as never));
 expect(screen.getByRole('status').textContent).toContain('0 of 1');
 expect(screen.getByText('Answer: e4. Take the centre.')).toBeTruthy();
 expect(screen.queryByRole('button',{name:'Next position'})).toBeNull();
});
