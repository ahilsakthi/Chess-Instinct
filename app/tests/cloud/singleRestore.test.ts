import { expect, it, vi } from 'vitest';
import { BackupService, LICHESS_TOKEN_KEY } from '../../src/services/backup';
import { MemorySecretStore } from '../data/helpers';
import { GoogleCloudService } from '../../src/services/googleCloud';
import { cloudFixture } from './helpers';

it('shows restored games before Sheets and repairs the log on the next run after a restart', async () => {
  const source = await cloudFixture();
  const target = await cloudFixture(source.server);
  try {
    await source.addGame();
    await new GoogleCloudService({ ...source, buildNumber: 'v17' }).sync();
    const start = source.server.calls.length;
    const first = new GoogleCloudService({ ...target, buildNumber: 'v17' });
    const status = await first.sync({ trigger: 'MANUAL', afterSignIn: true });
    expect(status.phase).toBe('PENDING');
    expect(await target.db.all('SELECT id FROM games')).toHaveLength(1);
    expect(source.server.calls.slice(start).some(c => c.url.includes('sheets.googleapis.com'))).toBe(false);
    expect(await target.db.all('SELECT operation_key FROM cloud_outbox')).toHaveLength(1);
    const next = new GoogleCloudService({ ...target, buildNumber: 'v17' });
    expect((await next.sync({trigger:'AUTO'})).phase).toBe('IDLE');
    expect(source.server.calls.slice(start).filter(c => c.url.includes(':batchUpdate'))).toHaveLength(1);
    expect(await target.db.all('SELECT id FROM games')).toHaveLength(1);
    expect(await target.db.all('SELECT operation_key FROM cloud_outbox')).toHaveLength(0);
  } finally {
    await target.db.close();
    await source.db.close();
  }
});

it('rejects a secret in the incoming device settings before applying or caching the save', async () => {
  const a = await cloudFixture();
  const b = await cloudFixture(a.server);
  const secret = 'synthetic-restore-marker';
  const read = vi.spyOn(MemorySecretStore.prototype, 'get');
  try {
    await a.addGame();
    await new GoogleCloudService({ ...a, buildNumber: 'v17' }).sync();
    const file = a.server.save()!;
    const payload = JSON.parse(file.body!);
    payload.snapshot.tables.player_profile[0].device_budgets = JSON.stringify({ device: secret });
    file.body = JSON.stringify(payload);
    file.revision++;
    read.mockImplementation(async key => key === LICHESS_TOKEN_KEY ? secret : null);
    const start = a.server.calls.length;
    const result = await new GoogleCloudService({ ...b, buildNumber: 'v17' }).sync();
    expect(result.phase).toBe('ERROR');
    expect(a.server.calls.slice(start).every(call => call.method === 'GET')).toBe(true);
    expect(await b.db.get('SELECT 1 FROM games')).toBeUndefined();
    expect(await b.db.get('SELECT 1 FROM cloud_snapshots WHERE instr(payload,?)>0', [secret])).toBeUndefined();
  } finally {
    read.mockRestore();
    await a.db.close();
    await b.db.close();
  }
});

it.each(['pull', 'conflict', 'invalid pull', 'invalid conflict'])('validates a changed save before %s', async scenario => {
  const a = await cloudFixture();
  const b = await cloudFixture(a.server);
  const restore = vi.spyOn(BackupService.prototype, 'restoreBackup');
  try {
    const source = new GoogleCloudService({ ...a, buildNumber: 'v17' });
    const target = new GoogleCloudService({ ...b, buildNumber: 'v17' });
    await a.addGame();
    expect((await source.sync()).phase).toBe('IDLE');
    const file = a.server.save()!;
    const invalid = scenario.startsWith('invalid');
    const conflict = scenario.endsWith('conflict');
    if (conflict) await b.db.run('UPDATE player_profile SET calibrated_rating=1750 WHERE id=1');
    if (invalid) {
      const payload = JSON.parse(file.body!);
      payload.snapshot.tables.player_profile[0].id = 2;
      file.body = JSON.stringify(payload);
      file.revision++;
    }
    const start = a.server.calls.length;
    restore.mockClear();
    const result = await target.sync();
    if (invalid || conflict) {
      expect(result.phase).toBe(invalid ? 'ERROR' : 'CONFLICT');
      expect(!!result.conflict).toBe(!invalid);
      expect(a.server.calls.slice(start).every(request => request.method === 'GET')).toBe(true);
      expect(await b.db.all('SELECT id FROM games')).toHaveLength(0);
      expect(await b.db.get('SELECT calibrated_rating FROM player_profile WHERE id=1'))
        .toEqual({ calibrated_rating: conflict ? 1750 : null });
      if (!invalid) {
        expect(restore).toHaveBeenCalledTimes(1);
        expect((await target.resolveConflict('PHONE')).phase).toBe('IDLE');
        expect(restore).toHaveBeenCalledTimes(2);
      }
    } else {
      expect(result.phase).toBe('IDLE');
      expect(await b.db.all('SELECT id FROM games')).toHaveLength(1);
      expect(restore).toHaveBeenCalledTimes(1);
    }
  } finally {
    restore.mockRestore();
    await b.db.close();
    await a.db.close();
  }
});
