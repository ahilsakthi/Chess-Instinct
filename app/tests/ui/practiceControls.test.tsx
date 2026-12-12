import { fireEvent,screen,waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { PracticeScreen } from '../../src/screens/Tactics/PracticeScreen';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { renderUi } from './helpers';
import { resetUiStores } from '../../src/ui/stores';

beforeEach(() => resetUiStores());
function practiceFixture() {
  const s = createDemoServices(), next = vi.fn(async () => null);
  s.practice = { themes: async () => [{ theme: 'fork',name: 'Forks',total: 100,done: 0 }],due: async () => [],mistakes: async () => [],customs: async () => [],checkmates: async () => [],next } as unknown as NonNullable<typeof s.practice>;
  return { s,next };
}
test('F040 filters pass inclusive rating and player-move bounds to actual selection',async () => {
  const { s,next } = practiceFixture(); renderUi(<PracticeScreen />, { services: s });
  fireEvent.click(await screen.findByText('Choose puzzle filters'));
  fireEvent.change(screen.getByLabelText('Puzzle theme'),{ target: { value: 'fork' } });
  for (const [label,value] of [['Rating from','800'],['Rating to','1400'],['Your moves from','1'],['Your moves to','3']]) fireEvent.change(screen.getByLabelText(label!),{ target: { value } });
  fireEvent.click(screen.getByRole('button',{ name: 'Practise with these filters' }));
  await waitFor(() => expect(next).toHaveBeenCalledWith({ theme: 'fork',minRating: 800,maxRating: 1400,minMoves: 1,maxMoves: 3 }));
  expect(await screen.findByText('Nothing matches these filters')).toBeTruthy();
  expect(screen.getByRole('button',{ name: 'Change filters' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{ name: 'Change filters' }));
  fireEvent.click(screen.getByText('Choose puzzle filters'));
  expect((screen.getByLabelText('Rating from') as HTMLInputElement).value).toBe('800');
});
test('F040 reversed bounds do not serve or score a puzzle',async () => {
  const { s,next } = practiceFixture(); renderUi(<PracticeScreen />, { services: s });
  fireEvent.click(await screen.findByText('Choose puzzle filters'));
  fireEvent.change(screen.getByLabelText('Rating from'),{ target: { value: '1400' } });
  fireEvent.change(screen.getByLabelText('Rating to'),{ target: { value: '800' } });
  fireEvent.click(screen.getByRole('button',{ name: 'Practise with these filters' }));
  expect(await screen.findByText('The rating from must be no higher than the rating to.')).toBeTruthy();
  expect(next).not.toHaveBeenCalled();
});
test('F052 daily minutes save through Settings and reject an invalid budget',async () => {
  const s = createDemoServices(), prefs = await s.settings.get();
  s.settings.update = vi.fn(async (patch) => ({ ...prefs,...patch }));
  renderUi(<SettingsScreen />, { services: s });
  const input = await screen.findByLabelText('Daily plan minutes');
  fireEvent.change(input,{ target: { value: '14' } }); fireEvent.click(screen.getByRole('button',{ name: 'Save plan time' }));
  expect(await screen.findByText('Choose a whole number from 15 to 120 minutes.')).toBeTruthy();
  expect(s.settings.update).not.toHaveBeenCalled();
  fireEvent.change(input,{ target: { value: '30' } }); fireEvent.click(screen.getByRole('button',{ name: 'Save plan time' }));
  await waitFor(() => expect(s.settings.update).toHaveBeenCalledWith({ dailyMinutes: 30 }));
  expect(await screen.findByText('Plan time saved.')).toBeTruthy();
});
