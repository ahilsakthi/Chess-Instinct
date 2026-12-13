import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { splitSqlStatements } from '../../src/data/sqlSplit';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { migrate } from '../../src/data/migrate';
import { BOT_PRESETS } from '../../src/engine/beginnerOpponent';
import { GameService } from '../../src/services/gameService';
import { CasualPlay } from '../../src/services/casualPlay';
import { STANDARD_START_FEN as start } from '../../src/domain/startPosition';
import { FakeEngine, FakeTime, fakeDrawRules, seqIds } from './helpers';

const folder = new URL('../../src/data/migrations/', import.meta.url);
async function previousSchema() {
  const db = await openSqlJsDb();
  const files = readdirSync(folder).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0, 3)) <= 16).sort();
  expect(files).toHaveLength(16);
  for (const file of files) {
    for (const sql of splitSqlStatements(readFileSync(new URL(file, folder), 'utf8'))) await db.exec(sql);
  }
  await db.exec('PRAGMA user_version = 16');
  return db;
}

it('widens both bot checks with the Android statement splitter and preserves active play, branches, watch sessions and triggers', async () => {
  const db = await previousSchema();
  try {
    const time = new FakeTime(), engine = new FakeEngine(time), ids = seqIds('saved');
    const core = new GameService({ db, time, engine, ids, drawRules: fakeDrawRules() });
    const newGame = () => core.createGame({ mode:'COACHING', engineProfile:'LADDER_SPARRING_HUMANLIKE', playerColor:'WHITE',
      engineStrengthCap:400, opponentName:'Pip', timeControl:{ initialSec:60, incrementSec:2 } });
    const service = new CasualPlay({ db, time, ids, gameCore:core, assertFairPlay:async () => undefined,
      engine:{ analyse:async () => { throw new Error('No analysis during migration'); } } });
    const prior = await newGame();
    await service.setup(prior.game.gameId, 'sage');
    await core.resign(prior.game.gameId);
    const { game } = await newGame();
    await service.setup(game.gameId, 'pip');
    engine.script = ['e7e5'];
    await core.commitMove({ gameId:game.gameId, uci:'e2e4', clientMoveId:'first' });
    await service.takeBack(game.gameId);
    await db.run('UPDATE casual_play SET free_hint_used=1, hint_uses=3');
    await db.run("INSERT INTO analysis_studies(id,title,root_fen,created_at,updated_at) VALUES('s','Watch',?,?,?)",[start,time.nowIso(),time.nowIso()]);
    await db.run("INSERT INTO analysis_nodes(id,study_id,fen,created_at) VALUES('n','s',?,?)",[start,time.nowIso()]);
    await db.run("INSERT INTO watch_sessions(id,study_id,node_id,white_bot_id,black_bot_id,status,created_at,updated_at) VALUES('w','s','n','pip','sage','PAUSED',?,?)",[time.nowIso(),time.nowIso()]);
    await expect(db.run("UPDATE watch_sessions SET black_bot_id='max'")).rejects.toThrow(/CHECK/);
    const snapshot = () => Promise.all(['games','casual_play','casual_branches','watch_sessions'].map((t) => db.all('SELECT * FROM ' + t)));
    const before = await snapshot();
    const guards = () => db.all("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name");
    const original = await guards();
    const migration = readFileSync(new URL('017_bot_strength.sql', folder), 'utf8');
    await expect(migrate(db, {17:migration + '\nSELECT * FROM missing_upgrade_table;'})).rejects.toThrow(/missing_upgrade_table/);
    expect(await db.get('PRAGMA user_version')).toEqual({user_version:16});
    expect(await snapshot()).toEqual(before);
    expect(await guards()).toEqual(original);
    const version = await migrate({ ...db, transaction: (work) => db.transaction((tx) => work({
      ...tx, exec: async (sql) => { for (const stmt of splitSqlStatements(sql)) await tx.exec(stmt); },
    })) });
    expect(version).toBe(17);
    expect(await snapshot()).toEqual(before);
    expect(await guards()).toEqual(original);
    expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
    await expect(db.run('DELETE FROM casual_branches')).rejects.toThrow(/history/);
    await expect(db.run('UPDATE casual_play SET hint_uses=0')).rejects.toThrow(/reset/);
    await expect(db.run('DELETE FROM casual_play')).rejects.toThrow(/allowances/);
    for (const bot of BOT_PRESETS) await db.run('UPDATE watch_sessions SET black_bot_id=?,white_bot_id=?',[bot.id,bot.id]);
    await expect(db.run("UPDATE watch_sessions SET white_bot_id='unknown'")).rejects.toThrow(/CHECK/);
    await core.resign(game.gameId);
    for (const bot of BOT_PRESETS.filter((preset) => preset.rating >= 1800)) {
      const next = await newGame();
      await expect(db.run("INSERT INTO casual_play(game_id,bot_id) VALUES(?,'unknown')",[next.game.gameId])).rejects.toThrow(/CHECK/);
      await service.setup(next.game.gameId, bot.id);
      await core.resign(next.game.gameId);
    }
  } finally { await db.close(); }
});
