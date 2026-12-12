import type { HttpResponse } from '../../src/shared/platform';
import type { GoogleAccount, GoogleAuth, GoogleAuthorizedRequest } from '../../src/shared/types';
import { freshDb } from '../shared/testDb';
import { AccountService } from '../../src/services/accountService';
import { openSqlJsDb } from '../../src/data/sqljsDb';
import { FakeTime, MemorySecretStore, seqIds, FakeEngine, fakeDrawRules } from '../data/helpers';
import { GameService } from '../../src/services/gameService';

interface File { id: string; name: string; mimeType: string; appProperties: Record<string, string>; parents?: string[]; body?: string; revision: number; }
export class GoogleServer {
  files = new Map<string, File>();
  sheets = new Map<string, Map<string, { id: number; rows: unknown[][] }>>();
  calls: GoogleAuthorizedRequest[] = [];
  failSheetOnce = false;
  loseWriteResponseOnce = false;
  beforePatch?: () => void;
  private sequence = 0;
  private json(status: number, value: unknown, headers: Record<string, string> = {}): HttpResponse { return { status, headers, body: typeof value === 'string' ? value : JSON.stringify(value) }; }
  async request(req: GoogleAuthorizedRequest): Promise<HttpResponse> {
    this.calls.push(structuredClone(req));
    const url = new URL(req.url);
    const body = req.body ? JSON.parse(req.body.startsWith('--') ? '{}' : req.body) as Record<string, any> : {};
    if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
      const query = url.searchParams.get('q') ?? '';
      const files = [...this.files.values()].filter((file) => {
        if (query.includes("mimeType = 'application/vnd.google-apps.folder'")) return file.mimeType === 'application/vnd.google-apps.folder';
        if (query.includes("mimeType = 'application/vnd.google-apps.spreadsheet'")) return file.mimeType === 'application/vnd.google-apps.spreadsheet';
        const player = /key='playerId' and value='([^']+)'/.exec(query)?.[1];
        return file.mimeType === 'application/json' && (!player || file.appProperties.playerId === player);
      });
      return this.json(200, { files });
    }
    if (url.pathname === '/drive/v3/files' && req.method === 'POST') {
      const id = `file${++this.sequence}`;
      const file: File = { ...body, id, revision: 1 } as File;
      this.files.set(id, file);
      if (file.mimeType === 'application/vnd.google-apps.spreadsheet') this.sheets.set(id, new Map());
      return this.json(200, { id });
    }
    if (url.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
      const parts = req.body!.split('\r\n\r\n');
      const metadata = JSON.parse(parts[1]!.split('\r\n--')[0]!) as File;
      const payload = parts[2]!.split('\r\n--')[0]!;
      const id = `file${++this.sequence}`;
      this.files.set(id, { ...metadata, id, body: payload, revision: 1 });
      if (this.loseWriteResponseOnce) { this.loseWriteResponseOnce = false; throw new Error('connection lost after write'); }
      return this.json(200, { id }, { etag: '"1"' });
    }
    const fileId = /^\/(?:upload\/)?drive\/v3\/files\/([^/]+)$/.exec(url.pathname)?.[1];
    if (fileId) {
      const file = this.files.get(fileId);
      if (!file) return this.json(404, {});
      if (req.method === 'GET') return this.json(200, file.body ?? '', { etag: `"${file.revision}"` });
      if (req.method === 'PATCH') {
        this.beforePatch?.(); this.beforePatch = undefined;
        if (req.headers?.['If-Match'] !== `"${file.revision}"`) return this.json(412, {});
        file.body = req.body; file.revision++;
        if (this.loseWriteResponseOnce) { this.loseWriteResponseOnce = false; throw new Error('connection lost after write'); }
        return this.json(200, { id: fileId }, { etag: `"${file.revision}"` });
      }
    }
    const sheetId = /^\/v4\/spreadsheets\/([^/:]+)(:batchUpdate)?$/.exec(url.pathname);
    if (sheetId) {
      const tabs = this.sheets.get(sheetId[1]!);
      if (!tabs) return this.json(404, {});
      if (req.method === 'GET') return this.json(200, { spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${sheetId[1]}`, sheets: [...tabs.entries()].map(([title, tab]) => ({ properties: { title, sheetId: tab.id, gridProperties: { rowCount: 1000, columnCount: 9 } } })) });
      if (this.failSheetOnce) { this.failSheetOnce = false; throw new Error('sheet connection lost'); }
      for (const request of body.requests ?? []) {
        if (request.addSheet) { const p = request.addSheet.properties; if (tabs.has(p.title)) return this.json(400, {}); tabs.set(p.title, { id: p.sheetId, rows: [] }); }
        if (request.updateCells) {
          const update = request.updateCells;
          const tab = [...tabs.values()].find((x) => x.id === update.range.sheetId)!;
          tab.rows = update.rows.map((row: any) => row.values.map((cell: any) => cell.userEnteredValue?.numberValue ?? cell.userEnteredValue?.stringValue ?? ''));
        }
      }
      return this.json(200, {});
    }
    throw new Error(`Unexpected fake Google route: ${req.method} ${url.pathname}`);
  }
  save(): File | undefined { return [...this.files.values()].find((file) => file.mimeType === 'application/json'); }
  rows(title: string): unknown[][] { return [...this.sheets.values()][0]?.get(title)?.rows ?? []; }
}

export async function cloudFixture(server = new GoogleServer()) {
  const db = await freshDb();
  let identity: GoogleAccount | null = { subject: 'google-player', name: 'Player' };
  const auth: GoogleAuth = { async signIn() { if (!identity) throw new Error('cancelled'); return identity; }, async restore() { return identity; }, async signOut() { identity = null; }, request: (req) => server.request(req) };
  const time = new FakeTime(Date.UTC(2026, 11, 10, 12));
  const accounts = new AccountService({ db, auth, secrets: new MemorySecretStore(), createTempDb: (bytes) => openSqlJsDb(bytes), time, ids: seqIds('account') });
  await accounts.signIn();
  const connectivity = { online: true, async isOnline() { return this.online; } };
  const games = new GameService({ db, time, ids: seqIds('game'), engine: new FakeEngine(time), drawRules: fakeDrawRules() });
  const addGame = async () => { const { game } = await games.createGame({ mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', playerColor: 'WHITE', timeControl: { initialSec: 600, incrementSec: 0 } }); await games.resign(game.gameId); time.advance(1000); return game.gameId; };
  return { db, auth, accounts, connectivity, server, time, addGame, setIdentity: (value: GoogleAccount | null) => { identity = value; } };
}
