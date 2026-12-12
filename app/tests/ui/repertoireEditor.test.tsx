import { act,fireEvent,screen,waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { OpeningsScreen } from '../../src/screens/Openings/OpeningsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores,useNav } from '../../src/ui/stores';
import { recorder,renderUi } from './helpers';
import { START_FEN } from '../../src/ui/chess';
import { playUci } from '../../src/domain/drawRules';
import type { RepertoireTreeNode } from '../../src/domain/openingsLab';

beforeEach(() => resetUiStores());
test('F068 editor adds a legal branch and saves the selected node note through canonical APIs',async () => {
  const s = createDemoServices(), arsenal = (await s.training.repertoire.list())[0]!, nodes: RepertoireTreeNode[] = [];
  s.training.repertoire.tree = async () => [...nodes];
  s.training.repertoire.addMove = vi.fn(async (_id: string,input: { parentId: string | null; uci: string }): Promise<RepertoireTreeNode> => {
    const before = input.parentId ? nodes.find((n) => n.id === input.parentId)!.fenAfter : START_FEN;
    const node = { id: 'new',parentId: input.parentId,fenBefore: before,fenAfter: playUci(before,input.uci),uci: input.uci,san: 'e4',playerMove: true,note: null }; nodes.push(node); return node;
  });
  s.training.repertoire.saveNote = vi.fn(async (_a: string,id: string,note: string) => { nodes.find((n) => n.id === id)!.note = note; });
  useNav.setState({ params: { tab: 'arsenals' } }); const r = recorder(); renderUi(<OpeningsScreen />, { services: s,adapter: r.factory });
  fireEvent.click(await screen.findByRole('button',{ name: `Edit ${arsenal.name}` }));
  await screen.findByLabelText('Repertoire editor');
  await waitFor(() => expect(r.last()?.movable?.events?.after).toBeTypeOf('function'));
  await act(async () => { r.last().movable!.events!.after!('e2','e4',{} as never); });
  await waitFor(() => expect(s.training.repertoire.addMove).toHaveBeenCalledWith(arsenal.id,{ parentId: null,uci: 'e2e4' }));
  fireEvent.change(screen.getByLabelText('Move note'),{ target: { value: 'Take space in the centre.' } });
  fireEvent.click(screen.getByRole('button',{ name: 'Save move note' }));
  await waitFor(() => expect(s.training.repertoire.saveNote).toHaveBeenCalledWith(arsenal.id,'new','Take space in the centre.'));
  expect(await screen.findByText('Move note saved.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{ name: 'Back to opening sets' }));
  expect(await screen.findByRole('button',{ name: `Edit ${arsenal.name}` })).toBeTruthy();
});

test('F068 a leaf removal can be cancelled, retains its tree on error and selects its parent after confirmation',async () => {
  const s = createDemoServices(), arsenal = (await s.training.repertoire.list())[0]!;
  const e4 = playUci(START_FEN,'e2e4'), e5 = playUci(e4,'e7e5');
  const nodes: RepertoireTreeNode[] = [{ id: 'a',parentId: null,fenBefore: START_FEN,fenAfter: e4,uci: 'e2e4',san: 'e4',playerMove: true,note: null },{ id: 'b',parentId: 'a',fenBefore: e4,fenAfter: e5,uci: 'e7e5',san: 'e5',playerMove: false,note: null }];
  s.training.repertoire.tree = async () => [...nodes]; s.training.repertoire.addMove = vi.fn(); s.training.repertoire.saveNote = vi.fn();
  const prune = vi.fn(async (): Promise<void> => { throw new Error('Could not remove the move'); }); s.training.repertoire.pruneLeaf = prune;
  useNav.setState({ params: { tab: 'arsenals' } }); const r = recorder(); renderUi(<OpeningsScreen />, { services: s,adapter: r.factory });
  fireEvent.click(await screen.findByRole('button',{ name: `Edit ${arsenal.name}` }));
  fireEvent.click(await screen.findByText('Saved branches'));
  fireEvent.click(await screen.findByRole('button',{ name: 'Open line e4 e5' }));
  fireEvent.click(screen.getByRole('button',{ name: 'Remove selected move' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button',{ name: 'Keep this move' })));
  fireEvent.click(screen.getByRole('button',{ name: 'Keep this move' })); expect(prune).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button',{ name: 'Remove selected move' })));
  fireEvent.click(screen.getByRole('button',{ name: 'Remove selected move' })); fireEvent.click(screen.getByRole('button',{ name: 'Remove this move' }));
  expect(await screen.findByText('Could not remove the move')).toBeTruthy(); expect(r.last().fen).toBe(e5);
  prune.mockImplementation(async () => { nodes.pop(); });
  fireEvent.click(screen.getByRole('button',{ name: 'Remove this move' }));
  await waitFor(() => expect(r.last().fen).toBe(e4)); expect(prune).toHaveBeenLastCalledWith(arsenal.id,'b');
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button',{ name: 'Previous position' })));
});

test('F068 trap alerts preserve saved entries and edit only player moves',async () => {
  const s = createDemoServices(), arsenal = (await s.training.repertoire.list())[0]!;
  const e4 = playUci(START_FEN,'e2e4'), e5 = playUci(e4,'e7e5');
  const nodes = [{ id:'a',parentId:null,fenBefore:START_FEN,fenAfter:e4,uci:'e2e4',san:'e4',playerMove:true,note:null,traps:['Watch the queen.','Protect e4.'] },{ id:'b',parentId:'a',fenBefore:e4,fenAfter:e5,uci:'e7e5',san:'e5',playerMove:false,note:null,traps:[] }];
  s.training.repertoire.tree = async () => [...nodes]; s.training.repertoire.addMove = vi.fn(); s.training.repertoire.saveNote = vi.fn();
  const save = vi.fn(async (_a:string,id:string,alerts:string[]) => { nodes.find(n=>n.id===id)!.traps=alerts; }); s.training.repertoire.saveTrap=save;
  useNav.setState({ params:{tab:'arsenals'} });renderUi(<OpeningsScreen />,{services:s});
  fireEvent.click(await screen.findByRole('button',{name:`Edit ${arsenal.name}`}));fireEvent.click(await screen.findByText('Saved branches'));fireEvent.click(await screen.findByRole('button',{name:'Open line e4'}));
  expect((screen.getByLabelText('Trap alerts') as HTMLTextAreaElement).value).toBe('Watch the queen.\nProtect e4.');
  fireEvent.change(screen.getByLabelText('Trap alerts'),{target:{value:' Watch the queen.\nProtect e4.\n Watch the queen.\n'}});fireEvent.click(screen.getByRole('button',{name:'Save trap alerts'}));
  await waitFor(()=>expect(save).toHaveBeenCalledWith(arsenal.id,'a',['Watch the queen.','Protect e4.']));expect(await screen.findByText('Trap alerts saved.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Open line e4 e5'}));expect(screen.queryByLabelText('Trap alerts')).toBeNull();
});
