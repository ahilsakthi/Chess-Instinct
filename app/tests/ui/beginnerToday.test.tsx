import { fireEvent, screen } from '@testing-library/react';
import { expect, it, beforeEach } from 'vitest';
import { TodayScreen } from '../../src/screens/Today/TodayScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { resetUiStores, useNav } from '../../src/ui/stores';
import { renderUi } from './helpers';

beforeEach(() => resetUiStores());
function today(due: number, count: number, lesson = true) {
  const services = createDemoServices();
  Object.assign(services, {
    learning: {next:async () => lesson ? {kind:'LESSON', lessonId:'pawn', title:'Pawn steps'} : {kind:'DAILY',title:'Daily puzzle'}},
    practice: {streak:async () => ({count, missed:false}), due:async () => Array.from({length:due})},
  });
  return renderUi(<TodayScreen />, {services});
}
it('opens the actual review queue and shows the streak once', async () => {
  today(1,3);
  fireEvent.click(await screen.findByRole('button',{name:'Review 1 puzzle'}));
  expect(useNav.getState()).toMatchObject({route:'tactics',params:{tab:'review'}});
  expect(screen.getByText('3 days in a row')).toBeTruthy();
});
it('offers a first puzzle without displaying a zero streak', async () => {
  today(0,0);
  await screen.findByText('Play a puzzle to start your streak.');
  fireEvent.click(await screen.findByRole('button',{name:'Daily puzzle'}));
  expect(useNav.getState()).toMatchObject({route:'tactics',params:{tab:'daily'}});
  expect(screen.queryByText(/0 days/)).toBeNull();
  expect(screen.queryByRole('button',{name:/Review/})).toBeNull();
});
it('opens the exact next lesson', async () => {
  today(2,1);
  fireEvent.click(await screen.findByRole('button',{name:'Continue'}));
  expect(useNav.getState()).toMatchObject({route:'learn',params:{lessonId:'pawn'}});
  expect(await screen.findByText('1 day in a row')).toBeTruthy();
});
it('offers only one daily action when lessons are complete', async () => {
  today(0,2,false);
  await screen.findByText('2 days in a row');
  fireEvent.click(await screen.findByRole('button',{name:'Play daily puzzle'}));
  expect(useNav.getState()).toMatchObject({route:'tactics',params:{tab:'daily'}});
  expect(screen.queryByRole('button',{name:'Daily puzzle'})).toBeNull();
});
