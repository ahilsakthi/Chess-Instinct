// @vitest-environment happy-dom
import{act,fireEvent,screen,waitFor}from'@testing-library/react';import{expect,it}from'vitest';import{makeUci}from'chessops/util';
import{BeginnerOpenings}from'../../src/screens/Openings/BeginnerOpenings';import{PracticeService}from'../../src/domain/practice';import{openSqlJsDb}from'../../src/data/sqljsDb';import{migrate}from'../../src/data/migrate';import{FakeTime,seqIds}from'../training/helpers';import{createDemoServices}from'../../src/ui/demoServices';import{recorder,renderUi}from'../ui/helpers';import{playUci}from'../../src/domain/drawRules';import{positionFromFen,uciToMove}from'../../src/domain/featureExtractor';

it.each(['WHITE','BLACK']as const)('lets a %s-course line be practised from the opposite side with a real opponent lead',async originalSide=>{
 const db=await openSqlJsDb();await migrate(db);try{
  const practice=new PracticeService({db,time:new FakeTime(),ids:seqIds('side-ui'),assertAnalysisAllowed:async()=>undefined}),s=createDemoServices(),r=recorder();
  s.practice=new Proxy(practice,{get(target,key){const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});
  const course=practice.openings().find(item=>item.playerColor===originalSide)!,line=course.lines[0]!,demo=await practice.openingDemo(line.id),side=originalSide==='WHITE'?'BLACK':'WHITE',frames=[demo.fen];
  for(const ply of demo.plies)frames.push(playUci(frames.at(-1)!,ply.uci));const before=await db.exportBytes();
  renderUi(<BeginnerOpenings onMore={()=>undefined}/>,{services:s,adapter:r.factory});fireEvent.click(await screen.findByRole('button',{name:line.name}));await screen.findByRole('button',{name:'Show next move'});
  fireEvent.change(screen.getByLabelText('Practise as'),{target:{value:side}});await screen.findByRole('button',{name:'Show next move'});
  await waitFor(()=>expect(r.last().orientation).toBe(side.toLowerCase()),{timeout:5000});
  for(let i=1;i<=demo.plies.length;i++){fireEvent.click(await screen.findByRole('button',{name:'Show next move'}));await screen.findByText(new RegExp(`Move ${i} of ${demo.plies.length}`));}
  fireEvent.click(screen.getByRole('button',{name:'Try from memory'}));await waitFor(()=>expect(r.last().movable?.color).toBe(side.toLowerCase()));
  expect(r.last().fen).toBe(frames[1]);expect(screen.getByText(demo.plies[0]!.reason)).toBeTruthy();
  for(let i=1;i<demo.plies.length;i+=2){const uci=makeUci(uciToMove(positionFromFen(r.last().fen!),demo.plies[i]!.uci)!);await act(async()=>r.last().movable!.events!.after!(uci.slice(0,2) as never,uci.slice(2,4) as never,{} as never));
   await waitFor(()=>expect(r.last().fen).toBe(frames[Math.min(i+2,demo.plies.length)]));}
  expect(await screen.findByText('You remembered the line.')).toBeTruthy();expect(screen.getByText(demo.plies.at(-1)!.reason)).toBeTruthy();expect(await db.exportBytes()).toEqual(before);
 }finally{await db.close();}
});
