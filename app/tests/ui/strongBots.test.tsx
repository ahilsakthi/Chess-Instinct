import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { PlayScreen } from '../../src/screens/Play/PlayScreen';
import { WatchGame } from '../../src/screens/Play/WatchGame';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores } from '../../src/ui/stores';
import { renderUi } from './helpers';

beforeEach(() => resetUiStores());

function setup() {
  const services = createDemoServices();
  Object.assign(services, {learning:{status:async () => ({currentLevel:1})}});
  const create = vi.spyOn(services.gameService, 'createGame');
  renderUi(<PlayScreen />, { services });
  return create;
}

it.each(['elo1800','elo3190','max'])('starts %s without a beginner unlock requirement', async (id) => {
  const create = setup();
  const picker = await screen.findByRole('combobox', {name:'Stronger bots'});
  fireEvent.change(picker, { target: {value:id} });
  expect(screen.getByText(id === 'max' ? 'Max · Full strength' : 'Stockfish · about ' + id.slice(3), {selector:'p'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Play'}));
  await waitFor(() => expect(create).toHaveBeenCalled());
  const opts = create.mock.calls[0]![0];
  expect(opts.casualBotId).toBe(id);
  expect(opts.engineProfile).toBe(id === 'max' ? 'LADDER_HARD_APEX' : 'LADDER_CLUB_PLUS');
  expect(opts.engineStrengthCap).toBe(id === 'max' ? undefined : Number(id.slice(3)));
});

it.each([1320,3190])('keeps automatic available and accepts exactly %i on the manual slider', async (rating) => {
  const create = setup();
  fireEvent.click(await screen.findByText('Other computer settings'));
  expect(screen.getByRole('radio',{name:'Automatic'}).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('radio',{name:'Pick a rating'}));
  const slider = screen.getByRole('slider') as HTMLInputElement;
  expect(slider.min).toBe('1320');
  expect(slider.max).toBe('3190');
  expect(screen.getByText(/For easier games, choose Pip/)).toBeTruthy();
  expect((3190 - Number(slider.min)) % Number(slider.step)).toBe(0);
  fireEvent.change(slider, { target:{value:String(rating)} });
  await screen.findByText('Opponent strength: about ' + rating);
  fireEvent.click(screen.getByRole('button',{name:'Play'}));
  await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({mode:'SPARRING',engineStrengthCap:rating})));
});

it('offers full strength independently for either computer without giving Max a rating', () => {
  renderUi(<WatchGame watch={{} as Parameters<typeof WatchGame>[0]['watch']} onBack={() => undefined} />, {services:createDemoServices()});
  for (const color of ['White','Black']) {
    const picker = screen.getByRole('combobox',{name:color+' computer'});
    const labels = within(picker).getAllByRole('option').map(option => option.textContent);
    expect(new Set(labels).size).toBe(labels.length);
    expect(within(picker).getByRole('option',{name:'Max · Full strength'}).getAttribute('value')).toBe('max');
    expect(within(picker).getByRole('option',{name:'Stockfish · about 3190'}).getAttribute('value')).toBe('elo3190');
  }
});
