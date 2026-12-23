import { expect, it } from 'vitest';
import { sha256Hex } from '../../src/services/backup';
import { GoogleCloudService } from '../../src/services/googleCloud';
import type { GoogleAuth } from '../../src/shared/types';
import { cloudFixture } from './helpers';

function nativeCloud(f: Awaited<ReturnType<typeof cloudFixture>>, downloads: string[], blocked?: string) {
  const auth: GoogleAuth = { ...f.auth, driveMetadataVersions: true, async request(req): Promise<import('../../src/shared/platform').HttpResponse> {
    const url = new URL(req.url);
    const id = url.pathname.split('/').pop()!;
    const metadata = async (fileId: string) => {
      const file = f.server.files.get(fileId)!;
      return { id: fileId, version: String(file.revision), appProperties: file.appProperties,
        sha256Checksum: await sha256Hex(new TextEncoder().encode(file.body)) };
    };
    if (url.searchParams.get('fields') === 'id,version,sha256Checksum')
      return { status: 200, headers: {}, body: JSON.stringify(await metadata(id)) };
    if (url.searchParams.get('alt') === 'media') downloads.push(id);
    if (blocked === id && url.searchParams.get('alt') === 'media')
      return {status:429,headers:{'Retry-After':'180'},body:''};
    const response = await f.auth.request(req);
    if (url.searchParams.has('q')) {
      const files = JSON.parse(response.body).files as {id: string}[];
      response.body = JSON.stringify({ files: await Promise.all(files.map(file => metadata(file.id))) });
    }
    return { ...response, headers: {} };
  }};
  return new GoogleCloudService({ ...f, auth, buildNumber: '19' });
}

it.each(['valid', 'stale'] as const)('recovers all player data and catalogue with a %s lightweight file', async kind => {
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
    const downloads: string[] = [];
    const cloud = nativeCloud(phone, downloads);
    expect((await cloud.sync({ afterSignIn: true })).phase).toBe('PENDING');
    expect(downloads).toEqual([kind === 'valid' ? quick.id : full.id]);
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
      nativeCloud(phone, downloads);
    }
    expect((await cloud.sync()).phase).toBe('IDLE');
    if (kind === 'stale') expect([...source.server.files.values()].some(row => row.appProperties?.previousId === full.id)).toBe(true);
    expect(downloads).toContain(full.id);
    expect(await phone.db.all('SELECT puzzle_id FROM puzzles')).toEqual([{ puzzle_id: 'later' }]);
    expect(await phone.db.all('SELECT id FROM games')).toEqual([{ id }]);
  } finally { await phone.db.close(); await source.db.close(); }
}, 60000);
