import { LichessQueue, RATE_LIMIT_PAUSE_MS } from '../../src/lichess/queue';
import { LichessTimeoutError, OfflineError, RateLimitedError } from '../../src/lichess/common';
import type { HttpResponse } from '../../src/shared/platform';
import { FakeClock, MockHttp, ToggleConnectivity, deferred, flush, json } from './helpers';

function setup(opts: { connectivity?: ToggleConnectivity } = {}) {
  const clock = new FakeClock();
  const http = new MockHttp();
  const queue = new LichessQueue({ http, time: clock, scheduler: clock, connectivity: opts.connectivity });
  return { clock, http, queue };
}

describe('LichessQueue (FR-LICH-06)', () => {
  test('two concurrent requests are serialised: never more than one in flight', async () => {
    const { http, queue } = setup();
    const gates = [deferred<HttpResponse>(), deferred<HttpResponse>()];
    let n = 0;
    http.on('https://lichess.org/', () => gates[n++]!.promise);
    const a = queue.send({ method: 'GET', url: 'https://lichess.org/a' });
    const b = queue.send({ method: 'GET', url: 'https://lichess.org/b' });
    await flush();
    expect(http.calls.map((c) => c.url)).toEqual(['https://lichess.org/a']);
    expect(queue.state.inFlight).toBe(true);
    expect(queue.state.pending).toBe(1);
    gates[0]!.resolve(json(200, { a: 1 }));
    expect((await a).status).toBe(200);
    await flush();
    expect(http.calls.map((c) => c.url)).toEqual(['https://lichess.org/a', 'https://lichess.org/b']);
    gates[1]!.resolve(json(200, { b: 1 }));
    expect((await b).status).toBe(200);
    expect(http.maxInFlight).toBe(1);
  });

  test('INTERACTIVE jumps ahead of queued BACKGROUND requests', async () => {
    const { http, queue } = setup();
    const first = deferred<HttpResponse>();
    http.on('https://lichess.org/first', () => first.promise);
    http.on('https://lichess.org/', json(200, {}));
    const p1 = queue.send({ method: 'GET', url: 'https://lichess.org/first' });
    const bg1 = queue.send({ method: 'GET', url: 'https://lichess.org/bg1' });
    const bg2 = queue.send({ method: 'GET', url: 'https://lichess.org/bg2' });
    const ia = queue.trySend({ method: 'GET', url: 'https://lichess.org/interactive' });
    await flush();
    first.resolve(json(200, {}));
    await Promise.all([p1, bg1, bg2, ia]);
    expect(http.calls.map((c) => c.url.replace('https://lichess.org/', ''))).toEqual(['first', 'interactive', 'bg1', 'bg2']);
  });

  test('checks challenge eligibility after a request waits for its slot', async () => {
    const { http, queue } = setup();
    const first = deferred<HttpResponse>();
    http.on('https://lichess.org/first', () => first.promise);
    http.on('https://lichess.org/', json(200, {}));
    const waiting = queue.send({ method: 'GET', url: 'https://lichess.org/first' });
    let updateRequired = false;
    const challenge = queue.send({ method: 'POST', url: 'https://lichess.org/api/challenge/example' }, {
      priority: 'INTERACTIVE', beforeDispatch: () => { if (updateRequired) throw new Error('Update required'); },
    });
    const cancelled = expect(challenge).rejects.toThrow('Update required');
    updateRequired = true;
    first.resolve(json(200, {}));
    await Promise.all([waiting, cancelled]);
    expect(http.calls.map((c) => c.method)).toEqual(['GET']);
    expect(await queue.send({ method: 'GET', url: 'https://lichess.org/after' })).toMatchObject({ status: 200 });
  });

  test('HTTP 429 pauses the whole queue for at least 60 s, then backs off exponentially', async () => {
    const { clock, http, queue } = setup();
    let limited = 2;
    http.on('https://lichess.org/', () => (limited-- > 0 ? json(429, {}) : json(200, { ok: true })));
    const t0 = clock.nowMs();
    const p = queue.send({ method: 'GET', url: 'https://lichess.org/x' });
    const other = queue.send({ method: 'GET', url: 'https://lichess.org/y' });
    await flush();
    expect(http.calls).toHaveLength(1);
    expect(queue.state.pausedUntilMs).toBe(t0 + RATE_LIMIT_PAUSE_MS);
    // Nothing is sent during the pause, and interactive callers get null instantly.
    expect(await queue.trySend({ method: 'GET', url: 'https://lichess.org/tb' })).toBeNull();
    await clock.advance(59_999);
    expect(http.calls).toHaveLength(1);
    await clock.advance(1);
    expect(http.calls).toHaveLength(2); // retry of x → 429 again
    expect(queue.state.pausedUntilMs).toBe(clock.nowMs() + 2 * RATE_LIMIT_PAUSE_MS);
    await clock.advance(119_999);
    expect(http.calls).toHaveLength(2);
    await clock.advance(1);
    expect((await p).status).toBe(200);
    expect((await other).status).toBe(200);
    expect(http.calls.map((c) => c.url)).toEqual(['https://lichess.org/x', 'https://lichess.org/x', 'https://lichess.org/x', 'https://lichess.org/y']);
    expect(queue.state.consecutive429).toBe(0);
  });

  test('BACKGROUND gives up with RateLimitedError after max retries', async () => {
    const clock = new FakeClock();
    const http = new MockHttp().on('https://lichess.org/', json(429, {}));
    const queue = new LichessQueue({ http, time: clock, scheduler: clock, max429Retries: 1 });
    const p = queue.send({ method: 'GET', url: 'https://lichess.org/x' });
    const caught = p.catch((e: unknown) => e);
    await clock.advance(60_000);
    expect(await caught).toBeInstanceOf(RateLimitedError);
  });

  test('offline: background rejects OfflineError, interactive resolves null, nothing is sent', async () => {
    const conn = new ToggleConnectivity();
    conn.online = false;
    const { http, queue } = setup({ connectivity: conn });
    http.on('https://lichess.org/', json(200, {}));
    await expect(queue.send({ method: 'GET', url: 'https://lichess.org/a' })).rejects.toBeInstanceOf(OfflineError);
    expect(await queue.trySend({ method: 'GET', url: 'https://lichess.org/b' })).toBeNull();
    expect(http.calls).toHaveLength(0);
    expect(queue.state.offline).toBe(true);
    conn.online = true;
    expect((await queue.send({ method: 'GET', url: 'https://lichess.org/c' })).status).toBe(200);
    expect(queue.state.offline).toBe(false);
  });

  test('per-request timeout: send rejects, trySend resolves null, slot is held until the call settles (single flight)', async () => {
    const { clock, http, queue } = setup();
    const slow = deferred<HttpResponse>();
    http.on('https://lichess.org/slow', () => slow.promise);
    http.on('https://lichess.org/', json(200, {}));
    const p = queue.send({ method: 'GET', url: 'https://lichess.org/slow' }, { timeoutMs: 1000 });
    const caught = p.catch((e: unknown) => e);
    const next = queue.trySend({ method: 'GET', url: 'https://lichess.org/next' }, { timeoutMs: 500 });
    await clock.advance(500);
    expect(await next).toBeNull(); // interactive deadline counts time waiting in the queue
    await clock.advance(500);
    expect(await caught).toBeInstanceOf(LichessTimeoutError);
    const after = queue.send({ method: 'GET', url: 'https://lichess.org/after' });
    await flush();
    expect(http.calls.map((c) => c.url)).toEqual(['https://lichess.org/slow']); // still waiting for slow to settle
    slow.resolve(json(200, {}));
    expect((await after).status).toBe(200);
    expect(http.maxInFlight).toBe(1);
    expect(http.calls.map((c) => c.url)).not.toContain('https://lichess.org/next'); // expired request never sent
  });
});
