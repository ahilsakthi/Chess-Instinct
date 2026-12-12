import {act,fireEvent,screen,waitFor} from '@testing-library/react';
import {vi} from 'vitest';
import {LiveGame} from '../../src/screens/Play/LiveGame';
import {createDemoServices} from '../../src/ui/demoServices';
import {resetUiStores} from '../../src/ui/stores';
import {playUci} from '../../src/domain/drawRules';
import {START_FEN} from '../../src/ui/chess';
import {liveGame,recorder,renderUi,setVisibility} from './helpers';
import type {CommitMoveResult,LiveGameView} from '../../src/ui/services';
import type {BoardAdapterFactory,BoardConfig} from '../../src/components/board/boardAdapter';
beforeEach(()=>{resetUiStores();setVisibility('visible');});
const E4=playUci(START_FEN,'e2e4'),BOTH=playUci(E4,'e7e5');
function fixture(){
 const s=createDemoServices(),g=liveGame({mode:'COACHING',casual:{takeBacksRemaining:3,freeHintAvailable:true}});
 const reply:LiveGameView={...g,fen:BOTH,moves:[{ply:1,uci:'e2e4',san:'e4',side:'WHITE'},{ply:2,uci:'e7e5',san:'e5',side:'BLACK'}]};
 let resolve!:(r:CommitMoveResult)=>void,reject!:(e:Error)=>void;
 const first=new Promise<CommitMoveResult>((yes,no)=>{resolve=yes;reject=no;});
 const commit=vi.fn<typeof s.gameService.commitMove>().mockImplementationOnce(()=>first).mockImplementation(()=>new Promise<CommitMoveResult>(()=>{}));s.gameService.commitMove=commit;s.gameService.getActiveGame=async()=>reply;
 return{s,g,reply,commit,resolve:(game=reply)=>resolve({game}),reject};
}
async function waiting(f=fixture()){
 const r=recorder(),view=renderUi(<LiveGame initial={f.g} onExit={()=>{}}/>,{services:f.s,adapter:r.factory});const toggle=await screen.findByRole('checkbox',{name:'Premoves'});expect((toggle as HTMLInputElement).checked).toBe(false);fireEvent.click(toggle);await act(async()=>r.last().movable!.events!.after!('e2','e4',{} as never));await waitFor(()=>expect(r.last().premovable?.enabled).toBe(true));return{...f,r,view};
}
test('one opt-in candidate stays uncommitted until a legal authoritative reply and uses the normal UCI path once',async()=>{
 const f=await waiting();act(()=>f.r.last().premovable!.events!.set!('g1','f3',{}));expect(f.commit).toHaveBeenCalledTimes(1);expect(f.r.last().fen).toBe(E4);expect(await screen.findByText('Move queued.')).toBeTruthy();await act(async()=>f.resolve());await waitFor(()=>expect(f.commit).toHaveBeenCalledTimes(2));expect(f.commit).toHaveBeenLastCalledWith(expect.objectContaining({gameId:f.g.id,uci:'g1f3',clientMoveId:expect.any(String),clientTimeSpentMs:0}));expect(screen.queryByRole('button',{name:'Cancel queued move'})).toBeNull();
});
test('an authoritative reply can make the queued move illegal without sending it',async()=>{
 const f=await waiting();act(()=>f.r.last().premovable!.events!.set!('e4','e5',{}));await screen.findByText('Move queued.');await act(async()=>f.resolve());expect(await screen.findByText('That queued move is no longer legal.')).toBeTruthy();expect(f.commit).toHaveBeenCalledTimes(1);expect(f.r.last().fen).toBe(BOTH);
});
test.each(['manual','off','error','end','game change'] as const)('queue is cancelled by %s and stale callbacks cannot recreate it',async(reason)=>{
 const f=await waiting(),oldSet=f.r.last().premovable!.events!.set!;act(()=>oldSet('g1','f3',{}));await screen.findByText('Move queued.');
 if(reason==='manual')fireEvent.click(screen.getByRole('button',{name:'Cancel queued move'}));
 if(reason==='off')fireEvent.click(screen.getByRole('checkbox',{name:'Premoves'}));
 if(reason==='error')await act(async()=>f.reject(new Error('Move rejected')));
 if(reason==='game change')f.view.rerender(<LiveGame initial={{...f.g,id:'other'}} onExit={()=>{}}/>);
 if(reason==='end')await act(async()=>f.resolve({...f.reply,status:'COMPLETED',result:'1/2-1/2'}));
 act(()=>oldSet('g1','f3',{}));
 if(reason!=='error' && reason!=='end')await act(async()=>f.resolve());
 expect(screen.queryByRole('button',{name:'Cancel queued move'})).toBeNull();expect(f.commit).toHaveBeenCalledTimes(1);
});
test('background pause clears the queue before resume, even with a reply in flight',async()=>{
 const f=await waiting();const frozen={...f.reply,clock:{...f.reply.clock,runningSince:null}};f.s.gameService.pause=vi.fn(async()=>frozen);f.s.gameService.resume=vi.fn(async()=>f.reply);act(()=>f.r.last().premovable!.events!.set!('g1','f3',{}));await screen.findByText('Move queued.');await act(async()=>setVisibility('hidden'));await act(async()=>f.resolve(frozen));expect(screen.queryByRole('button',{name:'Cancel queued move'})).toBeNull();Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});fireEvent.click(screen.getByRole('button',{name:'Paused — tap to resume'}));await waitFor(()=>expect(f.s.gameService.resume).toHaveBeenCalled());expect(f.commit).toHaveBeenCalledTimes(1);
});
test.each([{mode:'SPARRING' as const},{mode:'CALIBRATION' as const},{mode:'ENDGAME' as const},{mode:'BRIDGE' as const},{localPlayerGame:true},{casual:undefined}])('premoves never appear outside eligible casual bot play: %o',async(overrides)=>{
 const f=fixture(),r=recorder();renderUi(<LiveGame initial={{...f.g,...overrides}} onExit={()=>{}}/>,{services:f.s,adapter:r.factory});await act(async()=>{});expect(screen.queryByRole('checkbox',{name:'Premoves'})).toBeNull();expect(r.last().premovable?.enabled).toBe(false);
});
test('touch-move disables opt-in and never enables a premove board',async()=>{
 const f=fixture(),r=recorder();renderUi(<LiveGame initial={{...f.g,touchMoveStrict:true}} onExit={()=>{}}/>,{services:f.s,adapter:r.factory});expect((await screen.findByRole('checkbox',{name:'Premoves'}) as HTMLInputElement).disabled).toBe(true);expect(r.last().premovable?.enabled).toBe(false);
});
test.each([true,false])('queued promotion requires a chosen piece before reply; choice=%s',async(choose)=>{
 const f=fixture(),fen='7k/P7/8/8/8/8/8/4K3 b - - 0 1',after=playUci(fen,'h8h7'),g={...f.g,startingFen:fen,fen,moves:[]},r=recorder();f.s.gameService.getActiveGame=async()=>({...g,fen:after,moves:[{ply:1,uci:'h8h7',san:'Kh7',side:'BLACK'}]});renderUi(<LiveGame initial={g} onExit={()=>{}}/>,{services:f.s,adapter:r.factory});fireEvent.click(await screen.findByRole('checkbox',{name:'Premoves'}));act(()=>r.last().premovable!.events!.set!('a7','a8',{}));expect(f.commit).not.toHaveBeenCalled();expect(screen.getByRole('button',{name:'Knight'})).toBeTruthy();if(choose)fireEvent.click(screen.getByRole('button',{name:'Knight'}));expect(f.commit).not.toHaveBeenCalled();await act(async()=>setVisibility('visible'));if(choose)await waitFor(()=>expect(f.commit).toHaveBeenCalledWith(expect.objectContaining({uci:'a7a8n'})));else expect(f.commit).not.toHaveBeenCalled();expect(f.commit.mock.calls.some(([input])=>input.uci==='a7a8q')).toBe(false);
});
test.each([true,false])('replacing a candidate with promotion=%s invalidates the old choice and deferred widget callbacks',async(promotionLast)=>{
 const f=fixture(),fen='7k/P7/8/8/8/8/8/4K1N1 b - - 0 1',after=playUci(fen,'h8h7'),g={...f.g,startingFen:fen,fen,moves:[]};
 let config!:BoardConfig,widgetQueued=false;
 const adapter:BoardAdapterFactory=(_el,c)=>{config=c;return{set:(next)=>{config=next;},destroy:()=>{},cancelPremove:()=>{if(widgetQueued){widgetQueued=false;const unset=config.premovable?.events?.unset;setTimeout(()=>unset?.(),0);}}};};
 const queue=(from:string,to:string)=>{if(widgetQueued){widgetQueued=false;const unset=config.premovable?.events?.unset;setTimeout(()=>unset?.(),0);}widgetQueued=true;const set=config.premovable!.events!.set!;setTimeout(()=>set(from as never,to as never,{}),0);};
 f.s.gameService.getActiveGame=async()=>({...g,fen:after,moves:[{ply:1,uci:'h8h7',san:'Kh7',side:'BLACK'}]});renderUi(<LiveGame initial={g} onExit={()=>{}}/>,{services:f.s,adapter});fireEvent.click(await screen.findByRole('checkbox',{name:'Premoves'}));
 await act(async()=>{queue(promotionLast?'g1':'a7',promotionLast?'f3':'a8');await new Promise(resolve=>setTimeout(resolve,20));});await act(async()=>{queue(promotionLast?'a7':'g1',promotionLast?'a8':'f3');await new Promise(resolve=>setTimeout(resolve,20));});
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});
 if(promotionLast)expect(screen.getByRole('button',{name:'Knight'})).toBeTruthy();else expect(screen.queryByRole('button',{name:'Knight'})).toBeNull();
 await act(async()=>setVisibility('visible'));
 if(promotionLast){expect(f.commit).not.toHaveBeenCalled();expect(screen.queryByRole('button',{name:'Knight'})).toBeNull();}
 else await waitFor(()=>expect(f.commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({uci:'g1f3'})));
});
