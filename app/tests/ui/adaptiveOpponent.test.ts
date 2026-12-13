import { APEX_FROM_OFFSET, HISTORY_GAMES, MASTER_FROM_OFFSET, MAX_OFFSET, MIN_OFFSET, START_OFFSET, nextOffset, offsetFromOutcomes, opponentFor, opponentForTarget, outcomeOf, outcomesFromGames, type GameOutcome } from '../../src/domain/adaptiveOpponent';

const W: GameOutcome = 'WIN'; const D: GameOutcome = 'DRAW'; const L: GameOutcome = 'LOSS';

describe('adaptive opponent rule (approved learning range)', () => {
  it('starts 150 points above the player on a capped ladder profile', () => {
    expect(START_OFFSET).toBe(150);
    const o = opponentFor(1608, START_OFFSET);
    expect(o.profile).toBe('LADDER_SPARRING_HUMANLIKE');
    expect(o.strengthCap).toBe(1758);
    expect(o.approxElo).toBe(1758);
    for (const rating of [1600, 1800, 2000]) expect(opponentFor(rating, START_OFFSET).strengthCap).toBe(rating + 150);
  });

  it('moves fifty points after a win or loss and twenty after a draw', () => {
    expect(nextOffset(500, 'WIN')).toBe(550);
    expect(nextOffset(500, 'LOSS')).toBe(450);
    expect(nextOffset(500, 'DRAW')).toBe(520);
    expect(nextOffset(500, 'WIN') - 500).toBe(500 - nextOffset(500, 'LOSS'));
  });

  it('is clamped at an equal opponent and the maximum challenge', () => {
    expect(MIN_OFFSET).toBe(0);
    expect(offsetFromOutcomes(Array(30).fill(L))).toBe(MIN_OFFSET);
    expect(offsetFromOutcomes(Array(30).fill(W))).toBe(MAX_OFFSET);
    const floor = opponentFor(1600, MIN_OFFSET);
    expect(floor.profile).toBe('LADDER_SPARRING_HUMANLIKE');
    expect(floor.approxElo).toBe(1600);
  });

  it('reaches uncapped profiles only after sustained wins', () => {
    const profiles: string[] = [];
    let off = START_OFFSET;
    for (let i = 0; i < 19; i++) { profiles.push(opponentFor(1600, off).profile); off = nextOffset(off, 'WIN'); }
    expect(profiles[0]).toBe('LADDER_SPARRING_HUMANLIKE');
    expect(profiles[11]).toBe('LADDER_CLUB_PLUS');
    expect(profiles[12]).toBe('LADDER_MASTER');
    expect(profiles[17]).toBe('LADDER_HARD_APEX');
    expect(opponentFor(1600, MAX_OFFSET).strengthCap).toBeUndefined();
    expect(opponentFor(1600, MASTER_FROM_OFFSET).profile).toBe('LADDER_CLUB_PLUS');
    expect(opponentFor(1600, MASTER_FROM_OFFSET + 1).profile).toBe('LADDER_MASTER');
    expect(opponentFor(1600, APEX_FROM_OFFSET + 1).profile).toBe('LADDER_HARD_APEX');
  });

  it('the target never falls below the player or drops while moving up the ladder', () => {
    for (const rating of [1600, 1700, 1800, 1900, 2000]) {
      let prev = 0;
      for (let off = MIN_OFFSET; off <= MAX_OFFSET; off += 25) {
        const o = opponentFor(rating, off);
        expect(o.approxElo).toBeGreaterThanOrEqual(rating);
        expect(o.approxElo).toBeGreaterThanOrEqual(prev);
        prev = o.approxElo;
        if (o.profile === 'LADDER_CLUB_PLUS' || o.profile === 'LADDER_SPARRING_HUMANLIKE') expect(o.strengthCap).toBe(rating + off);
        else expect(o.strengthCap).toBeUndefined(); // Master / Apex are not Elo-limited, so no fake cap is stored
      }
    }
  });

  it('a very high rating is played unlimited instead of asking for an impossible UCI_Elo above 3190', () => {
    const o = opponentFor(3000, START_OFFSET);
    expect(o.profile).toBe('LADDER_HARD_APEX');
    expect(o.strengthCap).toBeUndefined();
  });

  it('edge cases: NaN/undefined/absurd rating or offset, no games, all draws', () => {
    const bad = [Number.NaN, undefined as unknown as number, Infinity, -Infinity];
    for (const r of bad) {
      const o = opponentFor(r, START_OFFSET);
      expect(Number.isFinite(o.strengthCap)).toBe(true);
      expect(o.strengthCap).toBe(1608 + 150);
    }
    expect(opponentFor(-50, START_OFFSET).strengthCap).toBe(400 + 150);
    for (const off of [Number.NaN, undefined as unknown as number]) expect(opponentFor(1600, off).offset).toBe(START_OFFSET);
    expect(nextOffset(Number.NaN, 'WIN')).toBe(200);
    expect(nextOffset(500, 'BOGUS' as unknown as GameOutcome)).toBe(500);
    expect(offsetFromOutcomes([])).toBe(START_OFFSET);
    expect(offsetFromOutcomes(Array(30).fill(D))).toBe(550);
    expect(opponentFor(1600, offsetFromOutcomes(Array(30).fill(D))).profile).toBe('LADDER_CLUB_PLUS');
  });

  it('only the latest games count and the result is deterministic', () => {
    const old = Array(HISTORY_GAMES).fill(W);
    expect(offsetFromOutcomes([...old, ...Array(HISTORY_GAMES).fill(L)])).toBe(MIN_OFFSET);
    expect(offsetFromOutcomes([W, L, D])).toBe(offsetFromOutcomes([W, L, D]));
    expect(offsetFromOutcomes([])).toBe(START_OFFSET);
  });

  it('outcomeOf reads the result from the player side', () => {
    expect(outcomeOf({ result: '1-0', playerColor: 'WHITE' })).toBe('WIN');
    expect(outcomeOf({ result: '1-0', playerColor: 'BLACK' })).toBe('LOSS');
    expect(outcomeOf({ result: '1/2-1/2', playerColor: 'BLACK' })).toBe('DRAW');
    expect(outcomeOf({ result: '*', playerColor: 'WHITE' })).toBeNull();
  });

  it('only finished standard ladder games count (not calibration, special modes or unfinished games), oldest first', () => {
    const g = (over: Partial<Parameters<typeof outcomesFromGames>[0][number]>) => ({ mode: 'SPARRING', engineProfile: 'LADDER_CLUB_PLUS', status: 'COMPLETED', result: '1-0', playerColor: 'WHITE' as const, startedAt: '2026-01-02', ...over });
    const out = outcomesFromGames([
      g({ startedAt: '2026-01-03', result: '0-1' }), g({ startedAt: '2026-01-01' }), g({ mode: 'CALIBRATION' }), g({ mode: 'SWINDLE' }),
      g({ status: 'ACTIVE', result: '*' }), g({ mode: null, engineProfile: 'LADDER_CLUB_PLUS' }), g({ engineProfile: 'BOA' }),
    ]);
    expect(out).toEqual(['WIN', 'LOSS']);
  });

  it('only imported games (no in-app ladder games) means the starting opponent', () => {
    const imp = { mode: null, engineProfile: 'HUMAN_OPPONENT', status: 'COMPLETED', result: '1-0', playerColor: 'WHITE' as const, startedAt: '2026-01-01' };
    const out = outcomesFromGames([imp, { ...imp, startedAt: '2026-01-02', result: '0-1' }]);
    expect(out).toEqual([]);
    expect(offsetFromOutcomes(out)).toBe(START_OFFSET);
  });
});

describe('an opponent rating the player picks himself', () => {
  it('plays at exactly that strength, with no automatic floor above the player', () => {
    const o = opponentForTarget(1608, 1000);
    expect(o.strengthCap).toBe(1000);
    expect(o.approxElo).toBe(1000);
    expect(o.profile).toBe('LADDER_CLUB_PLUS');
    // Far below the player's own rating: still exactly what was asked for, not the +300 floor Auto would apply.
    expect(opponentForTarget(2200, 900).strengthCap).toBe(900);
  });

  it('rounds, clamps and survives nonsense input', () => {
    expect(opponentForTarget(1608, 1234.6).strengthCap).toBe(1235);
    expect(opponentForTarget(1608, 100).strengthCap).toBe(400);
    expect(opponentForTarget(1608, 3100).strengthCap).toBe(3100);
    expect(opponentForTarget(1608, 9999).strengthCap).toBe(3190);
    expect(opponentForTarget(1608, Number.NaN).strengthCap).toBe(1608);
  });

  it('Auto keeps its floor, so the two paths cannot be confused', () => {
    expect(opponentFor(1608, MIN_OFFSET).strengthCap).toBe(1608);
    expect(opponentForTarget(1608, 1000).strengthCap).toBe(1000);
  });
});
