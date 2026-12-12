// @vitest-environment happy-dom
import {act,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {expect,it,vi} from 'vitest';
import {BeginnerOpenings} from '../../src/screens/Openings/BeginnerOpenings';
import {createDemoServices} from '../../src/ui/demoServices';
import {recorder,renderUi} from '../ui/helpers';
import {START_FEN} from '../../src/ui/chess';
import {playUci} from '../../src/domain/drawRules';
import type {OpeningDemo} from '../../src/domain/practice';
import type {AppServices} from '../../src/ui/services';
import {StrictMode} from 'react';
import {BoardAdapterContext} from '../../src/components/board/boardAdapter';
import {OpeningDemonstration} from '../../src/screens/Openings/OpeningDemonstration';

const line={id:'italian-1',name:'Two centre pawns',fen:START_FEN,playerColor:'WHITE' as const};
const demo={lineId:line.id,fen:START_FEN,playerColor:'WHITE' as const,plies:[
  {uci:'e2e4',san:'e4',reason:'Take space in the middle.',playerColor:'WHITE' as const},
  {uci:'e7e5',san:'e5',reason:'Black also takes central space.',playerColor:'BLACK' as const}]};
function fixture(){
  const s=createDemoServices(),r=recorder(),openingDemo=vi.fn<(id:string)=>Promise<OpeningDemo>>(async()=>structuredClone(demo));
  const openingReply=vi.fn<NonNullable<AppServices['practice']>['openingReply']>(async(_id,moves)=>({correct:true,done:moves.length>0,replyUci:moves.length?'e7e5':null,expectedSan:'',reason:moves.length?'Good centre control.':''}));
  s.practice={openings:()=>[{id:'italian',name:'Italian Game',playerColor:'WHITE',lines:[line]}],openingDemo,openingReply} as unknown as NonNullable<typeof s.practice>;
  s.plans.completeStep=vi.fn(s.plans.completeStep);return{s,r,openingDemo,openingReply};
}
it('shows every move and idea before recall, supports back/replay, and grants no demo credit',async()=>{
  const f=fixture();renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:f.s,adapter:f.r.factory});
  fireEvent.click(await screen.findByRole('button',{name:line.name}));
  await screen.findByRole('button',{name:'Show next move'});await waitFor(()=>expect(f.r.last().fen).toBe(START_FEN));expect(f.r.last().movable?.color).toBeUndefined();
  expect(screen.queryByRole('button',{name:'Try from memory'})).toBeNull();
  await navigate('Show next move');await waitFor(()=>expect(f.r.last().fen).toBe(playUci(START_FEN,'e2e4')));expect(screen.getByText('Take space in the middle.')).toBeTruthy();
  await navigate('Previous move');await waitFor(()=>expect(f.r.last().fen).toBe(START_FEN));
  await navigate('Show next move');await navigate('Show next move');
  await waitFor(()=>expect(f.r.last().fen).toBe(playUci(playUci(START_FEN,'e2e4'),'e7e5')));expect(screen.getByText('Black also takes central space.')).toBeTruthy();
  await navigate('Replay demonstration');await waitFor(()=>expect(f.r.last().fen).toBe(START_FEN));expect(screen.queryByRole('button',{name:'Try from memory'})).toBeNull();
  await navigate('Show next move');await navigate('Show next move');
  expect(f.openingReply).not.toHaveBeenCalled();expect(f.s.plans.completeStep).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));await waitFor(()=>expect(f.r.last().movable?.color).toBe('white'));
  await act(async()=>{f.r.last().movable!.events!.after!('e2','e4',{} as never);});
  expect(f.openingReply).toHaveBeenCalledWith(line.id,['e2e4'],'WHITE');expect(await screen.findByText('You remembered the line.')).toBeTruthy();
  await waitFor(()=>expect(f.r.last().fen).toBe(playUci(playUci(START_FEN,'e2e4'),'e7e5')));
});

it('shows loading/error/retry and never starts recall if the final fair-play check fails',async()=>{
  const f=fixture();f.openingDemo.mockRejectedValueOnce(new Error('Reconnect to open the lesson.'));
  renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:f.s,adapter:f.r.factory});fireEvent.click(await screen.findByRole('button',{name:line.name}));
  expect(await screen.findByText('Reconnect to open the lesson.')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Reload demonstration'}));
  await navigate('Show next move');await navigate('Show next move');
  f.openingDemo.mockRejectedValueOnce(new Error('Finish your live game first.'));fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));
  expect(await screen.findByText('Finish your live game first.')).toBeTruthy();expect(f.openingReply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));await waitFor(()=>expect(f.r.last().movable?.color).toBe('white'));
});

it('keeps exit available and ignores a late preparation result after returning to the list',async()=>{
  const f=fixture();renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:f.s,adapter:f.r.factory});
  fireEvent.click(await screen.findByRole('button',{name:line.name}));await navigate('Show next move');await navigate('Show next move');
  let finish!:(value:typeof demo)=>void;f.openingDemo.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));fireEvent.click(screen.getByRole('button',{name:'All openings'}));
  await act(async()=>finish(demo));expect(await screen.findByRole('button',{name:line.name})).toBeTruthy();expect(f.openingReply).not.toHaveBeenCalled();
});

it('shows Black moves from the true Black starting position without mirroring the move coordinates',async()=>{
  const f=fixture(),blackFen=playUci(START_FEN,'e2e4'),blackLine={...line,id:'black-1',fen:blackFen,playerColor:'BLACK' as const};
  f.s.practice!.openings=()=>[{id:'black',name:'Black opening',playerColor:'BLACK',lines:[blackLine]}];
  const blackDemo:OpeningDemo={lineId:blackLine.id,fen:blackFen,playerColor:'BLACK',plies:[{uci:'e7e5',san:'e5',reason:'Meet White in the centre.',playerColor:'BLACK'}]};
  f.openingDemo.mockResolvedValue(blackDemo);
  renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:f.s,adapter:f.r.factory});fireEvent.click(await screen.findByRole('button',{name:line.name}));
  await screen.findByRole('button',{name:'Show next move'});
  await waitFor(()=>{expect(f.r.last().orientation).toBe('black');expect(f.r.last().fen).toBe(blackFen);});
  let finish!:(value:OpeningDemo)=>void;f.openingDemo.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  fireEvent.click(screen.getByRole('button',{name:'Show next move'}));expect(f.r.last().fen).toBe(blackFen);
  await act(async()=>finish(blackDemo));
  await waitFor(()=>expect(f.r.last().fen).toBe(playUci(blackFen,'e7e5')));
  expect(await screen.findByText('Black: e5')).toBeTruthy();
});

it('keeps unavailable or empty lessons honest without falling straight into a scored recall',async()=>{
  const f=fixture();f.openingDemo.mockResolvedValueOnce({...demo,plies:[]});
  renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:f.s,adapter:f.r.factory});fireEvent.click(await screen.findByRole('button',{name:line.name}));
  expect(await screen.findByText('This opening demonstration has no moves yet.')).toBeTruthy();expect(screen.queryByRole('button',{name:'Try from memory'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'All openings'}));delete f.s.practice!.openingDemo;
  fireEvent.click(await screen.findByRole('button',{name:line.name}));expect(await screen.findByText('This opening demonstration is unavailable in this build.')).toBeTruthy();
  expect(f.openingReply).not.toHaveBeenCalled();
});

it('shows a clear empty catalogue rather than an empty list of lessons',async()=>{
  const f=fixture();f.s.practice!.openings=()=>[];renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:f.s,adapter:f.r.factory});
  expect(await screen.findByText('No opening lessons are ready.')).toBeTruthy();expect(screen.getByRole('button',{name:'Reload openings'})).toBeTruthy();
});

it('offers a guarded shortcut on reopening only after an actually correct recall',async()=>{
  const f=fixture();renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:f.s,adapter:f.r.factory});
  fireEvent.click(await screen.findByRole('button',{name:line.name}));await navigate('Show next move');await navigate('Show next move');
  fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));await waitFor(()=>expect(f.r.last().movable?.color).toBe('white'));
  await act(async()=>{f.r.last().movable!.events!.after!('e2','e4',{} as never);});await screen.findByText('You remembered the line.');
  fireEvent.click(screen.getByRole('button',{name:'All openings'}));fireEvent.click(await screen.findByRole('button',{name:line.name}));
  expect(await screen.findByRole('button',{name:'Try from memory'})).toBeTruthy();await waitFor(()=>expect(f.r.last().fen).toBe(START_FEN));
  const before=f.openingDemo.mock.calls.length;fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));
  await waitFor(()=>expect(f.r.last().movable?.color).toBe('white'));expect(f.openingDemo.mock.calls.length).toBe(before+1);
});

it('suppresses an old async recall explanation after restarting the demonstration',async()=>{
  const f=fixture();renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:f.s,adapter:f.r.factory});
  fireEvent.click(await screen.findByRole('button',{name:line.name}));await navigate('Show next move');await navigate('Show next move');
  fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));await waitFor(()=>expect(f.r.last().movable?.color).toBe('white'));
  let release!:(value:{correct:boolean;done:boolean;replyUci:string|null;expectedSan:string;reason:string})=>void;
  f.openingReply.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  act(()=>{f.r.last().movable!.events!.after!('e2','e4',{} as never);});
  await waitFor(()=>expect(typeof release).toBe('function'));
  fireEvent.click(screen.getByRole('button',{name:'See the moves again'}));
  await navigate('Show next move');await navigate('Show next move');
  fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));await waitFor(()=>expect(f.r.last().movable?.color).toBe('white'));
  await act(async()=>release({correct:false,done:true,replyUci:null,expectedSan:'d4',reason:'Old run text.'}));
  expect(screen.queryByText('Old run text.')).toBeNull();
});

it('retries a rejected recall preflight in root StrictMode',async()=>{
  const r=recorder(),load=vi.fn(async()=>structuredClone(demo)),ready=vi.fn();
  render(<StrictMode><BoardAdapterContext.Provider value={r.factory}><OpeningDemonstration line={line} load={load} onRecall={ready}/></BoardAdapterContext.Provider></StrictMode>);
  await navigate('Show next move');await navigate('Show next move');
  load.mockRejectedValueOnce(new Error('Reconnect first.'));fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));
  expect(await screen.findByText('Reconnect first.')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));
  await waitFor(()=>expect(ready).toHaveBeenCalledTimes(1));
});

it('clears session-only recall shortcuts when the signed-in player changes',async()=>{
  const f=fixture();let owner='A';const listeners=new Set<()=>void>();
  f.s.account={status:async()=>({player:{playerId:owner,subject:owner,name:'Player'},cloud:{phase:'IDLE',pending:0,savedAt:null,sheetUrl:null}}),
    signIn:async()=>undefined,signOut:async()=>undefined,sync:async()=>undefined,resolveConflict:async()=>undefined,subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener);}};
  renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:f.s,adapter:f.r.factory});
  fireEvent.click(await screen.findByRole('button',{name:line.name}));await navigate('Show next move');await navigate('Show next move');
  fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));await waitFor(()=>expect(f.r.last().movable?.color).toBe('white'));
  await act(async()=>f.r.last().movable!.events!.after!('e2','e4',{} as never));await screen.findByText('You remembered the line.');
  await act(async()=>{owner='B';for(const listener of listeners)listener();});
  fireEvent.click(await screen.findByRole('button',{name:line.name}));await screen.findByRole('button',{name:'Show next move'});
  expect(screen.queryByRole('button',{name:'Try from memory'})).toBeNull();
});

async function navigate(name:string){fireEvent.click(await screen.findByRole('button',{name}));await waitFor(()=>{const button=screen.queryByRole('button',{name:'Show next move'})??screen.queryByRole('button',{name:'Try from memory'});expect(button&&!(button as HTMLButtonElement).disabled).toBeTruthy();});}
