import { openSqlJsDb } from '../../src/data/sqljsDb';
import { EngineBridge } from '../../src/engine/engineBridge';
import { createRealServices, type RealServicesHandle } from '../../src/integration/realServices';
import { importPgn } from '../../src/lichess/gamesSync';
import { BackupService } from '../../src/services/backup';
import type { Db } from '../../src/shared/platform';
import type { UciEngine } from '../../src/shared/types';
import { FakeTime, MemorySecretStore, seqIds } from '../data/helpers';
import { freshDb } from '../shared/testDb';

it('reports success for a committed manual backup when the runtime profile refresh fails', async () => {
  const source = await freshDb();
  const target = await freshDb();
  let handle: RealServicesHandle | undefined;
  try {
    const time = new FakeTime();
    const secrets = new MemorySecretStore();
    const openBytes = (bytes: Uint8Array) => openSqlJsDb(bytes);
    const ids = seqIds('source');
    const imported = await importPgn(source, '[Result "1-0"]\n\n1. e4 e5 1-0', { playerColor: 'WHITE' }, { ids, time });
    expect(imported).toMatchObject({ gameIds: [expect.any(String)], errors: [] });
    await source.run("INSERT INTO player_profile (id, display_name) VALUES (1, 'Restored Player')");
    const file = await new BackupService({ db: source, time, secretStore: secrets, ids, openBytes }).exportBackup();
    let profileFailed = false;
    const db: Db = {
      ...target,
      async get<T>(sql: string, params?: unknown[]) {
        if (!profileFailed && sql === 'SELECT * FROM player_profile WHERE id = 1'
          && await target.get("SELECT id FROM audit_log WHERE event='BACKUP_RESTORED'")) {
          profileFailed = true;
          throw new Error('Runtime player profile could not refresh');
        }
        return target.get<T>(sql, params);
      },
    };
    const engine: UciEngine = {
      impl: 'STOCKFISH_WASM', async init() {}, async setOption() {}, async newGame() {}, async stop() {}, async quit() {},
      async analyse() { throw new Error('Backup restoration must not start an engine analysis'); },
    };
    handle = await createRealServices({ db, time, secrets, ids: seqIds('target'), openBytes,
      engine: new EngineBridge({ wasm: async () => engine }),
      http: { async request() { throw new Error('Backup restoration must not use the network'); } },
      connectivity: { async isOnline() { return false; } },
      analyseOnStart: false, maintenanceOnStart: false, seedDefaultSets: false, seedContent: async () => undefined,
      timers: { setInterval: () => 0, clearInterval: () => undefined },
    });
    const damaged = file.bytes.slice();
    damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
    expect(await handle.services.backup.restore(damaged)).toMatchObject({ ok: false, message: expect.stringMatching(/checksum/i) });
    expect(await target.get('SELECT COUNT(*) c FROM games')).toEqual({ c: 0 });

    const response = await handle.services.backup.restore(file.bytes);
    expect(profileFailed).toBe(true);
    expect(await target.get('SELECT display_name FROM player_profile')).toEqual({ display_name: 'Restored Player' });
    expect(await target.get('SELECT COUNT(*) c FROM games')).toEqual({ c: 1 });
    expect(response).toMatchObject({ ok: true, message: expect.stringMatching(/^Backup restored/) });
  } finally { await handle?.idle(); handle?.dispose(); await source.close(); await target.close(); }
});
