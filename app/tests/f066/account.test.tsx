// @vitest-environment happy-dom
import{act,fireEvent,screen,waitFor}from'@testing-library/react';import{expect,it,vi}from'vitest';
import{BeginnerOpenings}from'../../src/screens/Openings/BeginnerOpenings';import{createDemoServices}from'../../src/ui/demoServices';import{renderUi,recorder}from'../ui/helpers';import{START_FEN}from'../../src/ui/chess';import type{AppServices}from'../../src/ui/services';
const line={id:'line',name:'Centre pawns',fen:START_FEN,playerColor:'WHITE' as const};
const demo={lineId:line.id,fen:START_FEN,playerColor:'WHITE' as const,plies:[{uci:'e2e4',san:'e4',reason:'White takes space.',playerColor:'WHITE' as const},{uci:'e7e5',san:'e5',reason:'Black takes space.',playerColor:'BLACK' as const}]};
function fixture(){const s=createDemoServices(),r=recorder(),listeners=new Set<()=>void>();
 const status=(id:string)=>({player:{playerId:id,subject:id,name:'Player'},cloud:{phase:'IDLE' as const,pending:0,savedAt:null,sheetUrl:null}});let read=async()=>status('A');
 s.account={status:()=>read(),subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener);},signIn:async()=>undefined,signOut:async()=>undefined,sync:async()=>undefined,resolveConflict:async()=>undefined};
 const reply=vi.fn<NonNullable<AppServices['practice']>['openingReply']>(async(_id,moves)=>({correct:true,done:moves.length>0,replyUci:moves.length?'e7e5':null,expectedSan:'',reason:moves.length?'Black takes space.':''}));
 s.practice={openings:()=>[{id:'c',name:'Course',playerColor:'WHITE',lines:[line]}],openingDemo:async()=>structuredClone(demo),openingReply:reply} as unknown as NonNullable<typeof s.practice>;
 renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:s,adapter:r.factory});
 return{s,r,reply,status,setRead:(next:typeof read)=>{read=next;},notify:()=>{for(const listener of listeners)listener();}};
}
async function start(f:ReturnType<typeof fixture>){
 fireEvent.click(await screen.findByRole('button',{name:line.name}));
 fireEvent.click(await screen.findByRole('button',{name:'Show next move'}));
 await screen.findByText('White takes space.');
 fireEvent.click(screen.getByRole('button',{name:'Show next move'}));
 await screen.findByText('Black takes space.');
 fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));
 await screen.findByRole('img',{name:'Game board'});
 // The board element renders before its adapter effect replaces the read-only demonstration.
 await waitFor(()=>expect(f.r.last().movable?.color).toBe('white'));
}
it('withholds a prior-owner shortcut immediately while status is deferred and clears it for the new owner',async()=>{
 const f=fixture();await start(f);await act(async()=>f.r.last().movable!.events!.after!('e2','e4',{} as never));await screen.findByText('You remembered the line.');
 fireEvent.click(screen.getByRole('button',{name:'All openings'}));fireEvent.click(await screen.findByRole('button',{name:line.name}));await screen.findByRole('button',{name:'Try from memory'});
 let resolve!:(value:ReturnType<typeof f.status>)=>void;f.setRead(()=>new Promise(done=>{resolve=done;}));await act(async()=>f.notify());
 expect(screen.queryByRole('button',{name:'Try from memory'})).toBeNull();await act(async()=>resolve(f.status('B')));
 fireEvent.click(await screen.findByRole('button',{name:line.name}));await screen.findByRole('button',{name:'Show next move'});expect(screen.queryByRole('button',{name:'Try from memory'})).toBeNull();
});
it('pauses an active recall during a cloud identity check, then resumes the same owner without discarding the move',async()=>{
 const f=fixture();await start(f);let resolve!:(value:ReturnType<typeof f.status>)=>void;f.setRead(()=>new Promise(done=>{resolve=done;}));
 await act(async()=>f.notify());expect(screen.queryByRole('img',{name:'Game board'})).toBeNull();const before=f.reply.mock.calls.length;
 act(()=>{f.r.last().movable!.events!.after!('e2','e4',{} as never);});await act(async()=>undefined);expect(f.reply).toHaveBeenCalledTimes(before);
 await act(async()=>resolve(f.status('A')));expect(await screen.findByText('You remembered the line.')).toBeTruthy();
});
it('withholds an in-flight bot reply until identity verifies and discards it for another player',async()=>{
 const f=fixture();await start(f);let answer!:(value:{correct:boolean;done:boolean;replyUci:string;expectedSan:string;reason:string})=>void;
 f.reply.mockImplementationOnce(()=>new Promise(resolve=>{answer=resolve;}));
 await act(async()=>{f.r.last().movable!.events!.after!('e2','e4',{} as never);});
 expect(f.reply).toHaveBeenLastCalledWith(line.id,['e2e4'],'WHITE');
 expect(typeof answer).toBe('function');
 let status!:(value:ReturnType<typeof f.status>)=>void;f.setRead(()=>new Promise(resolve=>{status=resolve;}));await act(async()=>f.notify());
 await act(async()=>answer({correct:true,done:true,replyUci:'e7e5',expectedSan:'',reason:'Black takes space.'}));expect(screen.queryByRole('img',{name:'Game board'})).toBeNull();expect(screen.queryByText('Black takes space.')).toBeNull();
 await act(async()=>status(f.status('B')));expect(await screen.findByRole('button',{name:line.name})).toBeTruthy();expect(screen.queryByText('You remembered the line.')).toBeNull();
});
it('ignores an older same-account status response after a newer account handoff',async()=>{
 const f=fixture();await start(f);await act(async()=>f.r.last().movable!.events!.after!('e2','e4',{} as never));await screen.findByText('You remembered the line.');
 fireEvent.click(screen.getByRole('button',{name:'All openings'}));fireEvent.click(await screen.findByRole('button',{name:line.name}));await screen.findByRole('button',{name:'Try from memory'});
 let old!:(value:ReturnType<typeof f.status>)=>void,newer!:(value:ReturnType<typeof f.status>)=>void;
 f.setRead(()=>new Promise(resolve=>{old=resolve;}));await act(async()=>f.notify());f.setRead(()=>new Promise(resolve=>{newer=resolve;}));await act(async()=>f.notify());
 await act(async()=>newer(f.status('B')));await act(async()=>old(f.status('A')));
 fireEvent.click(await screen.findByRole('button',{name:line.name}));await screen.findByRole('button',{name:'Show next move'});expect(screen.queryByRole('button',{name:'Try from memory'})).toBeNull();
});
