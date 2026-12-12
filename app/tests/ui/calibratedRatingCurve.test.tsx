import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { WarRoomScreen } from '../../src/screens/WarRoom/WarRoomScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { renderUi } from './helpers';

it('plots calibrated history separately and refreshes the curve for the chosen time range', async () => {
  const services = createDemoServices(), base = await services.analytics.warRoom(90);
  services.analytics.warRoom = vi.fn(async days => ({...base,days,trends:{...base.trends,
    calibratedRating:days===90?[{date:'2026-11-20',value:1580},{date:'2026-12-12',value:1640}]:[],
  }}));
  renderUi(<WarRoomScreen/>,{services});
  const curve = await screen.findByRole('img',{name:'Calibrated rating: from 1580 to 1640'});
  expect(within(curve).getByText('20 Nov: 1580')).toBeTruthy();
  expect(within(curve).getByText('12 Dec: 1640')).toBeTruthy();
  expect(screen.getByRole('img',{name:/^Puzzle rating:/})).toBeTruthy();
  expect(screen.getByRole('img',{name:/^Lichess rating/})).toBeTruthy();
  expect(screen.getByRole('img',{name:/^Practice game accuracy:/})).toBeTruthy();
  fireEvent.click(screen.getByRole('tab',{name:'30 days'}));
  const empty = await screen.findByRole('img',{name:'Calibrated rating'});
  expect(within(empty).getByText('No data yet')).toBeTruthy();
  await waitFor(()=>expect(services.analytics.warRoom).toHaveBeenLastCalledWith(30));
});

it('keeps targets compact and compares unrounded values', async () => {
  const services = createDemoServices(), base = await services.analytics.warRoom(90);
  services.analytics.warRoom = async () => ({...base, kpis: [
    {id:'BO-03', label:'Middlegame blunders per game', current:1/3, target:0.33, unit:'per game', better:'LOWER'},
    {id:'BO-01', label:'Recall', current:200/3, target:null, unit:'%', better:'HIGHER'},
  ]});
  renderUi(<WarRoomScreen/>,{services});
  const row = (await screen.findByText('Middlegame blunders per game')).closest('tr')!;
  expect(Array.from(row.cells, c => c.textContent)).toEqual(['Middlegame blunders per game','Above 0.33','0.33']);
  expect(row.classList.contains('kpi-miss')).toBe(true);
  expect(screen.getByText('66.67%')).toBeTruthy();
});
