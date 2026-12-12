import { LichessHttpError, withQuery } from './common';
import type { LichessQueue } from './queue';

/** Resolve only a canonical public game identifier, never a caller-provided download location. */
export function lichessGameId(input: string): string {
  const value = input.trim();
  const invalid = () => new Error('Paste a Lichess game link, such as https://lichess.org/abcd1234.');
  if (/[\u0000-\u0020\\]/.test(value) || /%2e|%2f|%5c|(?:^|\/)\.{1,2}(?:\/|$)/i.test(value)) throw invalid();
  let url: URL; try { url = new URL(value); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || url.hostname !== 'lichess.org' || url.port || url.username || url.password) throw invalid();
  const match = /^\/([A-Za-z0-9]{8})(?:[A-Za-z0-9]{4})?(?:\/(?:white|black))?\/?$/.exec(url.pathname);
  if (!match) throw invalid();
  return match[1]!;
}

/** Lichess gamePgn endpoint; all finished-game validation remains in the shared PGN importer. */
export async function fetchGamePgn(queue: LichessQueue, input: string): Promise<string> {
  const id = lichessGameId(input);
  const url = withQuery(`https://lichess.org/game/export/${id}`, { clocks: true, evals: false, opening: true });
  const response = await queue.send({ method: 'GET',url,headers: { Accept: 'application/x-chess-pgn' },timeoutMs: 15000 }, { priority: 'INTERACTIVE',timeoutMs: 15000 });
  if (response.status !== 200) throw new LichessHttpError(response.status, '/game/export');
  if (response.body.length > 200000 || new TextEncoder().encode(response.body).byteLength > 200000) throw new Error('This game file is too large. Download and import a smaller PGN file.');
  if (!response.body.trimStart().startsWith('[')) throw new Error('Lichess did not return a game file. Check the link and try again.');
  return response.body;
}
