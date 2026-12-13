import { describe, expect, it } from 'vitest';
import { chooseBeginnerMove, BEGINNER_POLICIES, BOT_PRESETS, estimateBotStrength } from '../../src/engine/beginnerOpponent';
import { StubEngine, StubUci, line } from './helpers';
import { EngineBridge } from '../../src/engine/engineBridge';
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { legalUcis, positionFromFen } from '../../src/domain/drawRules';
import { Orchestrator } from '../../src/engine/orchestrator';
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

describe('R21.5 genuinely different beginner opponent policies', () => {
  it('dispatches only an explicit casual bot through the beginner policy', async () => {
    const eng = new StubEngine(() => [line('e2e4', 80, 1), line('h2h3', -250, 2)]);
    const o = new Orchestrator({ engine: eng, rng: () => 0.99 });
    expect((await o.chooseMove({ fen: START, profile: 'LADDER_SPARRING_HUMANLIKE', mode: 'COACHING', history: [START], casualBotId: 'pip', strengthCap: 400 })).uci).toBe('h2h3');
    expect((await o.chooseMove({ fen: START, profile: 'LADDER_SPARRING_HUMANLIKE', mode: 'SPARRING', history: [START], strengthCap: 400 })).uci).toBe('e2e4');
  });
  it('uses a bounded error policy below the UCI_Elo minimum, not the same1320 cap for every bot', async () => {
    const eng = new StubEngine(() => [line('e2e4', 80, 1), line('d2d4', 60, 2), line('h2h3', -250, 3)]);
    expect((await chooseBeginnerMove({ engine: eng, fen: START, botId: 'pip', rng: () => 0.99 })).uci).toBe('h2h3');
    expect((await chooseBeginnerMove({ engine: eng, fen: START, botId: 'sage', rng: () => 0 })).uci).toBe('e2e4');
    expect(eng.calls[0]!.options.UCI_LimitStrength).toBe(false);
    expect(eng.calls[0]!.options.UCI_Elo).toBeUndefined();
    expect(BOT_PRESETS.filter((b) => BEGINNER_POLICIES[b.id]).map((b) => b.rating)).toEqual([400, 600, 800, 1000, 1200, 1600]);
    expect(BEGINNER_POLICIES.pip!.maxLossCp).toBeGreaterThan(BEGINNER_POLICIES.sage!.maxLossCp);
  });
  it('preserves Stockfish actual weakened bestmove instead of replacing it with full-strength PV1', async () => {
    const eng = new StubEngine(() => ({ lines: [line('e2e4', 80, 1), line('h2h3', -50, 2)], bestMove: 'h2h3' }));
    expect((await chooseBeginnerMove({ engine: eng, fen: START, botId: 'pip', rng: () => 0 })).uci).toBe('h2h3');
  });
  it('consumes one random sample for each decision so seeded calibration is reproducible', async () => {
    let calls = 0;
    const eng = new StubEngine(() => [line('e2e4', 80, 1), line('h2h3', -250, 2)]);
    await chooseBeginnerMove({ engine: eng, fen: START, botId: 'pip', rng: () => { calls++; return 0.99; } });
    expect(calls).toBe(2);
  });
  it('takes an available mate in one even when the weak-policy random roll asks for an error', async () => {
    const eng = new StubEngine(() => []), fen = '7k/5Q2/6K1/8/8/8/8/8 w - - 0 1';
    const m = await chooseBeginnerMove({ engine: eng, fen, botId: 'pip', rng: () => 0.99 });
    expect(legalUcis(positionFromFen(fen))).toContain(m.uci);
    expect(eng.calls).toHaveLength(0);
  });
  it('does not choose an evaluated error that permits an immediate mate when a safe move exists', async () => {
    const fen = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR w KQkq - 0 2';
    const eng = new StubEngine(() => [line('e2e4', 0, 1), line('h2h3', -300, 2)]);
    expect((await chooseBeginnerMove({ engine: eng, fen, botId: 'pip', rng: () => 0.99 })).uci).not.toBe('h2h3');
  });
  it('refuses unknown bot IDs and reports strength uncertainty rather than claiming a tested exact rating', async () => {
    const eng = new StubEngine(() => []);
    await expect(chooseBeginnerMove({ engine: eng, fen: START, botId: 'unknown', rng: () => 0 })).rejects.toThrow(/bot/i);
    expect(estimateBotStrength(1320, [])).toBeNull();
    const r = estimateBotStrength(1320, [0, 0.5, 1, 0.5])!;
    expect(r.estimate).toBe(1320); expect(r.lower).toBeLessThan(1320); expect(r.upper).toBeGreaterThan(1320);
  });
  it.each([
    ['r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1', 'e1g1'],
    ['4k3/P7/8/8/8/8/8/4K3 w - - 0 1', 'a7a8n'],
    ['4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2', 'e5d6'],
  ] as const)('keeps special moves legal during the bot reply scan at %s', async (fen, uci) => {
    const engine = new StubEngine(() => [line(uci, 0, 1)]);
    const move = await chooseBeginnerMove({engine, fen, botId:'pip', rng:() => 0});
    expect(move.uci).toBe(uci);
    expect(engine.calls[0]?.fen).toBe(fen);
  });
});

describe('higher practice strengths', () => {
  it.each([1800, 2000, 2200, 2400, 2600, 2800, 3000, 3190])('uses the actual limited bestmove at %i', async (rating) => {
    const botId = 'elo' + rating;
    expect(BOT_PRESETS.find((bot) => bot.id === botId)).toMatchObject({ rating, unlockLevel: 1 });
    const engine = new StubEngine(() => ({ lines: [line('e2e4', 80, 1)], bestMove: 'd2d4' }));
    const result = await chooseBeginnerMove({ engine, botId, fen: START, remainingMs: 3000 });
    expect(result.uci).toBe('d2d4');
    expect(engine.calls[0]).toMatchObject({
      options: { UCI_Elo: rating, UCI_LimitStrength: true, 'Skill Level': 20 },
      limits: { multiPv: 1, movetimeMs: 100 },
    });
  });
  it('plays Max uncapped at full skill with a bounded response time and no artificial error', async () => {
    const engine = new StubEngine(() => [line('d2d4', 80, 1)]);
    const decision = await chooseBeginnerMove({ engine, botId: 'max', fen: START });
    expect(decision).toMatchObject({ uci: 'd2d4', impl: 'STOCKFISH_WASM' });
    expect(engine.calls[0]!.options).toEqual({ UCI_LimitStrength: false, 'Skill Level': 20 });
    expect(engine.calls[0]!.limits).toEqual({ multiPv: 1, movetimeMs: 1000 });
  });
  it('restores strength after limited and beginner play before queued analysis', async () => {
    const low = new StubUci('STOCKFISH_WASM');
    const engine = new EngineBridge({ wasm: async () => low });
    for (const botId of ['pip', 'elo2800', 'max']) {
      await chooseBeginnerMove({ engine, botId, fen: START });
      await engine.analyse(START, { depth: 1 });
      expect(Object.fromEntries(low.options)).toMatchObject({ UCI_LimitStrength: false, 'Skill Level': 20 });
    }
  });
  it('does not return an illegal move after a timed out search', async () => {
    const engine = new StubEngine(() => ({ lines: [], bestMove: 'a1a8' }));
    await expect(chooseBeginnerMove({ engine, botId: 'max', fen: START })).rejects.toThrow(/legal move/);
  });
  it('restores prior settings on a failed temporary search before the queued search', async () => {
    const low = new StubUci('STOCKFISH_WASM');
    low.failOnAnalyse = [1, 2];
    const previous = { UCI_LimitStrength: true, UCI_Elo: 1850, 'Skill Level': 17 };
    const engine = new EngineBridge({ wasm: async () => low, options: previous });
    const turn = chooseBeginnerMove({ engine, botId: 'elo3000', fen: START });
    const next = engine.analyseWith(START, { depth: 1 }, {});
    await expect(turn).rejects.toThrow(/crashed/);
    await next;
    expect(Object.fromEntries(low.options)).toEqual(previous);
  });
  it('plays legal moves with real Stockfish from beginner through Max', async () => {
    const engine = new EngineBridge({ wasm: () => createNodeEngine() });
    try {
      for (const botId of ['pip', 'elo1800', 'elo3190', 'max']) {
        const result = await chooseBeginnerMove({ engine, botId, fen: START, remainingMs: 6000 });
        expect(legalUcis(positionFromFen(START))).toContain(result.uci);
      }
    } finally {
      await engine.quit();
    }
  }, 60000);
});
