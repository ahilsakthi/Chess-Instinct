import {act,fireEvent,screen,waitFor} from '@testing-library/react';
import {vi} from 'vitest';
import {OpeningsScreen} from '../../src/screens/Openings/OpeningsScreen';
import {createDemoServices} from '../../src/ui/demoServices';
import {resetUiStores,useNav} from '../../src/ui/stores';
import {START_FEN} from '../../src/ui/chess';
import {playUci} from '../../src/domain/drawRules';
import {recorder,renderUi} from './helpers';
import type {LiveGameView} from '../../src/ui/services';
const TAIL=playUci(playUci(START_FEN,'e2e4'),'e7e5');
beforeEach(()=>{resetUiStores();useNav.setState({params:{tab:'srs'}});});
function fixture(firstTime:boolean){const s=createDemoServices();s.training.srs.buildSession=vi.fn(async()=>({cards:[{nodeId:'tail',arsenalId:'a',fen:START_FEN,playerColor:'WHITE' as const,moveNumber:1,firstTime,expectedUci:'e2e4',expectedSan:'e4'}],shockPct:0}));s.training.srs.review=vi.fn(async()=>({correct:true,expectedSan:'e4',requeued:false,offerBridgeFen:TAIL}));return s;}
test.each([true,false])('a legitimate bridge tail from firstTime=%s starts from its exact offered FEN',async(firstTime)=>{
 const s=fixture(firstTime),r=recorder();s.gameService.createGame=vi.fn(s.gameService.createGame);renderUi(<OpeningsScreen />,{services:s,adapter:r.factory});
 if(firstTime){fireEvent.click(await screen.findByRole('button',{name:'Show move'}));fireEvent.click(screen.getByRole('button',{name:'Continue'}));}
 else{await waitFor(()=>expect(r.last()?.movable?.events?.after).toBeTypeOf('function'));await act(async()=>r.last().movable!.events!.after!('e2','e4',{} as never));fireEvent.click(await screen.findByRole('button',{name:'Next'}));}
 fireEvent.click(await screen.findByRole('button',{name:'Play on from the end of the line (Bridge)'}));await waitFor(()=>expect(s.gameService.createGame).toHaveBeenCalledExactlyOnceWith({mode:'BRIDGE',engineProfile:'LADDER_CLUB_PLUS',playerColor:'WHITE',timeControl:{initialSec:900,incrementSec:10,preset:'15+10'},startingFen:TAIL}));
});
test('Bridge start busy/error is visible and a new session clears the previous offer',async()=>{
 const s=fixture(false),r=recorder();let reject!:(e:Error)=>void;s.gameService.createGame=vi.fn(()=>new Promise<LiveGameView>((_resolve,fail)=>{reject=fail;}));renderUi(<OpeningsScreen />,{services:s,adapter:r.factory});await waitFor(()=>expect(r.last()?.movable?.events?.after).toBeTypeOf('function'));await act(async()=>r.last().movable!.events!.after!('e2','e4',{} as never));fireEvent.click(await screen.findByRole('button',{name:'Next'}));const bridge=screen.getByRole('button',{name:'Play on from the end of the line (Bridge)'});fireEvent.click(bridge);fireEvent.click(bridge);expect((bridge as HTMLButtonElement).disabled).toBe(true);expect(s.gameService.createGame).toHaveBeenCalledTimes(1);await act(async()=>reject(new Error('Could not start bridge')));expect(await screen.findByText('Could not start bridge')).toBeTruthy();
 s.training.srs.buildSession=async()=>({cards:[],shockPct:0});fireEvent.click(screen.getByRole('button',{name:'New session'}));await screen.findByText('All due lines reviewed.');expect(screen.queryByRole('button',{name:'Play on from the end of the line (Bridge)'})).toBeNull();expect(screen.queryByText('Could not start bridge')).toBeNull();
});
