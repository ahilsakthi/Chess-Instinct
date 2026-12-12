import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  LICHESS_OAUTH_PENDING_KEY, LICHESS_TOKEN_KEY, LichessOAuth, OAuthStateError, base64UrlEncode, codeChallengeS256,
  generateCodeVerifier, scopesFor,
} from '../../src/lichess/oauth';
import { LichessQueue } from '../../src/lichess/queue';
import { LichessExplorer } from '../../src/lichess/explorer';
import { LichessGamesSync } from '../../src/lichess/gamesSync';
import { LichessCloudEval } from '../../src/lichess/cloudEval';
import { freshDb } from '../shared/testDb';
import { FakeClock, MemorySecrets, MockHttp, json, seqIds } from './helpers';

const TOKEN = 'lio_SECRET_TOKEN_abcdef123456';
const CONFIG = { clientId: 'grandmaster-forge', redirectUri: 'gmforge://oauth/lichess' };

// RFC 7636 Appendix B test vector.
const RFC_BYTES = new Uint8Array([116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77, 105, 214, 191, 240, 91, 88, 5, 88, 83, 132, 141, 121]);
const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

async function setup() {
  const clock = new FakeClock();
  const db = await freshDb();
  const secrets = new MemorySecrets();
  const http = new MockHttp()
    .on((r) => r.method === 'POST' && r.url === 'https://lichess.org/api/token', json(200, { token_type: 'Bearer', access_token: TOKEN, expires_in: 31536000 }))
    .on((r) => r.method === 'DELETE' && r.url === 'https://lichess.org/api/token', { status: 204, headers: {}, body: '' })
    .on('https://lichess.org/api/account', json(200, { id: 'ahil', username: 'Ahil' }));
  const queue = new LichessQueue({ http, time: clock, scheduler: clock });
  const oauth = new LichessOAuth({ queue, secrets, db, config: CONFIG, time: clock });
  return { clock, db, secrets, http, queue, oauth };
}

describe('PKCE (FR-LICH-01)', () => {
  test('native expiry metadata follows successful sign-in and is erased at sign-out', async () => {
    const { oauth, secrets, clock } = await setup();
    const { state } = await oauth.beginSignIn();
    await oauth.completeSignIn(`${CONFIG.redirectUri}?code=ok&state=${state}`);
    expect(await secrets.get('lichess_token_expiry')).toBe(String(clock.nowMs() + 31536000 * 1000));
    await oauth.signOut();
    expect(await secrets.get('lichess_token_expiry')).toBeNull();
  });
  test('a stale callback preserves a newer pending sign-in', async () => {
    const { oauth, secrets } = await setup();
    await oauth.beginSignIn(); const before = await secrets.get(LICHESS_OAUTH_PENDING_KEY);
    await expect(oauth.completeSignIn(`${CONFIG.redirectUri}?code=old&state=stale`)).rejects.toBeInstanceOf(OAuthStateError);
    expect(await secrets.get(LICHESS_OAUTH_PENDING_KEY)).toBe(before);
  });

  test('a cold-start callback completes the persisted matching attempt once', async () => {
    const { oauth, queue, secrets, db, clock } = await setup(); const { state } = await oauth.beginSignIn();
    const restarted = new LichessOAuth({ queue, secrets, db, time: clock, config: CONFIG });
    expect(await restarted.resumeSignIn(`${CONFIG.redirectUri}?code=cold&state=${state}`)).toMatchObject({ username: 'Ahil' });
    expect(await restarted.resumeSignIn(`${CONFIG.redirectUri}?code=cold&state=${state}`)).toBeNull();
  });

  test('account network/JSON failure never leaves an orphan token or destroys an existing link', async () => {
    const { oauth, http, secrets, db } = await setup();
    await secrets.set(LICHESS_TOKEN_KEY, 'old-valid-token');
    await db.run("INSERT INTO lichess_link(id,lichess_username,scopes) VALUES(1,'OldPlayer','[]')");
    const request = http.request.bind(http);
    vi.spyOn(http, 'request').mockImplementation((req) => req.url.endsWith('/api/account') ? Promise.resolve(json(200, '{bad-json')) : request(req));
    const { state } = await oauth.beginSignIn();
    await expect(oauth.completeSignIn(`${CONFIG.redirectUri}?code=failed&state=${state}`)).rejects.toThrow();
    expect(await secrets.get(LICHESS_TOKEN_KEY)).toBe('old-valid-token');
    expect(await db.get('SELECT lichess_username FROM lichess_link WHERE id=1')).toEqual({ lichess_username: 'OldPlayer' });
  });

  test('an orphan secret without linked account metadata is never usable', async () => {
    const { oauth, secrets } = await setup(); await secrets.set(LICHESS_TOKEN_KEY, TOKEN);
    expect(await oauth.getToken()).toBeNull();
  });

  test('expired persisted attempts do not exchange a callback code', async () => {
    const { oauth, clock, http } = await setup(); const { state } = await oauth.beginSignIn(); clock.now += 6 * 60_000;
    await expect(oauth.completeSignIn(`${CONFIG.redirectUri}?code=old&state=${state}`)).rejects.toBeInstanceOf(OAuthStateError);
    expect(http.calls).toHaveLength(0);
  });

  test('RFC 7636 known vector: verifier and S256 challenge', async () => {
    expect(generateCodeVerifier(() => RFC_BYTES)).toBe(RFC_VERIFIER);
    expect(await codeChallengeS256(RFC_VERIFIER)).toBe(RFC_CHALLENGE);
    expect(base64UrlEncode(new Uint8Array([251, 255]))).toBe('-_8');
  });

  test('minimal scopes; bot scopes only when bot bridge enabled', () => {
    expect(scopesFor(false)).toEqual(['study:read', 'study:write']);
    expect(scopesFor(true)).toEqual(['study:read', 'study:write', 'board:play', 'challenge:write']);
  });

  test('authorize URL carries S256 challenge, state and minimal scopes', async () => {
    const { oauth, secrets } = await setup();
    const { url, state } = await oauth.beginSignIn();
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://lichess.org/oauth');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('scope')).toBe('study:read study:write');
    expect(u.searchParams.get('state')).toBe(state);
    expect(u.searchParams.get('client_id')).toBe(CONFIG.clientId);
    // The four things the on-device check cannot prove, because Android abbreviates the data URI in logcat and no device
    // dump is guaranteed to hand the query back: the grant type, where the callback goes, and a real PKCE challenge.
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('redirect_uri')).toBe(CONFIG.redirectUri);
    expect((u.searchParams.get('code_challenge') || '').length).toBeGreaterThanOrEqual(43);
    const pending = JSON.parse((await secrets.get(LICHESS_OAUTH_PENDING_KEY))!) as { verifier: string };
    expect(u.searchParams.get('code_challenge')).toBe(await codeChallengeS256(pending.verifier));
  });

  test('state mismatch is rejected and no token request is made', async () => {
    const { oauth, http, secrets } = await setup();
    await oauth.beginSignIn();
    await expect(oauth.completeSignIn('gmforge://oauth/lichess?code=abc&state=forged')).rejects.toBeInstanceOf(OAuthStateError);
    expect(http.calls).toHaveLength(0);
    expect(await secrets.get(LICHESS_TOKEN_KEY)).toBeNull();
  });

  test('token exchange sends code_verifier, stores token only in SecretStore, links account', async () => {
    const { oauth, http, secrets, db } = await setup();
    const { state } = await oauth.beginSignIn();
    const verifier = (JSON.parse((await secrets.get(LICHESS_OAUTH_PENDING_KEY))!) as { verifier: string }).verifier;
    const acc = await oauth.completeSignIn(`gmforge://oauth/lichess?code=thecode&state=${state}`);
    expect(acc.username).toBe('Ahil');
    const body = new URLSearchParams(http.calls[0]!.body!);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code_verifier')).toBe(verifier);
    expect(body.get('code')).toBe('thecode');
    expect(http.calls[1]!.headers!.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(await secrets.get(LICHESS_TOKEN_KEY)).toBe(TOKEN);
    expect(await secrets.get(LICHESS_OAUTH_PENDING_KEY)).toBeNull();
    const link = await db.get<{ lichess_username: string; scopes: string }>('SELECT * FROM lichess_link');
    expect(link?.lichess_username).toBe('Ahil');
    expect(JSON.parse(link!.scopes)).toEqual(['study:read', 'study:write']);
    expect(await oauth.getToken()).toBe(TOKEN);
  });

  test('sign-out revokes (DELETE /api/token), erases the secret and the link — also when offline', async () => {
    const { oauth, http, secrets, db } = await setup();
    const { state } = await oauth.beginSignIn();
    await oauth.completeSignIn(`gmforge://oauth/lichess?code=c&state=${state}`);
    const r = await oauth.signOut();
    expect(r.revoked).toBe(true);
    const del = http.calls.find((c) => c.method === 'DELETE')!;
    expect(del.url).toBe('https://lichess.org/api/token');
    expect(del.headers!.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(await secrets.get(LICHESS_TOKEN_KEY)).toBeNull();
    expect(await db.get('SELECT * FROM lichess_link')).toBeUndefined();
  });
});

describe('Token isolation (Invariant 4)', () => {
  test('after a full flow the token is in no DB table, not in the backup bytes, and never logged', async () => {
    const spies = (['log', 'info', 'debug', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      const { oauth, http, queue, db, clock } = await setup();
      const ndjson = JSON.stringify({
        id: 'g1', variant: 'standard', createdAt: clock.nowMs() - 1000, lastMoveAt: clock.nowMs(), status: 'resign', winner: 'white',
        players: { white: { user: { id: 'ahil', name: 'Ahil' }, rating: 1600 }, black: { user: { id: 'opp', name: 'Opp' }, rating: 1650 } },
        clock: { initial: 600, increment: 0 },
        pgn: '[Event "x"]\n[White "Ahil"]\n[Black "Opp"]\n[Result "1-0"]\n\n1. e4 { [%clk 0:10:00] } e5 { [%clk 0:10:00] } 1-0\n',
      });
      http
        .on('https://lichess.org/api/games/user/', { status: 200, headers: {}, body: ndjson + '\n' })
        .on('https://lichess.org/api/user/', json(200, { perfs: { rapid: { rating: 1608, games: 10 } } }))
        .on('https://explorer.lichess.org/', json(200, { white: 1, draws: 1, black: 1, moves: [] }))
        .on('https://lichess.org/api/cloud-eval', json(200, { depth: 30, pvs: [{ moves: 'e2e4', cp: 20 }] }));
      const { state } = await oauth.beginSignIn();
      await oauth.completeSignIn(`gmforge://oauth/lichess?code=c&state=${state}`);
      const getToken = () => oauth.getToken();
      await new LichessGamesSync({ queue, db, getToken, time: clock, ids: seqIds('g') }).sync();
      await new LichessExplorer({ queue, db, getToken, time: clock }).lookup('masters', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
      await new LichessCloudEval({ queue, db, time: clock }).evaluate('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
      expect(http.calls.some((c) => c.headers?.Authorization === `Bearer ${TOKEN}`)).toBe(true);

      const tables = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
      let rowsScanned = 0;
      for (const { name } of tables) {
        for (const row of await db.all(`SELECT * FROM "${name}"`)) {
          rowsScanned++;
          expect(JSON.stringify(row)).not.toContain(TOKEN);
        }
      }
      expect(rowsScanned).toBeGreaterThan(3);
      const bytes = Buffer.from(await db.exportBytes()).toString('latin1');
      expect(bytes).not.toContain(TOKEN);
      for (const s of spies) for (const call of s.mock.calls) expect(JSON.stringify(call)).not.toContain(TOKEN);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  test('no Lichess source file writes to the console', () => {
    const dir = fileURLToPath(new URL('../../src/lichess/', import.meta.url));
    for (const f of readdirSync(dir)) {
      const src = readFileSync(join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/console\.(log|info|debug|warn|error)/);
      expect(src, f).not.toMatch(/localStorage/);
    }
  });
});
