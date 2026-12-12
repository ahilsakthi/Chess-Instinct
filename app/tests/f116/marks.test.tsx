// @vitest-environment happy-dom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { SavedStudyBoard } from '../../src/screens/Research/SavedStudyBoard';
import { recorder, renderUi } from '../ui/helpers';
import { START_FEN } from '../../src/ui/chess';
import { IronChessboard } from '../../src/components/board/IronChessboard';
import { StrictMode } from 'react';
import { BoardAdapterContext } from '../../src/components/board/boardAdapter';

const node={id:'root',studyId:'s',parentId:null,uci:null,san:null,fen:START_FEN,comment:'',evaluations:[],marks:[]};
it('taps a square or arrow, keeps coaching overlays, saves, flips and never dispatches a move while marking', async()=>{
  const r=recorder(), save=vi.fn(async()=>undefined), move=vi.fn();
  const view=renderUi(<SavedStudyBoard node={node} orientation="WHITE" onMove={move} saveMarks={save} arrows={[{orig:'g1',dest:'f3',brush:'blue'}]}/>,{adapter:r.factory});
  fireEvent.click(screen.getByRole('button',{name:'Mark board'}));
  expect(r.last().draggable?.enabled).toBe(false);
  act(()=>r.last().events?.select?.('e4'));
  expect(r.last().drawable?.shapes).toEqual([{orig:'e4',brush:'green'}]);
  expect(r.last().drawable?.autoShapes).toEqual([{orig:'g1',dest:'f3',brush:'blue'}]);
  act(()=>r.last().movable?.events?.after?.('e2','e4',{} as never));expect(move).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Mark type'),{target:{value:'arrow'}});
  act(()=>r.last().events?.select?.('d2'));act(()=>r.last().events?.select?.('d4'));
  fireEvent.click(screen.getByRole('button',{name:'Save marks'}));
  await waitFor(()=>expect(save).toHaveBeenCalledWith([{orig:'e4',brush:'green'},{orig:'d2',dest:'d4',brush:'green'}]));
  view.rerender(<SavedStudyBoard node={{...node,marks:[{orig:'e4',brush:'green'}]}} orientation="BLACK" onMove={move} saveMarks={save}/>);
  expect(r.last().orientation).toBe('black');expect(r.last().drawable?.shapes?.[0]?.orig).toBe('e4');
});

it('supports keyboard coordinates and failed-save retry, and clears only local marks',async()=>{
  const r=recorder(),save=vi.fn().mockRejectedValueOnce(new Error('Could not save marks.')).mockResolvedValue(undefined);
  renderUi(<SavedStudyBoard node={node} orientation="WHITE" saveMarks={save} onMove={()=>undefined}/>,{adapter:r.factory});
  fireEvent.click(screen.getByRole('button',{name:'Mark board'}));
  fireEvent.change(screen.getByLabelText('From square'),{target:{value:'a1'}});
  fireEvent.click(screen.getByRole('button',{name:'Add mark'}));
  fireEvent.click(screen.getByRole('button',{name:'Save marks'}));
  expect(await screen.findByText('Could not save marks.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Retry saving marks'}));
  expect(await screen.findByText('Marks saved.')).toBeTruthy();expect(save).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button',{name:'Clear marks'}));expect(r.last().drawable?.shapes).toEqual([]);
  expect(save).toHaveBeenCalledTimes(2);
});

it('resets pending origin and draft for a newly selected node and reopens its own saved marks',()=>{
  const r=recorder(),save=vi.fn(async()=>undefined);
  const view=renderUi(<SavedStudyBoard node={node} orientation="WHITE" saveMarks={save} onMove={()=>undefined}/>,{adapter:r.factory});
  fireEvent.click(screen.getByRole('button',{name:'Mark board'}));fireEvent.change(screen.getByLabelText('Mark type'),{target:{value:'arrow'}});
  act(()=>r.last().events?.select?.('d2'));expect(screen.getByText(/Arrow starts on d2/)).toBeTruthy();
  view.rerender(<SavedStudyBoard node={{...node,id:'child',marks:[{orig:'a8',brush:'red'}]}} orientation="BLACK" saveMarks={save} onMove={()=>undefined}/>);
  expect(screen.queryByText(/Arrow starts/)).toBeNull();expect(r.last().drawable?.shapes).toEqual([{orig:'a8',brush:'red'}]);
  expect(save).not.toHaveBeenCalled();
});

it('never exposes the saved-study mark controls or marks in active Play',()=>{
  const r=recorder();
  renderUi(<IronChessboard mode="LIVE" fen={START_FEN} playerColor="WHITE" marks={[{orig:'a1',brush:'red'}]} allowDraw/>,{adapter:r.factory});
  expect(screen.queryByRole('button',{name:'Mark board'})).toBeNull();
  expect(r.last().drawable?.enabled).toBe(false);expect(r.last().drawable?.shapes).toBeUndefined();
});

it('shows a saved mark after unmount/reopen and does not mutate the passed node',async()=>{
  const r=recorder(),original={...node,marks:[{orig:'c4',brush:'blue' as const}]},save=vi.fn(async()=>undefined);
  const view=renderUi(<SavedStudyBoard node={original} orientation="BLACK" saveMarks={save} onMove={()=>undefined}/>,{adapter:r.factory});
  expect(r.last().drawable?.shapes).toEqual(original.marks);view.unmount();
  renderUi(<SavedStudyBoard node={original} orientation="WHITE" saveMarks={save} onMove={()=>undefined}/>,{adapter:r.factory});
  fireEvent.click(screen.getByRole('button',{name:'Mark board'}));fireEvent.click(screen.getByRole('button',{name:'Clear marks'}));
  expect(original.marks).toEqual([{orig:'c4',brush:'blue'}]);expect(save).not.toHaveBeenCalled();
});

it('accepts a refreshed saved node while clean and preserves an unsaved draft on refresh',()=>{
  const r=recorder(),save=vi.fn(async()=>undefined);
  const view=renderUi(<SavedStudyBoard node={node} orientation="WHITE" saveMarks={save} onMove={()=>undefined}/>,{adapter:r.factory});
  view.rerender(<SavedStudyBoard node={{...node,marks:[{orig:'h8',brush:'red'}]}} orientation="WHITE" saveMarks={save} onMove={()=>undefined}/>);
  expect(r.last().drawable?.shapes).toEqual([{orig:'h8',brush:'red'}]);
  fireEvent.click(screen.getByRole('button',{name:'Mark board'}));act(()=>r.last().events?.select?.('a1'));
  view.rerender(<SavedStudyBoard node={{...node,marks:[{orig:'c3',brush:'blue'}]}} orientation="WHITE" saveMarks={save} onMove={()=>undefined}/>);
  expect(r.last().drawable?.shapes).toEqual([{orig:'h8',brush:'red'},{orig:'a1',brush:'green'}]);
});

it('recovers from a rejected save and retries successfully after StrictMode effect remount',async()=>{
  const r=recorder(),save=vi.fn().mockRejectedValueOnce(new Error('Save failed. Try again.')).mockResolvedValue(undefined);
  render(<StrictMode><BoardAdapterContext.Provider value={r.factory}><SavedStudyBoard node={node} orientation="WHITE" saveMarks={save} onMove={()=>undefined}/></BoardAdapterContext.Provider></StrictMode>);
  fireEvent.click(screen.getByRole('button',{name:'Mark board'}));act(()=>r.last().events?.select?.('e4'));
  fireEvent.click(screen.getByRole('button',{name:'Save marks'}));
  expect(await screen.findByText('Save failed. Try again.')).toBeTruthy();
  const retry=screen.getByRole('button',{name:'Retry saving marks'});expect((retry as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(retry);expect(await screen.findByText('Marks saved.')).toBeTruthy();expect(save).toHaveBeenCalledTimes(2);
});
