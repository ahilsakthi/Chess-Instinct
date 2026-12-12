import { fetchGamePgn, lichessGameId } from '../../src/lichess/gameUrl';
import { LichessQueue } from '../../src/lichess/queue';
import { FakeClock, json, MockHttp } from './helpers';

it('accepts real game links and strips player access suffixes, orientation, tracking and ply', () => {
  expect(lichessGameId('https://lichess.org/abcd1234/black#32')).toBe('abcd1234');
  expect(lichessGameId(' https://lichess.org/abcd1234wxyz?track=1 ')).toBe('abcd1234');
});
it.each(['http://lichess.org/abcd1234','https://lichess.org.evil.test/abcd1234','https://lichess.org@evil.test/abcd1234','https://user@lichess.org/abcd1234','https://lichess.org:444/abcd1234','https://lichess.org/study/abcd1234','https://lichess.org/abcd1234/../efgh5678'])('rejects %s rather than requesting a user-supplied URL', (url) => {
  expect(() => lichessGameId(url)).toThrow(/Lichess game link/);
});
it('downloads PGN only through the canonical queued endpoint and never forwards a player suffix', async () => {
  const http = new MockHttp().on('https://lichess.org/game/export/abcd1234', json(200,'[Event "Friendly"]\n[Result "1-0"]\n1.e4 1-0'));
  const queue = new LichessQueue({ http,time: new FakeClock(),connectivity: { async isOnline() { return true; } } });
  expect(await fetchGamePgn(queue, 'https://lichess.org/abcd1234wxyz/white#12')).toContain('[Result "1-0"]');
  expect(http.calls).toHaveLength(1);
  expect(http.calls[0]?.url).not.toContain('wxyz');
  expect(http.calls[0]?.headers?.Accept).toBe('application/x-chess-pgn');
});
