import type { IdSource, SecretStore, TimeSource } from '../shared/platform';
import type { CloudErrorEvent } from '../shared/types';
import { scrubCloudErrorText } from './googleCloud';

const KEY = 'app_error_queue_v1';
// Reports can leave the device. Never forward free-form error messages,
// account IDs, filenames or stack traces, even if the source was scrubbed.
const screens = new Set('Android Background Settings today play train progress settings review analysis learn tactics openings middlegame endgames game research'.split(' '));
const actions = new Set(['Save or sync', 'Lichess sign-in', 'Application error', 'Unhandled promise', 'render', 'previous-process-crash']);
export function problemReport(rows: readonly Pick<CloudErrorEvent, 'time' | 'build' | 'screen' | 'action'>[]): string {
  const lines = rows.map(({ time, build, screen, action }) => [
    /^\d{4}-\d{2}-\d{2}T/.test(time) ? time.slice(0, 10) : 'Unknown date',
    /^v?\d+\.\d+\.\d+(?: \(\d+\))?$/.test(build) ? build : 'Unknown build',
    screens.has(screen) ? screen : 'App',
    actions.has(action) ? action : 'Other error',
  ].join(' | '));
  return ['Chess Boy · Problem report', 'Date (UTC) | Version | Screen | Event', ...lines].join('\n');
}
interface QueuedError { playerId: string | null; event: CloudErrorEvent }
export interface ErrorReportInput { id?: string; time?: string; build?: string; screen: string; action: string; message: string }

/** An encrypted, bounded queue also protects errors captured before a player can sign in. */
export class ErrorReporter {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly d: { secrets: SecretStore; time: TimeSource; ids: IdSource; build: string;
    playerId(): Promise<string | null>; record(event: CloudErrorEvent, playerId: string): Promise<void> }) {}
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work); this.chain = next.catch(() => undefined); return next;
  }
  private async read(): Promise<QueuedError[]> {
    const raw = await this.d.secrets.get(KEY); if (!raw) return [];
    let rows: unknown; try { rows = JSON.parse(raw); } catch { throw new Error('The saved error queue could not be read.'); }
    if (!Array.isArray(rows) || rows.some((r) => !r || !(r.playerId === null || typeof r.playerId === 'string')
      || !r.event || ['id', 'time', 'build', 'screen', 'action', 'message'].some((key) => typeof r.event[key] !== 'string')))
      throw new Error('The saved error queue could not be read.');
    return (rows as QueuedError[]).slice(-500);
  }
  private async write(rows: QueuedError[]): Promise<void> { await this.d.secrets.set(KEY, JSON.stringify(rows.slice(-500))); }
  report(input: ErrorReportInput): Promise<void> {
    return this.serial(async () => {
      const rows = await this.read();
      const event: CloudErrorEvent = { id: (input.id ?? this.d.ids.newId()).slice(0, 160),
        time: input.time && Number.isFinite(Date.parse(input.time)) ? input.time : this.d.time.nowIso(),
        build: scrubCloudErrorText(input.build ?? this.d.build, 40), screen: scrubCloudErrorText(input.screen, 80),
        action: scrubCloudErrorText(input.action, 120), message: scrubCloudErrorText(input.message) };
      if (!rows.some((r) => r.event.id === event.id)) rows.push({ playerId: await this.d.playerId(), event });
      await this.write(rows); await this.flushInside();
    });
  }
  flush(): Promise<void> { return this.serial(() => this.flushInside()); }
  private async flushInside(): Promise<void> {
    const playerId = await this.d.playerId(); if (!playerId) return;
    const rows = await this.read();
    for (let index = 0; index < rows.length;) {
      const row = rows[index]!;
      if (row.playerId && row.playerId !== playerId) { index++; continue; }
      // Bind the event before attempting the write, so a failed write cannot send A's event to B later.
      row.playerId = playerId; await this.write(rows);
      if (await this.d.playerId() !== playerId) return;
      await this.d.record(row.event, playerId);
      rows.splice(index, 1); await this.write(rows);
    }
  }
}
