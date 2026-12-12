import { expect,it } from 'vitest';
import { AccountService } from '../../src/services/accountService';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { cloudFixture } from './helpers';
import { MemorySecretStore } from '../data/helpers';
import type { Db } from '../../src/shared/platform';

it('reads complete cloud data in bounded isolated pages after releasing the live DB lease',async () => {
  const f=await cloudFixture();let closed=false,liveReads=0,tempReads=0;
  try {
    await f.db.run("INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes) VALUES('fixture','f','[]',1200,80,50,1,'[]')");
    const guarded:Db={ ...f.db,transaction:(fn) => f.db.transaction((tx) => fn({ ...tx,all:async <T,>(sql:string,params?:unknown[]) => {
      if(/SELECT \* FROM "puzzles"/.test(sql)) { liveReads++;throw new Error('Large live-connection read'); }return tx.all<T>(sql,params);
    } })) };
    const accounts=new AccountService({ db:guarded,auth:f.auth,secrets:new MemorySecretStore(),time:f.time,createTempDb:async (bytes) => {
      const db=await openSqlJsDb(bytes);
      return { ...db,all:async <T,>(sql:string,params?:unknown[]) => { if(/FROM "puzzles"/.test(sql)) { tempReads++;if(!/LIMIT/.test(sql)) throw new Error('Unbounded isolated read'); }return db.all<T>(sql,params); },close:async () => { closed=true;await db.close(); } };
    } });
    const snapshot=await accounts.capture();
    expect(snapshot.tables.puzzles).toHaveLength(1);expect(liveReads).toBe(0);expect(tempReads).toBeGreaterThan(0);expect(closed).toBe(true);
    expect(snapshot.tables.puzzles![0]).not.toHaveProperty('__snapshot_rowid');
  } finally { await f.db.close(); }
});
