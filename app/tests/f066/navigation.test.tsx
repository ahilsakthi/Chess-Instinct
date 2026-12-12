// @vitest-environment happy-dom
import{fireEvent,screen,waitFor}from'@testing-library/react';import{expect,it,vi}from'vitest';
import{playUci}from'../../src/domain/drawRules';
import{OpeningDemonstration}from'../../src/screens/Openings/OpeningDemonstration';import{recorder,renderUi}from'../ui/helpers';import{START_FEN}from'../../src/ui/chess';
const line={id:'line',name:'Centre pawns',fen:START_FEN,playerColor:'WHITE' as const};
const data={lineId:line.id,fen:START_FEN,playerColor:'WHITE' as const,plies:[{uci:'e2e4',san:'e4',reason:'White takes space.',playerColor:'WHITE' as const},{uci:'e7e5',san:'e5',reason:'Black takes space.',playerColor:'BLACK' as const}]};
it.each(['Show next move','Previous move','Replay demonstration'])('guards %s after a game begins, with no newly exposed move or idea',async action=>{
 const r=recorder();let blocked=false;const load=vi.fn(async()=>{if(blocked)throw new Error('Finish the live game first.');return structuredClone(data);});
 renderUi(<OpeningDemonstration line={line} load={load} onRecall={()=>undefined}/>,{adapter:r.factory});
 fireEvent.click(await screen.findByRole('button',{name:'Show next move'}));await screen.findByText('White takes space.');
 await waitFor(()=>expect(r.last().fen).toBe(playUci(START_FEN,'e2e4')));
 const before=r.last().fen;blocked=true;fireEvent.click(screen.getByRole('button',{name:action}));
 expect(await screen.findByText('Finish the live game first.')).toBeTruthy();expect(r.last().fen).toBe(before);expect(screen.queryByText('Black takes space.')).toBeNull();
});
it('announces the current SAN and purpose after keyboard navigation',async()=>{
 const r=recorder();renderUi(<OpeningDemonstration line={line} load={async()=>data} onRecall={()=>undefined}/>,{adapter:r.factory});
 fireEvent.click(await screen.findByRole('button',{name:'Show next move'}));await screen.findByText('White takes space.');
 const explanation=screen.getByRole('status',{name:'Current opening move'});expect(explanation.getAttribute('aria-live')).toBe('polite');expect(explanation.getAttribute('aria-atomic')).toBe('true');expect(explanation.textContent).toContain('e4');expect(explanation.textContent).toContain('White takes space.');
});
