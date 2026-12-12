import { act,screen } from '@testing-library/react';
import { vi } from 'vitest';
import { BotGame } from '../../src/screens/Play/BotGame';
import { IronChessboard } from '../../src/components/board/IronChessboard';
import { createDemoServices } from '../../src/ui/demoServices';
import { playChessFeedback } from '../../src/components/board/moveSound';
import type { BotGameView } from '../../src/ui/services';
import { START_FEN } from '../../src/ui/chess';
import { playUci } from '../../src/domain/drawRules';
import { recorder,renderUi } from './helpers';

vi.mock('../../src/components/board/moveSound',async(original)=>({...await original<typeof import('../../src/components/board/moveSound')>(),playChessFeedback:vi.fn()}));
beforeEach(()=>{vi.mocked(playChessFeedback).mockClear();Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});});
function botFixture(fen=START_FEN){
 const s=createDemoServices();let listener:((g:BotGameView)=>void)|undefined;
 s.lichess.bot.subscribe=cb=>{listener=cb;return()=>{listener=undefined;};};
 const initial:BotGameView={lichessGameId:'b',botName:'maia1',playerColor:'WHITE',startingFen:fen,fen,moves:[],whiteMs:60_000,blackMs:60_000,status:'started',ongoing:true,result:'*'};
 return {s,initial,emit:(g:BotGameView)=>act(()=>listener?.(g))};
}
test('bot non-board result and own-clock streams cue once; opponent and initial history stay silent',()=>{
 const f=botFixture(),r=renderUi(<BotGame initial={f.initial} onExit={()=>{}} />,{services:f.s,adapter:recorder().factory});
 f.emit({...f.initial,whiteMs:29_000});expect(playChessFeedback).toHaveBeenCalledExactlyOnceWith('low-clock');
 f.emit({...f.initial,whiteMs:28_000});expect(playChessFeedback).toHaveBeenCalledTimes(1);
 f.emit({...f.initial,ongoing:false,result:'1-0'});expect(playChessFeedback).toHaveBeenLastCalledWith('end');expect(playChessFeedback).toHaveBeenCalledTimes(2);r.unmount();
 vi.mocked(playChessFeedback).mockClear();renderUi(<BotGame initial={{...f.initial,ongoing:false,result:'1-0'}} onExit={()=>{}} />,{services:f.s,adapter:recorder().factory});expect(playChessFeedback).not.toHaveBeenCalled();expect(screen.getByLabelText('Game result')).toBeTruthy();
});
test('bot checkmate transition emits one end cue, not a board end plus result cue',()=>{
 const f=botFixture('7k/8/5KQ1/8/8/8/8/8 w - - 0 1');renderUi(<BotGame initial={f.initial} onExit={()=>{}} />,{services:f.s,adapter:recorder().factory});
 f.emit({...f.initial,fen:'7k/6Q1/5K2/8/8/8/8/8 b - - 1 1',ongoing:false,result:'1-0'});expect(playChessFeedback).toHaveBeenCalledExactlyOnceWith('end');
});
test('bot opponent low-clock updates and hidden own-clock updates stay silent',()=>{
 const f=botFixture(playUci(START_FEN,'e2e4'));renderUi(<BotGame initial={f.initial} onExit={()=>{}} />,{services:f.s,adapter:recorder().factory});
 f.emit({...f.initial,blackMs:20_000});expect(playChessFeedback).not.toHaveBeenCalled();
 Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});f.emit({...f.initial,fen:START_FEN,whiteMs:20_000});expect(playChessFeedback).not.toHaveBeenCalled();
});
test('bot own clock warns at the projected30second crossing without a second stream packet; cancels on turn and background',()=>{
 vi.useFakeTimers();
 try {
  const f=botFixture(),initial={...f.initial,whiteMs:80_000},r=renderUi(<BotGame initial={initial} onExit={()=>{}} />,{services:f.s,adapter:recorder().factory});
  act(()=>vi.advanceTimersByTime(49_999));expect(playChessFeedback).not.toHaveBeenCalled();act(()=>vi.advanceTimersByTime(1));expect(playChessFeedback).toHaveBeenCalledExactlyOnceWith('low-clock');act(()=>vi.advanceTimersByTime(60_000));expect(playChessFeedback).toHaveBeenCalledTimes(1);r.unmount();
  vi.mocked(playChessFeedback).mockClear();const next=botFixture(),nextRender=renderUi(<BotGame initial={{...next.initial,whiteMs:80_000}} onExit={()=>{}} />,{services:next.s,adapter:recorder().factory});
  act(()=>vi.advanceTimersByTime(20_000));next.emit({...next.initial,fen:playUci(START_FEN,'e2e4')});act(()=>vi.advanceTimersByTime(60_000));expect(playChessFeedback).not.toHaveBeenCalledWith('low-clock');nextRender.unmount();vi.mocked(playChessFeedback).mockClear();
  const hidden=botFixture();renderUi(<BotGame initial={{...hidden.initial,whiteMs:80_000}} onExit={()=>{}} />,{services:hidden.s,adapter:recorder().factory});Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});act(()=>vi.advanceTimersByTime(50_000));expect(playChessFeedback).not.toHaveBeenCalled();
 }finally{vi.useRealTimers();}
});
test('live rollback and same-ply correction stay silent while forward moves and study navigation keep feedback',()=>{
 const e4=playUci(START_FEN,'e2e4'),r=renderUi(<IronChessboard mode="LIVE" fen={START_FEN} />,{adapter:recorder().factory});
 r.rerender(<IronChessboard mode="LIVE" fen={e4} />);expect(playChessFeedback).toHaveBeenCalledExactlyOnceWith('move');
 r.rerender(<IronChessboard mode="LIVE" fen={START_FEN} />);expect(playChessFeedback).toHaveBeenCalledTimes(1);
 r.rerender(<IronChessboard mode="LIVE" fen={START_FEN.replace('0 1','2 1')} />);expect(playChessFeedback).toHaveBeenCalledTimes(1);
 r.rerender(<IronChessboard mode="STUDY" fen={e4} />);r.rerender(<IronChessboard mode="STUDY" fen={START_FEN} />);expect(playChessFeedback).toHaveBeenCalledTimes(3);
});
