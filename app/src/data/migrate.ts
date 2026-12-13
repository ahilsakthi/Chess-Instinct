import type { Db } from '../shared/platform';
import schemaV1 from './migrations/001_initial.sql?raw';
import schemaV2 from './migrations/002_zero_takeback_guards.sql?raw';
import schemaV3 from './migrations/003_bridge_cap_end.sql?raw';
import schemaV4 from './migrations/004_replace_guards.sql?raw';
import schemaV5 from './migrations/005_woodpecker_set_delete_guard.sql?raw';
import schemaV6 from './migrations/006_insert_guards_no_pragma.sql?raw';
import schemaV7 from './migrations/007_cloud_accounts.sql?raw';
import schemaV8 from './migrations/008_casual_play.sql?raw';
import schemaV9 from './migrations/009_analysis_research.sql?raw';
import schemaV10 from './migrations/010_local_game_integrity.sql?raw';
import schemaV11 from './migrations/011_local_play.sql?raw';
import schemaV12 from './migrations/012_cloud_retry.sql?raw';
import schemaV13 from './migrations/013_review_reflection.sql?raw';
import schemaV14 from './migrations/014_compact_puzzle_start.sql?raw';
import schemaV15 from './migrations/015_analysis_lab.sql?raw';
import schemaV16 from './migrations/016_study_marks.sql?raw';
import schemaV17 from './migrations/017_bot_strength.sql?raw';

export const SCHEMA_VERSION = 17;
const MIGRATIONS: Record<number, string> = { 1: schemaV1, 2: schemaV2, 3: schemaV3, 4: schemaV4, 5: schemaV5, 6: schemaV6, 7: schemaV7, 8: schemaV8, 9: schemaV9, 10: schemaV10, 11: schemaV11, 12: schemaV12, 13: schemaV13, 14: schemaV14, 15: schemaV15, 16: schemaV16, 17: schemaV17 };

/**
 * Applies pending migrations using PRAGMA user_version. `overrides` replace bundled migration texts by number
 * (the bundled ones are used for any number not overridden), so a test can pass only what it needs.
 */
export async function migrate(db: Db, overrides: Record<number, string> = {}): Promise<number> {
  const sources = { ...MIGRATIONS, ...overrides };
  const row = await db.get<{ user_version: number }>('PRAGMA user_version');
  let v = row?.user_version ?? 0;
  while (v < SCHEMA_VERSION) {
    const next = v + 1;
    const sql = sources[next];
    if (!sql) throw new Error(`Missing migration ${next}`);
    // One transaction per step: a crash mid-migration leaves user_version (and the schema) untouched.
    await db.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.exec(`PRAGMA user_version = ${next}`);
    });
    v = next;
  }
  return v;
}
