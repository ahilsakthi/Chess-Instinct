import type { Db } from '../shared/platform';
import { legalMove, positionFromFen } from '../domain/drawRules';
import { IMPORT_AUDIT_EVENT, importPuzzlePack, iteratePackPuzzles, sha256Hex, validateManifest, type PuzzlePackManifest } from './puzzlePack';

export const OPTIONAL_PACK_CATALOG_SCHEMA = 'chess-boy-puzzle-pack-catalog/1';
export const OPTIONAL_PACK_RELEASE_BASE = 'https://github.com/ahilsakthi/Chess-Instinct/releases/download/puzzle-packs/';
export const OPTIONAL_PACK_CATALOG_ASSET = 'puzzle-packs.catalog.json';
export const OPTIONAL_PACK_CATALOG_MAX_BYTES = 128 * 1024;
export const OPTIONAL_PACK_MANIFEST_MAX_BYTES = 16 * 1024;
export const OPTIONAL_PACK_SHARD_MAX_BYTES = 2 * 1024 * 1024;
export const OPTIONAL_PACK_SHARD_MAX_PUZZLES = 10_000;
export const OPTIONAL_PACK_MAX_SHARDS = 64;
const MAX_CATALOG_PACKS = 24;
const RELEASE_CDN_HOSTS = new Set(['objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const PACK_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** The transport must enforce maxBytes before buffering and allowlist every redirect before opening it. Null means 404. */
export interface OptionalPuzzlePackReader {
  readAsset(url: string, maxBytes: number): Promise<{ bytes: Uint8Array; finalUrl: string } | null>;
}

interface RatingRange { min: number; max: number }
interface Shard {
  manifestBytes: number;
  manifestSha256: string;
  bytes: number;
  sha256: string;
  puzzles: number;
}
interface CatalogPack { id: string; title: string; rating: RatingRange; shards: Shard[] }
export interface OptionalPuzzlePackOffer {
  id: string;
  title: string;
  rating: RatingRange;
  /** Number of records in the pack. Previously installed IDs may overlap. */
  puzzles: number;
  /** Compressed payload bytes, excluding small catalog and manifest files. */
  bytes: number;
  installed: boolean;
  revision: string;
}
export interface OptionalPuzzlePackInstallResult { status: 'IMPORTED' | 'ALREADY_IMPORTED'; puzzles: number; packId: string }
export interface OptionalPuzzlePacks {
  list(): Promise<OptionalPuzzlePackOffer[]>;
  install(packId: string, revision: string, onProgress?: (processed: number, total: number) => void): Promise<OptionalPuzzlePackInstallResult>;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isBoundedInteger = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const isHash = (value: unknown): value is string => typeof value === 'string' && SHA256.test(value);

function ratingRange(value: unknown): RatingRange | null {
  if (!isObject(value) || !isBoundedInteger(value.min, 0, 10_000) || !isBoundedInteger(value.max, value.min, 10_000)) return null;
  return { min: value.min, max: value.max };
}

function catalogShard(value: unknown): Shard {
  if (!isObject(value) || !isBoundedInteger(value.manifestBytes, 1, OPTIONAL_PACK_MANIFEST_MAX_BYTES) || !isHash(value.manifestSha256) ||
      !isBoundedInteger(value.bytes, 1, OPTIONAL_PACK_SHARD_MAX_BYTES) || !isHash(value.sha256) ||
      !isBoundedInteger(value.puzzles, 1, OPTIONAL_PACK_SHARD_MAX_PUZZLES)) {
    throw new Error('The puzzle pack catalog contains invalid shard metadata.');
  }
  return { manifestBytes: value.manifestBytes, manifestSha256: value.manifestSha256, bytes: value.bytes, sha256: value.sha256, puzzles: value.puzzles };
}

function readCatalog(value: unknown): CatalogPack[] {
  if (!isObject(value) || value.schema !== OPTIONAL_PACK_CATALOG_SCHEMA || !Array.isArray(value.packs) || value.packs.length > MAX_CATALOG_PACKS) {
    throw new Error('The puzzle pack catalog format is invalid.');
  }
  const ids = new Set<string>();
  return value.packs.map((pack: unknown) => {
    if (!isObject(pack) || typeof pack.id !== 'string' || !PACK_ID.test(pack.id) || ids.has(pack.id)) {
      throw new Error('The puzzle pack catalog contains an invalid or duplicate identifier.');
    }
    const rating = ratingRange(pack.rating);
    if (!rating || typeof pack.title !== 'string' || !pack.title.trim() || pack.title.length > 100 ||
        !Array.isArray(pack.shards) || pack.shards.length < 1 || pack.shards.length > OPTIONAL_PACK_MAX_SHARDS) {
      throw new Error('The puzzle pack catalog has an invalid pack description.');
    }
    ids.add(pack.id);
    return { id: pack.id, title: pack.title.trim(), rating, shards: pack.shards.map(catalogShard) };
  });
}

function readJson(bytes: Uint8Array, label: string): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown; }
  catch { throw new Error(`The ${label} is invalid JSON.`); }
}

function isAllowedFinalUrl(requested: string, resolved: string): boolean {
  let url: URL;
  try { url = new URL(resolved); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
  return url.href === requested || RELEASE_CDN_HOSTS.has(url.hostname);
}

async function asset(reader: OptionalPuzzlePackReader, name: string, maxBytes: number): Promise<Uint8Array | null> {
  const url = OPTIONAL_PACK_RELEASE_BASE + name;
  const response = await reader.readAsset(url, maxBytes);
  if (!response) return null;
  if (!isAllowedFinalUrl(url, response.finalUrl)) throw new Error('The puzzle pack download used an unsupported redirect.');
  if (response.bytes.length < 1 || response.bytes.length > maxBytes) throw new Error(`The puzzle pack asset ${name} exceeded its size limit or was empty.`);
  return response.bytes;
}

async function verifiedAsset(reader: OptionalPuzzlePackReader, name: string, bytes: number, expectedHash: string): Promise<Uint8Array> {
  const content = await asset(reader, name, bytes);
  if (!content) throw new Error(`The puzzle pack asset ${name} is unavailable.`);
  if (content.length !== bytes) throw new Error(`The puzzle pack asset ${name} had an unexpected size.`);
  if (await sha256Hex(content) !== expectedHash) throw new Error(`The puzzle pack asset ${name} failed its SHA-256 checksum.`);
  return content;
}

function namedShards(pack: CatalogPack): Array<Shard & { id: string }> {
  return pack.shards.map((shard, index) => ({ ...shard, id: `${pack.id}-${String(index + 1).padStart(3, '0')}` }));
}

const shardKey = (id: string, sha256: string) => `${id}:${sha256}`;
const revisionOf = (pack: CatalogPack) => sha256Hex(new TextEncoder().encode(JSON.stringify(pack)));

async function importedShards(db: Db): Promise<Set<string>> {
  const rows = await db.all<{ id: string; sha256: string }>(
    "SELECT json_extract(detail, '$.pack_id') AS id, json_extract(detail, '$.sha256') AS sha256 FROM audit_log WHERE event=?",
    [IMPORT_AUDIT_EVENT]);
  return new Set(rows.map(({ id, sha256 }) => shardKey(id, sha256)));
}

function shardManifest(raw: unknown, pack: CatalogPack, descriptor: Shard & { id: string }): PuzzlePackManifest {
  if (!isObject(raw) || !Array.isArray(raw.files) || raw.files.length !== 1 || !isObject(raw.files[0])) {
    throw new Error('A puzzle pack manifest must name one shard asset.');
  }
  const manifest = validateManifest(raw);
  const file = manifest.files[0]!;
  const rating = ratingRange(manifest.rating);
  if (manifest.pack_id !== descriptor.id || file.path !== `${descriptor.id}.ndjson.gz` ||
      file.bytes !== descriptor.bytes || file.sha256 !== descriptor.sha256 || manifest.counts.puzzles !== descriptor.puzzles ||
      !rating || rating.min < pack.rating.min || rating.max > pack.rating.max ||
      !isBoundedInteger(manifest.counts.theme_rows, 0, Number.MAX_SAFE_INTEGER) ||
      !isBoundedInteger(manifest.counts.opening_rows, 0, Number.MAX_SAFE_INTEGER) ||
      !isObject(manifest.source) || !(manifest.source.dump_date === null || /^\d{4}-\d{2}-\d{2}$/.test(String(manifest.source.dump_date)))) {
    throw new Error('A puzzle pack manifest does not match its catalog entry.');
  }
  return manifest;
}

async function verifyRows(bytes: Uint8Array, manifest: PuzzlePackManifest): Promise<void> {
  const ids = new Set<string>();
  let themeRows = 0, openingRows = 0;
  for await (const puzzle of iteratePackPuzzles(bytes)) {
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(puzzle.puzzle_id) || ids.has(puzzle.puzzle_id) || ids.size === manifest.counts.puzzles) {
      throw new Error('The puzzle pack shard has an invalid or duplicate puzzle identifier or count.');
    }
    if (!isBoundedInteger(puzzle.rating, manifest.rating.min, manifest.rating.max)) throw new Error('A puzzle pack row is outside its stated rating range.');
    try {
      const position = positionFromFen(puzzle.fen);
      for (const uci of puzzle.moves) {
        const move = legalMove(position, uci);
        if (!move) throw new Error('Illegal puzzle move');
        position.play(move);
      }
    }
    catch { throw new Error('A puzzle pack row contains an illegal position or continuation.'); }
    ids.add(puzzle.puzzle_id);
    themeRows += puzzle.themes.length;
    openingRows += puzzle.opening_tags.length;
  }
  if (ids.size !== manifest.counts.puzzles || themeRows !== manifest.counts.theme_rows || openingRows !== manifest.counts.opening_rows) {
    throw new Error('The puzzle pack shard counts do not match its manifest.');
  }
}

interface ActiveInstall { packId: string; revision: string; result: Promise<OptionalPuzzlePackInstallResult> }
const activeInstalls = new WeakMap<Db, ActiveInstall>();

/** Each explicit install verifies and imports one bounded binary shard at a time. Completed shards survive retry. */
export function createOptionalPuzzlePacks(db: Db, reader: OptionalPuzzlePackReader): OptionalPuzzlePacks {
  const loadCatalog = async () => {
    const bytes = await asset(reader, OPTIONAL_PACK_CATALOG_ASSET, OPTIONAL_PACK_CATALOG_MAX_BYTES);
    return bytes ? readCatalog(readJson(bytes, 'puzzle pack catalog')) : [];
  };
  const installSelected = async (packId: string, revision: string, onProgress?: (processed: number, total: number) => void): Promise<OptionalPuzzlePackInstallResult> => {
    const pack = (await loadCatalog()).find(({ id }) => id === packId);
    if (!pack || revision !== await revisionOf(pack)) throw new Error('The puzzle pack catalog changed. Refresh it and choose the pack again.');
    const installed = await importedShards(db);
    const shards = namedShards(pack);
    const total = shards.reduce((sum, shard) => sum + shard.puzzles, 0);
    const pending = shards.filter((shard) => !installed.has(shardKey(shard.id, shard.sha256)));
    const manifests: Array<{ shard: typeof pending[number]; manifest: PuzzlePackManifest }> = [];
    // Reject mismatched metadata for any pending shard before adding puzzle rows.
    for (const shard of pending) {
      const bytes = await verifiedAsset(reader, `${shard.id}.manifest.json`, shard.manifestBytes, shard.manifestSha256);
      const manifest = shardManifest(readJson(bytes, 'puzzle pack manifest'), pack, shard);
      manifests.push({ shard, manifest });
    }
    let processed = total - pending.reduce((sum, shard) => sum + shard.puzzles, 0);
    onProgress?.(processed, total);
    for (const { shard, manifest } of manifests) {
      const bytes = await verifiedAsset(reader, `${shard.id}.ndjson.gz`, shard.bytes, shard.sha256);
      await verifyRows(bytes, manifest);
      await importPuzzlePack(db, manifest, bytes, { onProgress: (count) => onProgress?.(processed + count, total) });
      processed += shard.puzzles;
    }
    return { status: pending.length ? 'IMPORTED' : 'ALREADY_IMPORTED', puzzles: total, packId };
  };

  return {
    async list() {
      const [catalog, imported] = await Promise.all([loadCatalog(), importedShards(db)]);
      return Promise.all(catalog.map(async (pack) => ({
        id: pack.id, title: pack.title, rating: pack.rating,
        puzzles: pack.shards.reduce((sum, shard) => sum + shard.puzzles, 0),
        bytes: pack.shards.reduce((sum, shard) => sum + shard.bytes, 0),
        installed: namedShards(pack).every((shard) => imported.has(shardKey(shard.id, shard.sha256))),
        revision: await revisionOf(pack),
      })));
    },
    install(packId, revision, onProgress) {
      if (!PACK_ID.test(packId) || !SHA256.test(revision)) return Promise.reject(new Error('Choose a puzzle pack from the current catalog.'));
      const active = activeInstalls.get(db);
      if (active) return active.packId === packId && active.revision === revision
        ? active.result : Promise.reject(new Error('Wait for the current puzzle pack download to finish.'));
      const result = installSelected(packId, revision, onProgress).finally(() => { activeInstalls.delete(db); });
      activeInstalls.set(db, { packId, revision, result });
      return result;
    },
  };
}
