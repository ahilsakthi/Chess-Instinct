// Local visual fixture only. No pack bytes, network, database or production download handler.
import {createRoot} from 'react-dom/client';
import {App} from '../../src/App';
import {createDemoServices} from '../../src/ui/demoServices';
import {resetUiStores,useNav} from '../../src/ui/stores';
import '../../src/styles.css';
import '../../src/styles/v15.css';

async function start():Promise<void>{
  resetUiStores();const s=createDemoServices();let installed=false,count=180;
  s.puzzlePack.progress=()=>({status:'IMPORTED',imported:180,total:180});s.training.woodpecker.availableCount=async()=>count;
  s.training.tactics.downloadablePacks={list:async()=>[{id:'club',title:'Club tactics',rating:{min:600,max:1400},puzzles:500,bytes:2*1024*1024,installed,revision:'a'.repeat(64)}],
    async install(id,revision,progress){if(id!=='club'||revision!=='a'.repeat(64))throw new Error('Choose the current pack.');progress?.(250,500);await new Promise(resolve=>setTimeout(resolve,1500));installed=true;count=680;progress?.(500,500);return{status:'IMPORTED',puzzles:500,packId:id};}};
  await s.settings.update({theme:new URLSearchParams(location.search).get('theme')==='dark'?'dark':'light'});useNav.setState({route:'tactics',params:{tab:'woodpecker'}});
  createRoot(document.getElementById('root')!).render(<><p role="note">Local pack UI fixture — no download occurs.</p><App services={s} /></>);
}
void start();
