import { act,fireEvent,screen,waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { TacticsScreen } from '../../src/screens/Tactics/TacticsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores,useNav } from '../../src/ui/stores';
import { renderUi } from './helpers';
import type { OptionalPuzzlePackOffer,OptionalPuzzlePackInstallResult,OptionalPuzzlePacks } from '../../src/data/optionalPuzzlePacks';

beforeEach(()=>{resetUiStores();useNav.setState({params:{tab:'woodpecker'}});});
const offer:OptionalPuzzlePackOffer={id:'club',title:'Club tactics',rating:{min:600,max:1400},puzzles:500,bytes:2*1024*1024,installed:false,revision:'a'.repeat(64)};
test('explicit pack action shows real metadata, single install/progress and refreshed capacity/default300',async()=>{
 const s=createDemoServices();let count=180,installed=false,release!:(result:OptionalPuzzlePackInstallResult)=>void;
 s.training.woodpecker.availableCount=vi.fn(async()=>count);s.training.woodpecker.createSet=vi.fn();
 const list=vi.fn(async()=>[{...offer,installed}]);const install=vi.fn<OptionalPuzzlePacks['install']>().mockImplementation(async(_id,_rev,progress)=>{progress?.(250,500);return new Promise(resolve=>{release=resolve;});});s.training.tactics.downloadablePacks={list,install};
 renderUi(<TacticsScreen />,{services:s});expect(await screen.findByText('180 puzzles are ready for this set.')).toBeTruthy();expect(list).not.toHaveBeenCalled();expect((screen.getByRole('button',{name:'Create set'}) as HTMLButtonElement).disabled).toBe(true);
 fireEvent.click(screen.getByRole('button',{name:'Get more puzzles'}));expect(await screen.findByText('Club tactics')).toBeTruthy();expect(screen.getByText(/500 puzzles.*600.*1400.*2.0 MiB/)).toBeTruthy();
 const add=screen.getByRole('button',{name:'Add Club tactics'});fireEvent.click(add);fireEvent.click(add);expect(install).toHaveBeenCalledExactlyOnceWith('club','a'.repeat(64),expect.any(Function));expect(await screen.findByText('Preparing 250 of 500 puzzles')).toBeTruthy();expect((add as HTMLButtonElement).disabled).toBe(true);
 count=600;installed=true;await act(async()=>release({status:'IMPORTED',puzzles:500,packId:'club'}));expect(await screen.findByText('600 puzzles are ready for this set.')).toBeTruthy();await waitFor(()=>expect(list).toHaveBeenCalledTimes(2));expect((screen.getByLabelText('How many puzzles (300–800)') as HTMLInputElement).value).toBe('300');expect((screen.getByRole('button',{name:'Create set'}) as HTMLButtonElement).disabled).toBe(false);expect((screen.getByRole('button',{name:'Installed Club tactics'}) as HTMLButtonElement).disabled).toBe(true);
});
test('unpublished packs and catalog failures are honest and retryable',async()=>{
 const s=createDemoServices();s.training.woodpecker.availableCount=async()=>700;const list=vi.fn<OptionalPuzzlePacks['list']>().mockRejectedValueOnce(new Error('Catalog unavailable')).mockResolvedValueOnce([]);s.training.tactics.downloadablePacks={list,install:vi.fn()};renderUi(<TacticsScreen />,{services:s});fireEvent.click(await screen.findByRole('button',{name:'Get more puzzles'}));expect(await screen.findByText('Catalog unavailable')).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Retry puzzle list'}));expect(await screen.findByText('No optional puzzle packs are published yet.')).toBeTruthy();expect(list).toHaveBeenCalledTimes(2);
});
test('inventory failure prevents guessing; a count below300 keeps a stable valid300 draft and creation disabled',async()=>{
 const s=createDemoServices();s.training.woodpecker.availableCount=vi.fn().mockRejectedValueOnce(new Error('Inventory unavailable')).mockResolvedValueOnce(220);s.training.woodpecker.createSet=vi.fn();renderUi(<TacticsScreen />,{services:s});expect(await screen.findByText('Inventory unavailable')).toBeTruthy();expect((screen.getByRole('button',{name:'Create set'}) as HTMLButtonElement).disabled).toBe(true);fireEvent.click(screen.getByRole('button',{name:'Retry puzzle count'}));expect(await screen.findByText('220 puzzles are ready for this set.')).toBeTruthy();await act(async()=>{});expect((screen.getByLabelText('How many puzzles (300–800)') as HTMLInputElement).value).toBe('300');expect((screen.getByRole('button',{name:'Create set'}) as HTMLButtonElement).disabled).toBe(true);expect(screen.getByText(/A set needs at least 300 puzzles/)).toBeTruthy();expect(s.training.woodpecker.createSet).not.toHaveBeenCalled();
});
test('a known capacity above300 clamps an edited size before creation',async()=>{
 const s=createDemoServices();s.training.woodpecker.availableCount=async()=>500;const create=vi.spyOn(s.training.woodpecker,'createSet');renderUi(<TacticsScreen />,{services:s});await screen.findByText('500 puzzles are ready for this set.');await act(async()=>{});const input=screen.getByLabelText('How many puzzles (300–800)');fireEvent.change(input,{target:{value:'700'}});fireEvent.blur(input);expect((input as HTMLInputElement).value).toBe('500');fireEvent.click(screen.getByRole('button',{name:'Create set'}));await waitFor(()=>expect(create).toHaveBeenCalledExactlyOnceWith(500));
});
test('failed installs retain the offer and only refresh inventory after a confirmed retry succeeds',async()=>{
 const s=createDemoServices();let installed=false,attempts=0;s.training.woodpecker.availableCount=vi.fn(async()=>450);
 const install=vi.fn<OptionalPuzzlePacks['install']>().mockImplementation(async()=>{if(attempts++===0)throw new Error('Pack verification failed');installed=true;return{status:'IMPORTED',puzzles:500,packId:'club'};});
 s.training.tactics.downloadablePacks={list:async()=>[{...offer,installed}],install};renderUi(<TacticsScreen />,{services:s});await screen.findByText('450 puzzles are ready for this set.');fireEvent.click(screen.getByRole('button',{name:'Get more puzzles'}));fireEvent.click(await screen.findByRole('button',{name:'Add Club tactics'}));expect(await screen.findByText('Pack verification failed')).toBeTruthy();expect(s.training.woodpecker.availableCount).toHaveBeenCalledTimes(1);expect((screen.getByRole('button',{name:'Add Club tactics'}) as HTMLButtonElement).disabled).toBe(false);fireEvent.click(screen.getByRole('button',{name:'Add Club tactics'}));expect(await screen.findByText('Pack installed.')).toBeTruthy();await waitFor(()=>expect(s.training.woodpecker.availableCount).toHaveBeenCalledTimes(2));expect(await screen.findByRole('button',{name:'Installed Club tactics'})).toBeTruthy();
});
