import { freshDb } from './testDb';
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { SCHEMA_VERSION } from '../../src/data/migrate';

test('schema applies every bundled migration', async () => {
  const db = await freshDb();
  const v = await db.get<{ user_version: number }>('PRAGMA user_version');
  expect(v?.user_version).toBe(SCHEMA_VERSION);
  const t = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'");
  expect(t!.n).toBeGreaterThan(30);
});

test('node engine returns a legal best move with multipv', { timeout: 60000 }, async () => {
  const e = await createNodeEngine();
  const r = await e.analyse('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { depth: 10, multiPv: 3 });
  expect(r.lines.length).toBe(3);
  expect(r.lines[0]!.moves[0]).toMatch(/^[a-h][1-8][a-h][1-8]/);
  await e.quit();
});
