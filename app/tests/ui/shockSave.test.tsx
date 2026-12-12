import {act,fireEvent,screen,waitFor} from '@testing-library/react';
import {vi} from 'vitest';
import {OpeningsScreen} from '../../src/screens/Openings/OpeningsScreen';
import {createDemoServices} from '../../src/ui/demoServices';
import {resetUiStores,useNav} from '../../src/ui/stores';
import {recorder,renderUi} from './helpers';
beforeEach(()=>{resetUiStores();useNav.setState({params:{tab:'srs'}});});
async function mount(save:((id:string)=>Promise<void>)|undefined,offer=true){
 const s=createDemoServices(),r=recorder();s.training.srs.buildSession=async()=>({cards:[{nodeId:'shock:anchor',arsenalId:'a',fen:'4k3/8/8/8/8/8/4P3/4K3 w - - 0 1',playerColor:'WHITE',moveNumber:1,isShock:true}],shockPct:28});s.training.srs.review=async()=>({correct:true,expectedSan:'e4',explanation:'This is a sound line.',requeued:false,...(offer?{shockDrillId:'verified-shock'}:{})});Object.assign(s.training.srs,{saveShockToRepertoire:save});renderUi(<OpeningsScreen />,{services:s,adapter:r.factory});
 expect(screen.queryByRole('button',{name:'Save this line'})).toBeNull();await waitFor(()=>expect(r.last()?.movable?.events?.after).toBeTypeOf('function'));await act(async()=>r.last().movable!.events!.after!('e2','e4',{} as never));await screen.findByText('This is a sound line.');return s;
}
test('verified shock feedback saves one exact ID with pending and successful state, no duplicate click',async()=>{
 let release!:()=>void;const save=vi.fn((_id:string)=>new Promise<void>(resolve=>{release=resolve;}));await mount(save);const button=screen.getByRole('button',{name:'Save this line'});fireEvent.click(button);fireEvent.click(button);expect(save).toHaveBeenCalledExactlyOnceWith('verified-shock');expect((button as HTMLButtonElement).disabled).toBe(true);expect(screen.getByRole('button',{name:'Saving line…'})).toBeTruthy();await act(async()=>release());expect(await screen.findByText('Line saved to your openings.')).toBeTruthy();expect(screen.queryByRole('button',{name:'Save this line'})).toBeNull();
});
test('failed saving keeps feedback and supports an explicit successful retry',async()=>{
 const save=vi.fn<((id:string)=>Promise<void>)>().mockRejectedValueOnce(new Error('Could not save this line')).mockResolvedValueOnce(undefined);await mount(save);fireEvent.click(screen.getByRole('button',{name:'Save this line'}));expect(await screen.findByText('Could not save this line')).toBeTruthy();expect(screen.getByText('This is a sound line.')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Retry saving line'}));expect(await screen.findByText('Line saved to your openings.')).toBeTruthy();expect(save).toHaveBeenCalledTimes(2);expect(save).toHaveBeenLastCalledWith('verified-shock');expect(screen.queryByRole('button',{name:'Retry saving line'})).toBeNull();
});
test.each([[false,true],[true,false]])('save is absent unless verified ID=%s and service=%s both exist',async(hasId,hasPort)=>{await mount(hasPort?async()=>{}:undefined,hasId);expect(screen.queryByRole('button',{name:'Save this line'})).toBeNull();});
