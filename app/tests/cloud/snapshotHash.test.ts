import { expect,it } from 'vitest';
import { snapshotHash,canonicalJson } from '../../src/services/accountService';
import { sha256Hex } from '../../src/services/backup';
import { cloudFixture } from './helpers';
import { seedCompactPuzzleBank } from '../../src/data/compactPuzzleBank';
import { insertPuzzle } from '../training/helpers';

it('preserves the exact existing canonical digest while encoding each row once',async () => {
  const f=await cloudFixture();
  try {
    const snapshot=await f.accounts.capture();
    snapshot.tables.puzzles=Array.from({ length:777 },(_,i) => ({ puzzle_id:`p-${(i*17)%777}`,fen:i%2 ? 'é':'漢',nullable:null }));
    const expectedTables=Object.fromEntries(Object.entries(snapshot.tables).filter(([name]) => !['fen_eval_cache','explorer_cache'].includes(name)).map(([name,rows]) => [name,rows.map((row) => {
      if(name!=='player_profile') return row;
      const { device_budgets:_device,updated_at:_updated,...rest }=row;return rest;
    }).sort((a,b) => canonicalJson(a).localeCompare(canonicalJson(b)))]));
    expect(await snapshotHash(snapshot)).toBe(await sha256Hex(new TextEncoder().encode(canonicalJson({ playerId:snapshot.playerId,tables:expectedTables }))));
  } finally { await f.db.close(); }
});

it('yields to the event loop before processing all rows of a large snapshot',async () => {
  const f=await cloudFixture();
  try {
    const snapshot=await f.accounts.capture();let visits=0,atYield=Infinity;
    snapshot.tables.puzzles=Array.from({ length:10000 },(_,i) => new Proxy({ puzzle_id:`p-${i}`,fen:'f' },{ ownKeys(target) { visits++;return Reflect.ownKeys(target); } }));
    const channel=new MessageChannel();channel.port1.onmessage=() => { atYield=visits; };channel.port2.postMessage(null);
    await snapshotHash(snapshot);channel.port1.close();channel.port2.close();
    expect(atYield).toBeLessThan(10000);
    expect(visits).toBe(10000);
  } finally { await f.db.close(); }
});

it('preserves the legacy progress hash across the setup encoding and the deterministic compact seed', async () => {
  const { accounts, db } = await cloudFixture();
  try {
    await insertPuzzle(db, { id: 'legacy', rating: 1600 });
    const legacy = await accounts.capture();
    delete legacy.tables.puzzles![0]!.setup_plies;
    const before = await snapshotHash(legacy);
    await seedCompactPuzzleBank(db);
    const seeded = await accounts.capture();
    expect(seeded.tables.puzzles).toHaveLength(701);
    expect(await snapshotHash(seeded)).toBe(before);
    const compact = seeded.tables.puzzles!.find((puzzle) => puzzle.setup_plies === 0)!;
    compact.rating = Number(compact.rating) + 1;
    expect(await snapshotHash(seeded)).not.toBe(before);
  } finally { await db.close(); }
});
