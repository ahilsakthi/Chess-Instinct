import { expect, it, vi } from 'vitest';
import * as hashes from '../../src/services/backup';
import * as accounts from '../../src/services/accountService';
import { sha256Hex } from '../../src/services/backup';
import { GoogleCloudService } from '../../src/services/googleCloud';
import type { GoogleAuth } from '../../src/shared/types';
import { cloudFixture } from './helpers';
const serverHash = sha256Hex;

function nativeCloud(f: Awaited<ReturnType<typeof cloudFixture>>, downloads: string[], blocked?: string, afterDownload?: (id:string) => void) {
  const auth: GoogleAuth = { ...f.auth, driveMetadataVersions: true, async request(req): Promise<import('../../src/shared/platform').HttpResponse> {
    const url = new URL(req.url);
    const id = url.pathname.split('/').pop()!;
    const metadata = async (fileId: string) => {
      const file = f.server.files.get(fileId)!;
      return { id: fileId, version: String(file.revision), appProperties: file.appProperties,
        sha256Checksum: await serverHash(new TextEncoder().encode(file.body)) };
    };
    if (url.searchParams.get('fields') === 'id,version,sha256Checksum')
      return { status: 200, headers: {}, body: JSON.stringify(await metadata(id)) };
    if (url.searchParams.get('alt') === 'media') downloads.push(id);
    if (blocked === id && url.searchParams.get('alt') === 'media')
      return {status:429,headers:{'Retry-After':'180'},body:''};
    const response = await f.auth.request(req);
    if (url.searchParams.get('alt') === 'media') afterDownload?.(id);
    if (url.searchParams.has('q')) {
      const files = JSON.parse(response.body).files as {id: string}[];
      response.body = JSON.stringify({ files: await Promise.all(files.map(file => metadata(file.id))) });
    }
    return { ...response, headers: {} };
  }};
  return new GoogleCloudService({ ...f, auth, buildNumber: '19' });
}

it('hashes each complete backup only once when publishing its preview and quick restore file', async () => {
  const source = await cloudFixture();
  try {
    await source.addGame();
    await source.db.run("INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes) VALUES('later','f','[]',1200,80,50,1,'[]')");
    const bytes = vi.spyOn(hashes, 'sha256Hex');
    const snapshots = vi.spyOn(accounts, 'snapshotHash');
    expect((await nativeCloud(source, []).sync()).phase).toBe('IDLE');
    const full = [...source.server.files.values()].find(file => file.appProperties?.quickId)!;
    // The mock server also calculates the checksum for each metadata response.
    // Only count the client's own payload digests, using the unmocked server function.
    expect(bytes.mock.calls.filter(([data]) => new TextDecoder().decode(data) === full.body)).toHaveLength(1);
    expect(snapshots).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); await source.db.close(); }
});

it.each(['valid', 'stale', 'changed', 'corrupt'] as const)('recovers all player data and catalogue with a %s lightweight file', async kind => {
  const source = await cloudFixture();
  const phone = await cloudFixture(source.server);
  try {
    const id = await source.addGame();
    await source.db.run("INSERT INTO puzzles(puzzle_id,fen,moves_uci,rating,rating_deviation,popularity,nb_plays,themes) VALUES('later','f','[]',1200,80,50,1,'[]')");
    expect((await nativeCloud(source, []).sync()).phase).toBe('IDLE');
    const full = [...source.server.files.values()].find(file => file.appProperties?.quickId)!;
    expect(full).toBeDefined();
    const quick = source.server.files.get(full.appProperties.quickId!)!;
    expect(JSON.parse(full.body!).snapshot.tables.puzzles).toHaveLength(1);
    expect(quick.appProperties?.playerId).toBeUndefined();
    if (kind === 'stale') full.appProperties.quickSource = '0'.repeat(64);
    if (kind === 'corrupt') quick.body += ' ';
    const downloads: string[] = [];
    const cloud = nativeCloud(phone, downloads);
    expect((await cloud.sync({ afterSignIn: true })).phase).toBe('PENDING');
    expect(downloads).toEqual(kind === 'corrupt' ? [quick.id, full.id] : [kind === 'stale' ? full.id : quick.id]);
    expect(await phone.db.all('SELECT id FROM games')).toEqual([{ id }]);
    expect(await phone.db.all('SELECT puzzle_id FROM puzzles')).toEqual([]);
    if (kind === 'valid') {
      const throttled = nativeCloud(phone, downloads, full.id);
      expect((await throttled.sync()).phase).toBe('ERROR');
      expect(Date.parse(throttled.nextRetryAt()!) - phone.time.nowMs()).toBe(180000);
      const count = downloads.length;
      expect((await nativeCloud(phone, downloads).sync()).phase).toBe('ERROR');
      expect(downloads.length).toBe(count);
      await phone.db.run('UPDATE cloud_sync_state SET retry_until=NULL,retry_mandatory=0');
      downloads.length = 0;
    }
    let changed = false;
    const resume = nativeCloud(phone, downloads, undefined, fileId => {
      if (kind === 'changed' && !changed && fileId === full.id) {
        // Another client rewrites the same JSON with a different byte digest.
        full.body = full.body + ' ';
        changed = true;
      }
    });
    expect((await resume.sync()).phase).toBe('IDLE');
    if (kind === 'changed') expect(downloads.filter(id => id === full.id)).toHaveLength(2);
    if (kind === 'stale') expect([...source.server.files.values()].some(row => row.appProperties?.previousId === full.id)).toBe(true);
    if (kind === 'valid') expect(downloads.filter(id => id === full.id)).toHaveLength(1);
    expect(downloads).toContain(full.id);
    expect(await phone.db.all('SELECT puzzle_id FROM puzzles')).toEqual([{ puzzle_id: 'later' }]);
    expect(await phone.db.all('SELECT id FROM games')).toEqual([{ id }]);
  } finally { await phone.db.close(); await source.db.close(); }
}, 60000);
