import {act,fireEvent,screen,waitFor} from '@testing-library/react';
import {vi} from 'vitest';
import {App} from '../../src/App';
import {MiddlegameScreen} from '../../src/screens/Middlegame/MiddlegameScreen';
import {createDemoServices} from '../../src/ui/demoServices';
import {resetUiStores,useNav} from '../../src/ui/stores';
import {START_FEN} from '../../src/ui/chess';
import {playUci} from '../../src/domain/drawRules';
import {recorder,renderUi} from './helpers';
import type {MiddlegameExercise,TrainingServices} from '../../src/ui/services';
beforeEach(()=>resetUiStores());
const SECOND=playUci(START_FEN,'e2e4');
const items:MiddlegameExercise[]=[{id:'first',kind:'SOLITAIRE',title:'First model position',fen:START_FEN,playerColor:'WHITE',prompt:'Choose a move.'},{id:'second',kind:'SOLITAIRE',title:'Second model position',fen:SECOND,playerColor:'BLACK',prompt:'Develop a piece.'}];
function fixture(){const s=createDemoServices();s.training.middlegame.list=vi.fn<TrainingServices['middlegame']['list']>(async(_kind,_pillar,filter)=>filter?.exerciseId?items.filter((item)=>item.id===filter.exerciseId):items);s.training.middlegame.submit=vi.fn(async()=>({correct:true,expectedSan:'Nf6',explanation:'Develop the knight.'}));return s;}

async function waitForPlayablePosition(board: ReturnType<typeof recorder>, fen: string, color: 'white'|'black') {
 // The heading can render before the board adapter receives the new position.
 await waitFor(() => {
  expect(board.last().fen).toBe(fen);
  expect(board.last().movable?.color).toBe(color);
 });
}

test('each repertoire link opens its exact nonfirst Solitaire position through the real app route',async()=>{
 const s=fixture(),r=recorder();s.training.srs.buildSession=async()=>({cards:[{nodeId:'n',arsenalId:'a',fen:START_FEN,playerColor:'WHITE',moveNumber:1}],shockPct:0});s.training.openings.modelGames=async()=>items.map((x)=>({exerciseId:x.id,title:x.title,gameTitle:null,moveNumber:1,ecoCode:null}));useNav.setState({route:'openings',params:{tab:'srs'}});renderUi(<App services={s}/>,{adapter:r.factory});
 fireEvent.click(await screen.findByRole('button',{name:'Open model game Second model position'},{timeout:5000}));
 expect(useNav.getState()).toMatchObject({route:'middlegame',params:{tab:'solitaire',exerciseId:'second'}});
 await screen.findByRole('heading',{name:'Second model position'});
 expect(s.training.middlegame.list).toHaveBeenCalledWith('SOLITAIRE',undefined,{exerciseId:'second'});
 await waitForPlayablePosition(r,SECOND,'black');
 expect(screen.queryByRole('heading',{name:'First model position'})).toBeNull();
});
test('retry retains the selected ID and grading advances only after explicit Next',async()=>{
 const s=fixture(),r=recorder();s.training.middlegame.list=vi.fn<TrainingServices['middlegame']['list']>(async(_kind,_pillar,filter)=>filter?.exerciseId?items.filter((item)=>item.id===filter.exerciseId):items).mockRejectedValueOnce(new Error('Model positions unavailable')).mockResolvedValueOnce([items[1]!]);useNav.setState({params:{tab:'solitaire',exerciseId:'second'}});renderUi(<MiddlegameScreen/>,{services:s,adapter:r.factory});
 expect(await screen.findByText('Model positions unavailable')).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'Retry selected model game'}));
 await screen.findByRole('heading',{name:'Second model position'});
 await waitForPlayablePosition(r,SECOND,'black');
 expect(s.training.middlegame.list).toHaveBeenNthCalledWith(1,'SOLITAIRE',undefined,{exerciseId:'second'});
 expect(s.training.middlegame.list).toHaveBeenNthCalledWith(2,'SOLITAIRE',undefined,{exerciseId:'second'});
 await act(async()=>r.last().movable!.events!.after!('g8','f6',{} as never));
 expect(s.training.middlegame.submit).toHaveBeenCalledWith('second',expect.objectContaining({uciLine:['g8f6']}));
 expect(screen.queryByRole('heading',{name:'First model position'})).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'Next model position'}));
 await screen.findByRole('heading',{name:'First model position'});
 await waitForPlayablePosition(r,START_FEN,'white');
 expect(s.training.middlegame.list).toHaveBeenLastCalledWith('SOLITAIRE',undefined,undefined);
});
test('a missing linked ID never silently falls back to the first available position',async()=>{
 const s=fixture();useNav.setState({params:{tab:'solitaire',exerciseId:'missing'}});renderUi(<MiddlegameScreen/>,{services:s});expect(await screen.findByText('This model game is unavailable')).toBeTruthy();expect(screen.queryByRole('heading',{name:'First model position'})).toBeNull();fireEvent.click(screen.getByRole('button',{name:'Retry selected model game'}));await waitFor(()=>expect(s.training.middlegame.list).toHaveBeenCalledTimes(2));expect(screen.queryByRole('heading',{name:'First model position'})).toBeNull();fireEvent.click(screen.getByRole('button',{name:'Browse model games'}));expect(await screen.findByRole('heading',{name:'First model position'})).toBeTruthy();expect(s.training.middlegame.submit).not.toHaveBeenCalled();
});
