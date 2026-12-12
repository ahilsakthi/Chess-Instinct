// R19.1: bounded selection from the CC0 Lichess puzzle export, followed by local Stockfish verification.
// This is a build tool. The APK ships only the selected JSON and makes no database download request.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { createZstdDecompress } from 'node:zlib';
import { makeSan } from 'chessops/san';
import { makeSquare, parseUci, makeUci } from 'chessops/util';
import { normalizeMove } from 'chessops/chess';
import { castlingSide } from 'chessops/chess';
import { kingCastlesTo } from 'chessops';
import { parseCsvLine } from './lib/csv.ts';
import { normalizeFen, playLine, positionFromFen, lineCp, winProb } from './lib/chess.ts';
import { engineFingerprint, loadNodeEngine } from './lib/engine.ts';
import type { PracticeDefinition, PracticeTheme } from '../app/src/domain/practice.ts';

const SOURCE = 'https://database.lichess.org/lichess_db_puzzle.csv.zst';
const THEMES: PracticeTheme[] = ['fork', 'pin', 'skewer', 'mateIn1', 'mateIn2', 'backRankMate', 'discoveredAttack'];
const CACHE = 'tmp/pdfs/beginner-candidates.json';
const OUTPUT = 'content/learn/practice.json';
const TARGET = 100;
const DEPTH = 14;
interface Candidate { id: string; theme: PracticeTheme; fen: string; rating: number; moves: string[]; tags: string[]; sourceGame: string }

function canonical(fen: string, uci: string): string {
  const m = parseUci(uci);
  if (!m) throw new Error('Invalid solution move');
  return makeUci(normalizeMove(positionFromFen(fen), m));
}

async function collect(): Promise<Candidate[]> {
  if (existsSync(CACHE)) return JSON.parse(readFileSync(CACHE, 'utf8')) as Candidate[];
  const abort = new AbortController();
  const native = process.env.BEGINNER_PYTHON && process.env.BEGINNER_ZSTD_DLL
    ? spawn(process.env.BEGINNER_PYTHON, ['-u', 'tools/stream_puzzle_csv.py', process.env.BEGINNER_ZSTD_DLL], { stdio: ['ignore', 'pipe', 'inherit'] }) : null;
  let input: Readable, decoder: Readable;
  if (native) { input = native.stdout!; decoder = input; }
  else {
    const response = await fetch(SOURCE, { signal: abort.signal });
    if (!response.ok || !response.body) throw new Error(`Puzzle source returned HTTP ${response.status}`);
    input = Readable.fromWeb(response.body as never);
    const zstd = createZstdDecompress();
    input.on('error', (error) => { if (!abort.signal.aborted) zstd.destroy(error); });
    decoder = input.pipe(zstd);
  }
  const lines = createInterface({ input: decoder, crlfDelay: Infinity });
  const counts = Object.fromEntries(THEMES.map((theme) => [theme, 0])) as Record<PracticeTheme, number>;
  const keys = new Set<string>();
  const candidates: Candidate[] = [];
  let scanned = 0;
  try {
    for await (const line of lines) {
      if (line.startsWith('PuzzleId,')) continue;
      scanned++;
      const row = parseCsvLine(line);
      if (process.argv.includes('--probe')) {
        process.stdout.write(JSON.stringify({ scanned, fields: row.length, rating: row[3], themes: row[7], setup: playLine(row[1] ?? '', (row[2] ?? '').split(' ').slice(0, 1)) }) + '\n');
        if (scanned >= 3) break;
        continue;
      }
      const rating = Number(row[3]), deviation = Number(row[4]), popularity = Number(row[5]), plays = Number(row[6]);
      // Retain established source ratings; never invent rating labels for authored duplicates.
      if (rating < 400 || rating > 2400 || deviation > 100 || popularity < 80 || plays < 100) continue;
      const tags = (row[7] ?? '').split(' '), rawMoves = (row[2] ?? '').split(' ');
      if (rawMoves.length < 2 || rawMoves.length > 10) continue;
      const theme = THEMES.filter((t) => tags.includes(t) && counts[t] < 220)
        .sort((a, b) => counts[a] - counts[b] || THEMES.indexOf(a) - THEMES.indexOf(b))[0];
      if (!theme) continue;
      try {
        const setup = playLine(row[1]!, [rawMoves[0]!]);
        if (!setup.ok) continue;
        const fen = setup.finalFen, key = normalizeFen(fen), solution = playLine(fen, rawMoves.slice(1));
        if (keys.has(key) || !solution.ok) continue;
        if (theme === 'mateIn1' && rawMoves.length !== 2) continue;
        if (theme === 'mateIn2' && rawMoves.length !== 4) continue;
        keys.add(key); counts[theme]++;
        candidates.push({ id: `lichess-${row[0]}`, theme, fen, rating, moves: solution.steps.map((s) => s.uci), tags, sourceGame: row[8] ?? '' });
        if (candidates.length % 100 === 0) process.stdout.write(`Selected ${candidates.length}; scanned ${scanned}\n`);
        if (THEMES.every((t) => counts[t] >= 220)) break;
      } catch { /* A malformed source row is excluded; no partial puzzle is published. */ }
      if (scanned >= 1_000_000) break;
    }
  } finally {
    lines.close(); input.unpipe(); decoder.destroy(); abort.abort(); input.destroy(); native?.kill();
  }
  if (process.argv.includes('--probe')) { process.stdout.write(`Probe scanned ${scanned}\n`); return []; }
  if (THEMES.some((t) => counts[t] < TARGET)) throw new Error(`Insufficient distinct source puzzles after ${scanned} rows: ${JSON.stringify(counts)}`);
  mkdirSync('tmp/pdfs', { recursive: true });
  writeFileSync(CACHE, JSON.stringify(candidates));
  process.stdout.write(`Candidates ${JSON.stringify(counts)}\n`);
  return candidates;
}

async function main(): Promise<void> {
  const candidates = await collect();
  if (process.argv.includes('--collect') || process.argv.includes('--probe')) return;
  const engine = await loadNodeEngine(), fingerprint = engineFingerprint();
  const puzzles: PracticeDefinition[] = [];
  const existing = existsSync('tmp/pdfs/beginner-verified.json') ? JSON.parse(readFileSync('tmp/pdfs/beginner-verified.json', 'utf8')) as PracticeDefinition[] : [];
  try {
    for (const theme of THEMES) {
      const pool = candidates.filter((p) => p.theme === theme);
      // Interleave source rating bands so a fixed source ordering does not produce an all-hard bank.
      const sorted = Array.from({ length: 10 }, (_, band) => pool.filter((p) => Math.min(9, Math.floor((p.rating - 400) / 200)) === band));
      const ordered: Candidate[] = [];
      for (let n = 0; sorted.some((b) => b[n]); n++) for (const band of sorted) if (band[n]) ordered.push(band[n]!);
      let accepted = 0;
      for (const p of ordered) {
        if (accepted === TARGET) break;
        const cached = existing.find((x) => x.id === p.id && x.theme === theme && (x.verification as { engine?: string }).engine === fingerprint);
        if (cached) { puzzles.push(cached); accepted++; continue; }
        let fen = p.fen, verifiedPlayerPlies = 0, valid = true;
        for (let ply = 0; ply < p.moves.length; ply++) {
          const played = p.moves[ply]!;
          const continuation = playLine(fen, [played]);
          if (!continuation.ok) { valid = false; break; }
          if (ply % 2 === 0) {
            const result = await engine.analyse(fen, { depth: DEPTH, multiPv: 2 });
            const top = result.lines[0];
            if (!top?.moves[0]) { valid = false; break; }
            if (canonical(fen, top.moves[0]) !== canonical(fen, played)) {
              const after = positionFromFen(continuation.finalFen);
              if (!after.isCheckmate()) {
                const alternative = await engine.analyse(continuation.finalFen, { depth: DEPTH, multiPv: 1 });
                const line = alternative.lines[0];
                if (!line || (top.mate !== null && top.mate > 0) || winProb(lineCp(top)) - winProb(-lineCp(line)) >= 3) { valid = false; break; }
              }
            }
            verifiedPlayerPlies++;
          }
          fen = continuation.finalFen;
        }
        if (!valid) continue;
        const pos = positionFromFen(p.fen), first = parseUci(p.moves[0]!)!;
        if (!('from' in first)) continue;
        const piece = pos.board.get(first.from), san = makeSan(pos, normalizeMove(pos, first));
        const entry: PracticeDefinition = { id: p.id, theme, fen: p.fen, rating: p.rating, solutionUci: p.moves,
          hints: [`Look for a move with your ${piece?.role ?? 'piece'}.`, `Look at ${makeSquare(first.to)}.`, `Play ${san}.`],
          source: `Lichess CC0 puzzle ${p.id.slice(8)}; ${p.sourceGame}`,
          verification: { engine: fingerprint, depth: DEPTH, verifiedPlayerPlies, sourceThemes: p.tags, sourceRating: p.rating } };
        puzzles.push(entry); existing.push(entry); accepted++;
        writeFileSync('tmp/pdfs/beginner-verified.json', JSON.stringify(existing));
        if (accepted % 10 === 0) process.stdout.write(`${theme}: ${accepted}/${TARGET}\n`);
      }
      if (accepted !== TARGET) throw new Error(`Only ${accepted} verified ${theme} puzzles; bank was not published`);
    }
  } finally { await engine.quit(); }
  for (const puzzle of puzzles) {
    const position = positionFromFen(puzzle.fen), move = parseUci(puzzle.solutionUci[0]!)!;
    if (!('from' in move)) throw new Error(`Invalid move in ${puzzle.id}`);
    const piece = position.board.get(move.from)!.role;
    const castle = castlingSide(position, move);
    const destination = makeSquare(castle ? kingCastlesTo(position.turn, castle) : move.to);
    puzzle.hints = [`Look for a move with your ${piece}.`, `Look at ${destination}.`, `Move your ${piece} from ${makeSquare(move.from)} to ${destination}.`];
  }
  mkdirSync('content/learn', { recursive: true });
  const payload = { license: 'CC0-1.0', source: SOURCE, sourceDate: '2026-12-02', contentSha256: createHash('sha256').update(JSON.stringify(puzzles)).digest('hex'), puzzles };
  writeFileSync(OUTPUT, JSON.stringify(payload, null, 2) + '\n');
  process.stdout.write(`Published ${puzzles.length} verified puzzles: ${payload.contentSha256}\n`);
}

main().catch((error: unknown) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
