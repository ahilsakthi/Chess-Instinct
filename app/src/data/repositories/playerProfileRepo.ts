import type { Db } from '../../shared/platform';
import type { DeviceBudgets } from '../../shared/types';
import { numOrNull, parseJson, strOrNull, toJson } from './json';

export interface PlayerSettings {
  touch_move_strict: boolean;
  shock_injection_rate: number;
  arsenal_weights: Record<string, number>;
  blind_submission_threshold: number;
  woodpecker_cooldown_hours: number;
  board_theme: string;
  sound_enabled: boolean;
  [k: string]: unknown;
}

export interface PlayerProfile {
  displayName: string;
  fideId: string | null;
  aicfId: string | null;
  reportedLichessRapid: number | null;
  calibratedRating: number | null;
  calibratedPuzzleRating: number | null;
  phaseRatings: Record<string, number>;
  calibrationStatus: 'PENDING' | 'IN_PROGRESS' | 'COMPLETE';
  baselineStartedAt: string | null;
  deviceBudgets: Partial<DeviceBudgets>;
  settings: PlayerSettings;
  createdAt: string;
  updatedAt: string;
}

type Row = Record<string, unknown>;

/** Single-row table (id = 1). */
export class PlayerProfileRepo {
  constructor(private readonly db: Db) {}

  async get(): Promise<PlayerProfile | null> {
    const r = await this.db.get<Row>('SELECT * FROM player_profile WHERE id = 1');
    if (!r) return null;
    return {
      displayName: String(r.display_name),
      fideId: strOrNull(r.fide_id),
      aicfId: strOrNull(r.aicf_id),
      reportedLichessRapid: numOrNull(r.reported_lichess_rapid),
      calibratedRating: numOrNull(r.calibrated_rating),
      calibratedPuzzleRating: numOrNull(r.calibrated_puzzle_rating),
      phaseRatings: parseJson(r.phase_ratings, {}),
      calibrationStatus: r.calibration_status as PlayerProfile['calibrationStatus'],
      baselineStartedAt: strOrNull(r.baseline_started_at),
      deviceBudgets: parseJson(r.device_budgets, {}),
      settings: parseJson(r.settings, {} as PlayerSettings),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  /** Creates the profile row if missing (schema defaults fill settings etc.). */
  async ensure(displayName: string, reportedLichessRapid: number | null, nowIso: string): Promise<void> {
    await this.db.run(
      'INSERT OR IGNORE INTO player_profile (id, display_name, reported_lichess_rapid, created_at, updated_at) VALUES (1, ?, ?, ?, ?)',
      [displayName, reportedLichessRapid, nowIso, nowIso]);
  }

  async updateSettings(patch: Partial<PlayerSettings>, nowIso: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const cur = await new PlayerProfileRepo(tx).get();
      if (!cur) throw new Error('player_profile row missing');
      await tx.run('UPDATE player_profile SET settings = ?, updated_at = ? WHERE id = 1', [toJson({ ...cur.settings, ...patch }), nowIso]);
    });
  }

  async updateDeviceBudgets(budgets: DeviceBudgets, nowIso: string): Promise<void> {
    await this.db.run('UPDATE player_profile SET device_budgets = ?, updated_at = ? WHERE id = 1', [toJson(budgets), nowIso]);
  }

  async updateRatings(p: { calibratedRating?: number | null; calibratedPuzzleRating?: number | null; phaseRatings?: Record<string, number> }, nowIso: string): Promise<void> {
    const cur = await this.get();
    if (!cur) throw new Error('player_profile row missing');
    await this.db.run(
      'UPDATE player_profile SET calibrated_rating = ?, calibrated_puzzle_rating = ?, phase_ratings = ?, updated_at = ? WHERE id = 1',
      [p.calibratedRating !== undefined ? p.calibratedRating : cur.calibratedRating,
        p.calibratedPuzzleRating !== undefined ? p.calibratedPuzzleRating : cur.calibratedPuzzleRating,
        toJson(p.phaseRatings ?? cur.phaseRatings), nowIso]);
  }
}
