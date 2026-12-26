import { SCHEMA_VERSION } from '../data/migrate';
import type { CloudSnapshot } from '../shared/types';
import { canonicalJson, snapshotHash } from './accountService';
import { splitSnapshot } from './essentialSnapshot';

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export async function encodeLight(snapshot: CloudSnapshot, checksum: string, acceptedHash?: string): Promise<string | undefined> {
  if (!digest(checksum) || snapshot.schemaVersion !== SCHEMA_VERSION) return undefined;
  const { essential, catalogue } = splitSnapshot(snapshot);
  if (!catalogue.puzzles.length) return undefined;
  return JSON.stringify({ snapshot: essential, checksum, baseHash: acceptedHash ?? await snapshotHash(snapshot) });
}

/** The caller must verify the companion bytes against the complete head's metadata first.
 * The sync baseline describes the full snapshot, including the deferred catalogue. */
export function decodeLight(body: string, playerId: string, checksum: string): { snapshot: CloudSnapshot; baseHash: string } {
  const data = JSON.parse(body) as { snapshot?: CloudSnapshot; baseHash?: string; checksum?: string } | null;
  const s = data?.snapshot;
  if (!s || !playerId || s.playerId !== playerId || s.format !== 'chess-instinct-state/1' ||
      s.schemaVersion !== SCHEMA_VERSION || !digest(checksum) || data?.checksum !== checksum || !digest(data.baseHash) ||
      typeof s.savedAt !== 'string' || !Number.isFinite(Date.parse(s.savedAt)) ||
      !(s.rating === null || Number.isFinite(s.rating)) || !Array.isArray(s.games) ||
      !s.tables || typeof s.tables !== 'object' || Array.isArray(s.tables) ||
      !Object.values(s.tables).every(rows => Array.isArray(rows) && rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) ||
      !Array.isArray(s.tables.puzzles) || !Array.isArray(s.tables.games) || canonicalJson(s.games) !== canonicalJson(s.tables.games)) {
    throw new Error('The quick restore does not match this account and backup.');
  }
  return { snapshot: s, baseHash: data.baseHash };
}
