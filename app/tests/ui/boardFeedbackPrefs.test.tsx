import { fireEvent,screen,waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { SettingsScreen } from '../../src/screens/Settings/SettingsScreen';
import { createDemoServices } from '../../src/ui/demoServices';
import { renderUi } from './helpers';

test('sound and vibration switches save independently and reflect persisted choices on reopen',async()=>{
 const s=createDemoServices(),update=vi.spyOn(s.settings,'update'),r=renderUi(<SettingsScreen />,{services:s});
 const vibration=await screen.findByRole('checkbox',{name:'Vibration'});expect((vibration as HTMLInputElement).checked).toBe(true);
 fireEvent.click(vibration);await waitFor(()=>expect(update).toHaveBeenCalledWith({hapticsEnabled:false}));
 expect((screen.getByRole('checkbox',{name:'Move sounds'}) as HTMLInputElement).checked).toBe(true);
 fireEvent.click(screen.getByRole('checkbox',{name:'Move sounds'}));await waitFor(()=>expect(update).toHaveBeenCalledWith({soundEnabled:false}));
 r.unmount();renderUi(<SettingsScreen />,{services:s});
 expect((await screen.findByRole('checkbox',{name:'Vibration'}) as HTMLInputElement).checked).toBe(false);
 expect((screen.getByRole('checkbox',{name:'Move sounds'}) as HTMLInputElement).checked).toBe(false);
 expect(document.documentElement.dataset.haptics).toBe('off');expect(document.documentElement.dataset.sound).toBe('off');
});
