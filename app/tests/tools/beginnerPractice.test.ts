import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizeFen, playLine } from '../../../tools/lib/chess';

const path = fileURLToPath(new URL('../../../content/learn/practice.json', import.meta.url));
interface Entry { id: string; theme: string; fen: string; rating: number; solutionUci: string[]; hints: string[]; source: string; verification: { engine: string; depth: number; verifiedPlayerPlies: number } }

it('ships 100 genuinely distinct, legal, engine-verified puzzles per required beginner theme (R19.1)', () => {
  expect(existsSync(path), 'The complete offline practice bank must ship in the APK').toBe(true);
  const bank = JSON.parse(readFileSync(path, 'utf8')) as { license: string; puzzles: Entry[] };
  expect(bank.license).toBe('CC0-1.0');
  const themes = ['fork', 'pin', 'skewer', 'mateIn1', 'mateIn2', 'backRankMate', 'discoveredAttack'];
  expect(bank.puzzles).toHaveLength(700);
  expect(new Set(bank.puzzles.map((p) => p.id)).size).toBe(700);
  expect(new Set(bank.puzzles.map((p) => normalizeFen(p.fen))).size).toBe(700);
  for (const theme of themes) expect(bank.puzzles.filter((p) => p.theme === theme)).toHaveLength(100);
  for (const p of bank.puzzles) {
    expect(playLine(p.fen, p.solutionUci).ok, p.id).toBe(true);
    expect(p.hints).toHaveLength(3);
    expect(p.hints.every((h) => h.trim().length > 0)).toBe(true);
    expect(p.source).toContain('Lichess');
    expect(p.verification.engine).toContain('stockfish.js');
    expect(p.verification.depth).toBeGreaterThanOrEqual(14);
    expect(p.verification.verifiedPlayerPlies).toBe(Math.ceil(p.solutionUci.length / 2));
    expect(Number.isFinite(p.rating)).toBe(true);
  }
});
