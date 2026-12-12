import { vi } from 'vitest';
import { playChessFeedback,playMoveSound } from '../../src/components/board/moveSound';
import { playBoardHaptic } from '../../src/platform/boardFeedback';

const native=vi.hoisted(()=>({enabled:false,available:true,play:vi.fn(async()=>({played:true}))}));
vi.mock('@capacitor/core',()=>({Capacitor:{isNativePlatform:()=>native.enabled,isPluginAvailable:()=>native.available},registerPlugin:()=>({play:native.play})}));
let frequencies:number[],closed:number,contexts:number,oscillators:number,releaseResume:(()=>void)|undefined;
class AudioMock {
 currentTime=0;destination={};
 constructor(){contexts++;}
 resume(){return releaseResume===undefined?Promise.resolve():new Promise<void>(r=>{releaseResume=r;});}
 close(){closed++;return Promise.resolve();}
 createOscillator(){oscillators++;const frequency={set value(v:number){frequencies.push(v);}};return {frequency,type:'sine',connect:()=>{},start:()=>{},stop:()=>{},onended:null};}
 createGain(){return {gain:{setValueAtTime:()=>{},exponentialRampToValueAtTime:()=>{}},connect:()=>{}};}
}
beforeEach(()=>{frequencies=[];closed=contexts=oscillators=0;releaseResume=undefined;native.enabled=false;native.available=true;native.play.mockReset().mockResolvedValue({played:true});document.documentElement.dataset.sound='on';document.documentElement.dataset.haptics='on';Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});vi.stubGlobal('AudioContext',AudioMock);Object.defineProperty(navigator,'vibrate',{configurable:true,value:vi.fn(()=>true)});});
afterEach(()=>{vi.unstubAllGlobals();delete document.documentElement.dataset.sound;delete document.documentElement.dataset.haptics;});
test('sound off retains haptics; vibration off retains distinct audio including low clock',async()=>{
 document.documentElement.dataset.sound='off';playChessFeedback('check');expect(navigator.vibrate).toHaveBeenCalledWith([12,35,12]);expect(contexts).toBe(0);
 vi.mocked(navigator.vibrate).mockClear();document.documentElement.dataset.sound='on';document.documentElement.dataset.haptics='off';
 for(const cue of ['move','capture','check','end','low-clock'] as const)playChessFeedback(cue);
 await Promise.resolve();expect(navigator.vibrate).not.toHaveBeenCalled();expect(frequencies).toEqual([660,440,330,784,988,523,659,784,330,330]);
});
test('native dispatch respects plugin result and preference, never falls back around system settings',async()=>{
 native.enabled=true;native.play.mockResolvedValue({played:false});playBoardHaptic('capture');await Promise.resolve();expect(native.play).toHaveBeenCalledExactlyOnceWith({kind:'capture'});expect(navigator.vibrate).not.toHaveBeenCalled();
 document.documentElement.dataset.haptics='off';playBoardHaptic('move');expect(native.play).toHaveBeenCalledTimes(1);
});
test('hidden feedback and late audio resume produce no cue',async()=>{
 releaseResume=()=>{};playMoveSound('end');Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});releaseResume();await Promise.resolve();expect(oscillators).toBe(0);expect(closed).toBe(1);
 playChessFeedback('low-clock');expect(contexts).toBe(1);expect(navigator.vibrate).not.toHaveBeenCalled();
});
test('audio unavailable after resume remains optional without an unhandled rejection',async()=>{
 vi.spyOn(AudioMock.prototype,'createOscillator').mockImplementationOnce(()=>{throw new Error('Audio stopped');});
 playMoveSound('move');await Promise.resolve();await Promise.resolve();expect(closed).toBe(1);
});
