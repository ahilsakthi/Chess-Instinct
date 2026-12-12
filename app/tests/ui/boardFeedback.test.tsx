import { act,render } from '@testing-library/react';
import { vi } from 'vitest';
import { Clocks } from '../../src/components/board/Clocks';
import { useGameEndFeedback } from '../../src/components/board/GameFeedback';
import { playChessFeedback } from '../../src/components/board/moveSound';
import type { ClockState } from '../../src/shared/types';

vi.mock('../../src/components/board/moveSound',()=>({playChessFeedback:vi.fn()}));
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(new Date('2026-12-11T10:00:00Z'));vi.mocked(playChessFeedback).mockClear();Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});});
afterEach(()=>vi.useRealTimers());
const clock=():ClockState=>({whiteMs:31_000,blackMs:60_000,incrementMs:10_000,runningSince:new Date().toISOString()});
test('low clock cues once for the player at30seconds, never for opponent, paused or background clocks',()=>{
 const c=clock(),r=render(<Clocks clock={c} turn="WHITE" playerColor="WHITE" status="ACTIVE" />);
 act(()=>vi.advanceTimersByTime(1250));expect(playChessFeedback).toHaveBeenCalledExactlyOnceWith('low-clock');
 act(()=>vi.advanceTimersByTime(2000));expect(playChessFeedback).toHaveBeenCalledTimes(1);
 r.rerender(<Clocks clock={{...c,whiteMs:20_000,runningSince:null}} turn="WHITE" playerColor="WHITE" status="ACTIVE" />);expect(playChessFeedback).toHaveBeenCalledTimes(1);
 r.unmount();vi.mocked(playChessFeedback).mockClear();
 render(<Clocks clock={{...c,blackMs:20_000}} turn="BLACK" playerColor="WHITE" status="ACTIVE" />);act(()=>vi.advanceTimersByTime(1000));expect(playChessFeedback).not.toHaveBeenCalled();
});
test('local two-player cues the running side; hidden clock never emits a late cue',()=>{
 Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
 const c={...clock(),blackMs:20_000},r=render(<Clocks clock={c} turn="BLACK" playerColor="WHITE" status="ACTIVE" notifyBoth />);
 act(()=>vi.advanceTimersByTime(1000));expect(playChessFeedback).not.toHaveBeenCalled();
 Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});act(()=>vi.advanceTimersByTime(250));expect(playChessFeedback).toHaveBeenCalledExactlyOnceWith('low-clock');
 r.rerender(<Clocks clock={c} turn="BLACK" playerColor="WHITE" status="COMPLETED" notifyBoth />);act(()=>vi.advanceTimersByTime(1000));expect(playChessFeedback).toHaveBeenCalledTimes(1);
});
test('game end feedback occurs only on the active-to-completed transition, not opening a finished game',()=>{
 function Cue({status,id='g'}:{status:'ACTIVE'|'COMPLETED';id?:string}){useGameEndFeedback(id,status);return null;}
 const r=render(<Cue status="ACTIVE" />);r.rerender(<Cue status="COMPLETED" />);r.rerender(<Cue status="COMPLETED" />);expect(playChessFeedback).toHaveBeenCalledExactlyOnceWith('end');
 r.rerender(<Cue id="other" status="COMPLETED" />);expect(playChessFeedback).toHaveBeenCalledTimes(1);
});
