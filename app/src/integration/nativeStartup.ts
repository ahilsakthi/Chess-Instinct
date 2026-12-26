import { CapacitorSQLite, SQLiteConnection } from '@capacitor-community/sqlite';
import { openCapacitorDb } from '../data/capacitorDb';
import { migrate, SCHEMA_VERSION } from '../data/migrate';
import type { Db } from '../shared/platform';

// Keep this graph small. SQLite can start opening while the WebView evaluates
// the game services, screens and training catalogue. One connection per boot.
let database: Promise<Db> | undefined;
export function openStartupDatabase(): Promise<Db> {
  database ??= openCapacitorDb({ sqlite: new SQLiteConnection(CapacitorSQLite), database: 'grandmaster_forge' })
    .then(async db => {
      try {
        // The opening checks just read user_version before handing out the
        // connection. Re-read through migrate for any missing or stale version.
        if (db.openedVersion !== SCHEMA_VERSION) await migrate(db);
        return db;
      } catch (error) {
        await db.close();
        throw error;
      }
    }).catch((error: unknown) => {
      database = undefined;
      throw error;
    });
  return database;
}
