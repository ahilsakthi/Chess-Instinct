import { createRealServices } from '../../src/integration/realServices';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { EngineBridge } from '../../src/engine/engineBridge';
import type { UciEngine } from '../../src/shared/types';
import { freshDb } from '../shared/testDb';
import { FakeTime, firstLegal, MemorySecretStore, seqIds } from '../data/helpers';
import { GoogleServer } from '../cloud/helpers';

it('wires mandatory Google accounts, all beginner modules and persisted simple settings', async () => {
  const db = await freshDb(), time = new FakeTime(), server = new GoogleServer();
  const engine: UciEngine = { impl: 'STOCKFISH_WASM', async init() {}, async setOption() {}, async newGame() {}, async stop() {}, async quit() {},
    async analyse(fen, limits) { return { fen, depth: limits.depth ?? 4, engine: 'STOCKFISH_WASM', engineVersion: 'boundary-test', lines: [{ cp: 0, mate: null, depth: limits.depth ?? 4, multipv: 1, moves: [firstLegal(fen)] }] }; } };
  const handle = await createRealServices({ db, time, ids: seqIds('wiring'), engine: new EngineBridge({ wasm: async () => engine }),
    secrets: new MemorySecretStore(), http: { async request() { throw new Error('No Lichess network in this test'); } }, connectivity: { async isOnline() { return true; } },
    openBytes: (bytes) => openSqlJsDb(bytes), createTempDb: (bytes) => openSqlJsDb(bytes), beginnerFeatures: true,
    googleAuth: { async signIn() { return { subject: 'stable-subject', name: 'Player' }; }, async restore() { return null; }, async signOut() {}, request: (req) => server.request(req) },
    analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false, seedContent: async () => undefined,
    timers: { setInterval: () => 0, clearInterval: () => undefined },
  });
  try {
    expect((await handle.services.account!.status()).player).toBeNull();
    await handle.services.account!.signIn();
    expect((await handle.services.account!.status()).player?.name).toBe('Player');
    expect((await handle.services.learning!.levels()).length).toBe(10);
    expect((await handle.services.practice!.themes()).map((t) => t.total)).toEqual([100, 100, 100, 100, 100, 100, 100]);
    // Signed-in fresh installs can calibrate before any optional puzzle pack is downloaded.
    const calibration = handle.services.training.calibration;
    const task = (await calibration.puzzleTest())[0]!;
    expect(await db.get('SELECT COUNT(*) AS count FROM puzzles')).toEqual({ count: 700 });
    const source = (await db.get<{ fen: string; moves_uci: string; setup_plies: number }>(
      'SELECT fen, moves_uci, setup_plies FROM puzzles WHERE puzzle_id = ?', [task.id],
    ))!;
    expect(source).toMatchObject({ setup_plies: 0, fen: task.fen });
    await calibration.submitPuzzleTest([{ puzzleId: task.id, uciLine: JSON.parse(source.moves_uci), timeMs: 1000 }]);
    expect(await db.get("SELECT is_correct FROM puzzle_attempts WHERE puzzle_id = ? AND mode = 'CALIBRATION'", [task.id])).toEqual({ is_correct: 1 });
    expect(handle.services.study).toBeDefined();
    const study = await handle.services.study!.createStudy({ title: 'My first analysis' });
    const tree = await handle.services.study!.tree(study.id);
    expect(tree.nodes).toHaveLength(1);
    const branch = await handle.services.study!.addMove(study.id, tree.nodes[0]!.id, 'e2e4');
    expect(branch.san).toBe('e4');
    expect(await handle.services.study!.exportFen(study.id, branch.id)).toContain('4P3');
    const live = await handle.core.games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS', playerColor: 'WHITE', timeControl: { initialSec: 300, incrementSec: 0 } });
    await expect(handle.services.gameService.getReview('unused')).rejects.toThrow(/locked while a game/);
    await expect(handle.services.coach.autopsy('unused')).rejects.toThrow(/locked while a game/);
    await handle.core.games.abortBeforeFirstMove(live.game.gameId);
    await handle.services.settings.update({ soundEnabled: false, boardTheme: 'blue', backupReminderWeekly: true });
    expect(await handle.services.settings.get()).toMatchObject({ soundEnabled: false, boardTheme: 'blue', backupReminderWeekly: true });
    await handle.services.account!.sync();
    expect(server.save()).toBeDefined();
  } finally { await handle.idle(); handle.dispose(); await db.close(); }
});
