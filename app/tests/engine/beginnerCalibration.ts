// Local measured-game harness. Never bundled into the app; no network or human-rating claims.
import { writeFileSync } from 'node:fs';
import { EngineBridge } from '../../src/engine/engineBridge';
import { createNodeEngine } from '../../src/engine/nodeEngine';
import { BEGINNER_POLICIES, BOT_PRESETS, chooseBeginnerMove, estimateBotStrength } from '../../src/engine/beginnerOpponent';
import { applyUci } from '../../src/domain/featureExtractor';
import { evaluateDrawState, legalUcis, positionFromFen } from '../../src/domain/drawRules';
import { mulberry32 } from '../../src/domain/calibration';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const anchorLimits = { depth: 8, nodes: 25000, movetimeMs: 60, multiPv: 1 };
const beginners = BOT_PRESETS.filter((bot) => BEGINNER_POLICIES[bot.id]);
const bridge = new EngineBridge({ wasm: () => createNodeEngine(), options: { Hash: 16, Threads: 1 } });
const games: { botId: string; preset: number; botColor: string; seed: number; plies: number; result: 0 | 0.5 | 1 | null; reason: string; moves: string[] }[] = [];
const outputPath = 'Claude files/Audit remediation/bot-calibration.json';
function save(): void {
  writeFileSync(outputPath, JSON.stringify({ capturedAt: new Date().toISOString(), engine: 'Stockfish19 lite-single WASM',
    anchor: { uciElo: 1320, limits: anchorLimits, note: 'This exact short-search engine configuration is the anchor, not a measured human1320 rating.' },
    caveat: 'Two colour-swapped games per bot are an initial smoke measurement. Wide score intervals do not certify the displayed human Elo targets. Truncated games are excluded from score estimates.',
    games, estimates: beginners.map((bot) => ({ botId: bot.id, preset: bot.rating,
      measured: estimateBotStrength(1320, games.filter((g) => g.botId === bot.id && g.result !== null).map((g) => g.result as 0 | 0.5 | 1)) })) }, null, 2));
}
try {
  for (const [index, bot] of beginners.entries()) {
    for (const botWhite of [true, false]) {
      const seed = 17000 + index * 2 + Number(botWhite), rng = mulberry32(seed), moves: string[] = [], history = [START];
      let fen = START, result: 0 | 0.5 | 1 | null = null, reason = 'MOVE_LIMIT_UNFINISHED';
      for (let ply = 0; ply < 160; ply++) {
        const pos = positionFromFen(fen), botTurn = (pos.turn === 'white') === botWhite;
        if (pos.isCheckmate()) { result = botTurn ? 0 : 1; reason = 'CHECKMATE'; break; }
        const draw = evaluateDrawState(history);
        if (draw.automatic || draw.claimable.length) { result = 0.5; reason = draw.automatic ?? draw.claimable[0]!; break; }
        const decision = botTurn ? await chooseBeginnerMove({ engine: bridge, fen, botId: bot.id, rng })
          : await bridge.analyseWith(fen, anchorLimits, { UCI_LimitStrength: true, UCI_Elo: 1320, 'Skill Level': 20 });
        const uci = 'uci' in decision ? decision.uci : decision.bestMove ?? decision.lines[0]?.moves[0];
        if (!uci || !legalUcis(pos).includes(uci)) throw new Error(`Illegal calibration move for ${bot.id}: ${uci}`);
        moves.push(uci); fen = applyUci(fen, uci); history.push(fen);
      }
      const final = positionFromFen(fen);
      if (result === null && final.isCheckmate()) { result = ((final.turn === 'white') === botWhite) ? 0 : 1; reason = 'CHECKMATE'; }
      games.push({ botId: bot.id, preset: bot.rating, botColor: botWhite ? 'WHITE' : 'BLACK', seed, plies: moves.length, result, reason, moves });
      save();
      process.stdout.write(`${bot.id} ${botWhite ? 'White' : 'Black'}: ${result === null ? 'unfinished' : result} in ${moves.length} plies (${reason})\n`);
    }
  }
} finally { await bridge.quit(); }
