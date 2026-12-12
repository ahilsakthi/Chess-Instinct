// In-memory demo implementation of AppServices so the UI runs standalone (no DB, no engine, no network).
// The integrator replaces this with the real services. Demo "engine" = random legal moves (captures first).
// Demo coaching text is a fixed placeholder template — never generated text (D-02).
import type { AutopsyOutput, ClaimableDraw } from '../shared/ports';
import { APP_NAME } from '../shared/branding';
import { GRADUATION_SOLVES, nextIntervalDays } from '../domain/journal';
import { DEFAULT_SETTINGS, HOUR_MS, isWoodpeckerCooldownHours } from '../domain/calibration';
import { opponentThreats } from '../domain/opponentThreats';
import { buildPdf, type PdfBlock } from '../services/pdfWriter';
import type { ClockState, Color, DeviceBudgets, PvLine, WoodpeckerCycleSummary } from '../shared/types';
import {
  START_FEN, applyUci, isGameOver, legalUciMoves, pieceCount, turnOf, uciLineToSan,
} from './chess';
import { exportFile, type ExportResult } from '../platform/backupShare';
import { BRIDGE_CAP_PLIES } from '../services/gameService';
import type {
  AppServices, AppSettings, ArsenalSummary, CalibrationStatus, CoachingPause, CreateGameOptions, Day30Pending, EndgamePosition,
  ExplanationReport, FileExportOutcome, GameSummary, JournalItem, LichessStatus, LiveGameView, MiddlegameExercise, MoveView, NoveltyJobStatus,
  Puzzle, PuzzlePackProgress, ReviewView, SrsCard, TodayPlan, Tournament, WarRoomData, WoodpeckerState,
} from './services';

interface StoredMove extends MoveView { id: string; fenBefore: string; fenAfter: string; clockRemainingMs: number; reflection?: string }
interface StoredGame {
  view: LiveGameView;
  moves: StoredMove[];
  fens: string[];
  startedAt: string;
  completedAt?: string;
  coaching: Map<string, CoachingPause>;
  interruptions: { pausedAt: string; resumedAt?: string; reason: string }[];
}

export interface DemoOptions {
  now?: () => number;
  online?: () => boolean;
  /** Flag every Nth player move in COACHING mode (demo only). */
  coachingEvery?: number;
  /** Native file hand-off (default: platform/backupShare.exportFile, a browser download off-device). Tests inject their own. */
  exportFile?: (bytes: Uint8Array, fileName: string, opts?: { via?: 'saveAs' | 'share'; mimeType?: string }) => Promise<ExportResult>;
  /** Day-30 KPI proposals waiting for acceptance (demo/tests). */
  day30Pending?: Day30Pending | null;
  /** Initial state of the first-run puzzle import (demo/tests). */
  puzzlePack?: PuzzlePackProgress;
}

const iso = (ms: number) => new Date(ms).toISOString();
const posKey = (fen: string) => fen.split(' ').slice(0, 4).join(' ');
const DAY = 86_400_000;

function demoAutopsy(fenBefore: string, playedUci: string, replyLine: string[], tier: 'INACCURACY' | 'MISTAKE' | 'BLUNDER', bestUci?: string): AutopsyOutput {
  const legal = legalUciMoves(fenBefore).filter((u) => u !== playedUci);
  // Demo fixture only: the real coach takes the best move from the engine's line. With no engine here, a fixture that
  // knows the right move names it, so the demo never shows a "better move" that the position contradicts.
  const best = bestUci && legal.includes(bestUci) ? bestUci : legal[0] ?? playedUci;
  const playedSan = uciLineToSan(fenBefore, [playedUci])[0] ?? playedUci;
  const bestSan = uciLineToSan(fenBefore, [best])[0] ?? best;
  const after = applyUci(fenBefore, playedUci)?.fen ?? fenBefore;
  const refSan = uciLineToSan(after, replyLine);
  return {
    factSheet: {
      error_tier: tier, win_prob_drop: tier === 'BLUNDER' ? 24 : tier === 'MISTAKE' ? 14 : 8,
      played_move_san: playedSan, best_move_san: bestSan, is_near_equal: false, alternative_moves_san: [],
      tactical_motifs_allowed: ['HANGING_PIECE'], positional_laws_broken: ['KING_SHELTER_WEAKENED'],
      opponent_threat_before_move: null, refutation_line_san: refSan, best_line_san: [bestSan],
      board_arrows: [
        ...(replyLine[0] ? [{ orig: replyLine[0].slice(0, 2), dest: replyLine[0].slice(2, 4), brush: 'red' as const }] : []),
        { orig: best.slice(0, 2), dest: best.slice(2, 4), brush: 'green' as const },
      ],
      highlighted_squares: [], phase: 'OPENING',
    },
    rendered: {
      layer1_tactical_refutation: `${playedSan} leaves a hanging piece. After ${refSan.slice(0, 2).join(' ') || 'the reply'}, you lose material.`,
      layer2_positional_cause: 'The move weakens king safety: fewer defenders stay near your king.',
      layer3_missed_prophylaxis: 'Before moving, ask: "What does my opponent want to do next?"',
      layer4_superior_plan: `${bestSan} keeps everything protected and develops a piece.`,
      template_ids: ['demo.l1.hanging', 'demo.l2.king_safety', 'demo.l3.ask_threat', 'demo.l4.develop'],
      generation_source: 'GENERIC_FALLBACK_TEMPLATE',
    },
  };
}

export function createDemoServices(opts: DemoOptions = {}): AppServices {
  const now = opts.now ?? (() => Date.now());
  const online = opts.online ?? (() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const coachingEvery = opts.coachingEvery ?? 3;
  let idSeq = 0;
  const newId = (p: string) => `${p}-${++idSeq}`;

  const games = new Map<string, StoredGame>();
  const reports: (ExplanationReport & { exported: boolean; at: string })[] = [];
  let settings: AppSettings = { theme: 'system', touchMoveDefault: false, fadingBoardDefault: false, shockPct: 28, backupReminderWeekly: true, keepAwake: true, botSparring: false, boardTheme: 'classic', pieceTheme: 'classic',soundEnabled:true,hapticsEnabled:true,
    woodpeckerCooldownHours: DEFAULT_SETTINGS.woodpecker_cooldown_hours };
  let lichess: LichessStatus = { signedIn: false, username: null, online: online(), lastSyncAt: null };
  let calibration: CalibrationStatus = {
    benchmarkDone: false, assessmentGamesPlayed: 0, assessmentGamesRequired: 4, provisional: true, puzzleTestDone: false, levelCheckDone: false, levelCheckSkipped: false,
    rating: 1608, calibratedRating: null, puzzleRating: null, baselineStartedAt: null, seedRating: 1608,
  };
  let tournament: Tournament | null = null;
  let puzzleRating = 1500;
  const emptyWoodpecker: WoodpeckerState = { setId: null, size: 0, cycle: 0, cycleDays: 28, solved: 0, cooldownUntil: null, locked: false, overrideAllowed: true };
  let woodpecker = { ...emptyWoodpecker };
  const roundHistory: WoodpeckerCycleSummary[] = [];
  let roundStartedAt = 0, roundTimeMs = 0, roundTimedAttempts = 0, roundOverride = false;
  let roundPuzzle: (typeof puzzles)[number] | null = null;
  const doneSteps = new Set<string>();
  const failed = new Set<string>();
  let day30: Day30Pending | null = opts.day30Pending ?? null;
  let pack: PuzzlePackProgress = opts.puzzlePack ?? { status: 'ALREADY_IMPORTED', imported: 1200, total: 1200 };
  const packListeners = new Set<(p: PuzzlePackProgress) => void>();
  let novelty: NoveltyJobStatus = { state: 'IDLE', root: null, lookups: 0, found: 0, lines: [], complete: false, message: null };
  const doExport = opts.exportFile ?? exportFile;
  const handOff = async (bytes: Uint8Array, fileName: string, via: 'saveAs' | 'share', mimeType: string): Promise<FileExportOutcome> => {
    try { return { ...(await doExport(bytes, fileName, { via, mimeType })), fileName }; } catch (e) { return { ok: false, via, fileName, error: e instanceof Error ? e.message : String(e) }; }
  };

  // ---------- seed a completed sample game (Black falls for Qxf7#) for Review/War Room
  seedSampleGame();

  function seedSampleGame() {
    const ucis = ['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7'];
    const id = 'sample-1';
    const start = now() - 2 * DAY;
    const moves: StoredMove[] = [];
    const fens = [START_FEN];
    let fen = START_FEN;
    ucis.forEach((u, i) => {
      const r = applyUci(fen, u)!;
      moves.push({ id: `${id}-m${i + 1}`, ply: i + 1, uci: u, san: r.san, side: i % 2 === 0 ? 'WHITE' : 'BLACK', fenBefore: fen, fenAfter: r.fen, clockRemainingMs: 900_000 - i * 20_000 });
      fen = r.fen; fens.push(fen);
    });
    const blunder = moves[5]!;
    const coaching = new Map<string, CoachingPause>();
    coaching.set(blunder.id, { moveId: blunder.id, fenBefore: blunder.fenBefore, fenAfter: blunder.fenAfter, autopsy: demoAutopsy(blunder.fenBefore, blunder.uci, ['h5f7'], 'BLUNDER', 'g7g6') });
    games.set(id, {
      view: {
        id, mode: 'SPARRING', engineProfile: 'LADDER_SPARRING_HUMANLIKE', engineImpl: 'STOCKFISH_LIMITED', playerColor: 'BLACK',
        startingFen: START_FEN, fen, moves: moves.map(({ ply, san, uci, side }) => ({ ply, san, uci, side })),
        clock: { whiteMs: 840_000, blackMs: 800_000, incrementMs: 10_000, runningSince: null },
        timeControl: { initialSec: 900, incrementSec: 10, preset: '15+10' }, status: 'COMPLETED', result: '1-0',
        terminationReason: 'CHECKMATE', claimable: [], automaticEnd: 'CHECKMATE', touchMoveStrict: false, engineFallback: false,
        opponentName: 'Sparring (Stockfish)',
      },
      moves, fens, startedAt: iso(start), completedAt: iso(start + 600_000), coaching, interruptions: [],
    });
  }

  function summary(g: StoredGame): GameSummary {
    return {
      id: g.view.id, mode: g.view.mode, engineProfile: g.view.engineProfile, playerColor: g.view.playerColor,
      opponentName: g.view.opponentName, result: g.view.result, status: g.view.status, startedAt: g.startedAt,
      completedAt: g.completedAt, openingName: g.view.id === 'sample-1' ? "Italian Game: Scholar's attack" : undefined,
      analysisStatus: g.view.status === 'COMPLETED' ? 'DONE' : 'PENDING',
    };
  }

  function activeGame(): StoredGame | null {
    for (const g of games.values()) if (g.view.status === 'ACTIVE') return g;
    return null;
  }

  function clone(v: LiveGameView): LiveGameView {
    return { ...v, moves: v.moves.slice(), clock: { ...v.clock }, claimable: v.claimable.slice() };
  }

  /** Deduct running time from the side to move (D-17: only while runningSince is set). */
  function settleClock(g: StoredGame): void {
    const c = g.view.clock;
    if (!c.runningSince) return;
    const elapsed = Math.max(0, now() - Date.parse(c.runningSince));
    if (turnOf(g.view.fen) === 'WHITE') c.whiteMs = Math.max(0, c.whiteMs - elapsed);
    else c.blackMs = Math.max(0, c.blackMs - elapsed);
    c.runningSince = iso(now());
  }

  function refreshDrawState(g: StoredGame): void {
    const counts = new Map<string, number>();
    for (const f of g.fens) counts.set(posKey(f), (counts.get(posKey(f)) ?? 0) + 1);
    const rep = counts.get(posKey(g.view.fen)) ?? 0;
    const halfmove = Number(g.view.fen.split(' ')[4] ?? '0');
    const claimable: ClaimableDraw[] = [];
    if (rep >= 3) claimable.push('THREEFOLD');
    if (halfmove >= 100) claimable.push('FIFTY_MOVE');
    g.view.claimable = claimable;
    const over = isGameOver(g.view.fen);
    const auto = over ?? (rep >= 5 ? 'FIVEFOLD' : halfmove >= 150 ? 'SEVENTY_FIVE_MOVE' : null);
    g.view.automaticEnd = auto;
    if (auto) {
      const loser = turnOf(g.view.fen);
      finish(g, auto === 'CHECKMATE' ? (loser === 'WHITE' ? '0-1' : '1-0') : '1/2-1/2', auto);
    } else {
      const c = g.view.clock;
      if (c.whiteMs <= 0) finish(g, '0-1', 'TIME_FORFEIT');
      else if (c.blackMs <= 0) finish(g, '1-0', 'TIME_FORFEIT');
    }
  }

  function finish(g: StoredGame, result: LiveGameView['result'], reason: string) {
    g.view.status = 'COMPLETED';
    g.view.result = result;
    g.view.terminationReason = reason;
    g.view.clock.runningSince = null;
    g.view.claimable = [];
    g.completedAt = iso(now());
    // D-29: the first real Sparring games (10+ player moves, or checkmate / clock) are the assessment games.
    const mine = g.moves.filter((m) => m.side === g.view.playerColor).length;
    if (g.view.mode === 'SPARRING' && g.view.engineProfile.startsWith('LADDER_') && (mine >= 10 || reason === 'CHECKMATE' || reason === 'TIME_FORFEIT') && calibration.assessmentGamesPlayed < 6) {
      const n = calibration.assessmentGamesPlayed + 1;
      calibration = { ...calibration, assessmentGamesPlayed: n, provisional: n < calibration.assessmentGamesRequired };
    }
  }

  function playMove(g: StoredGame, uci: string, spentMs: number): StoredMove {
    const before = g.view.fen;
    const r = applyUci(before, uci);
    if (!r) throw new Error('Illegal move');
    const side = turnOf(before);
    const c = g.view.clock;
    if (side === 'WHITE') c.whiteMs = Math.max(0, c.whiteMs + c.incrementMs - spentMs);
    else c.blackMs = Math.max(0, c.blackMs + c.incrementMs - spentMs);
    const m: StoredMove = {
      id: newId('mv'), ply: g.moves.length + 1, uci, san: r.san, side, fenBefore: before, fenAfter: r.fen,
      clockRemainingMs: side === 'WHITE' ? c.whiteMs : c.blackMs,
    };
    g.moves.push(m);
    g.fens.push(r.fen);
    g.view.fen = r.fen;
    g.view.moves.push({ ply: m.ply, san: m.san, uci, side });
    return m;
  }

  function engineChoice(fen: string): string | null {
    const moves = legalUciMoves(fen);
    if (!moves.length) return null;
    const caps = moves.filter((u) => /x/.test(uciLineToSan(fen, [u])[0] ?? ''));
    const pool = caps.length ? caps : moves;
    return pool[Math.floor(Math.random() * pool.length)] ?? null;
  }

  function randomLine(fen: string, plies: number): string[] {
    const out: string[] = [];
    let cur = fen;
    for (let i = 0; i < plies; i++) {
      const u = engineChoice(cur);
      if (!u) break;
      out.push(u);
      cur = applyUci(cur, u)!.fen;
    }
    return out;
  }

  function fakeLines(fen: string): PvLine[] {
    return legalUciMoves(fen).slice(0, 3).map((u, i) => ({
      moves: [u, ...randomLine(applyUci(fen, u)!.fen, 3)], cp: 30 - i * 25, mate: null, depth: 18, multipv: i + 1,
    }));
  }

  // ---------- static demo content
  const ARSENAL_TYPES = ['CLASSICAL_PRIMARY', 'SHARP_MUST_WIN', 'BULLETPROOF_SOLID', 'SURPRISE_SIDELINE'] as const;
  const arsenals: ArsenalSummary[] = [];
  ARSENAL_TYPES.forEach((t, i) => {
    arsenals.push({ id: `w-${t}`, name: ['1.e4 Main', '1.e4 Attacking', '1.d4 Solid', '1.b3 Surprise'][i]!, color: 'WHITE', coverage: 'WHITE_ALL', arsenalType: t, lineCount: [42, 18, 25, 9][i]!, retentionPct: [78, 61, 70, null][i] ?? null, dueCount: [6, 3, 2, 0][i]!, version: 1 });
    arsenals.push({ id: `be4-${t}`, name: ['Open Games', 'Sicilian Najdorf', 'Caro-Kann', 'Scandinavian'][i]!, color: 'BLACK', coverage: 'BLACK_VS_E4', arsenalType: t, lineCount: [30, 22, 26, 8][i]!, retentionPct: [72, 55, 80, null][i] ?? null, dueCount: [4, 5, 1, 0][i]!, version: 1 });
    arsenals.push({ id: `bd4-${t}`, name: ['QGD', 'Benoni', 'Slav', 'Dutch'][i]!, color: 'BLACK', coverage: 'BLACK_VS_D4_C4_NF3', arsenalType: t, lineCount: [28, 12, 20, 6][i]!, retentionPct: [69, null, 74, null][i] ?? null, dueCount: [3, 0, 2, 0][i]!, version: 1 });
  });

  const srsAnswers = new Map<string, { uci: string; why: string }>([
    ['n1', { uci: 'b8c6', why: 'Develops a piece and defends the e5 pawn.' }],
    ['n2', { uci: 'f1b5', why: 'Puts pressure on the knight that defends e5 (Ruy Lopez idea).' }],
    ['n3', { uci: 'c7c6', why: 'Caro-Kann: prepares ...d5 while keeping the light-squared bishop free.' }],
  ]);
  const srsCards: SrsCard[] = [
    { nodeId: 'n1', arsenalId: 'be4-CLASSICAL_PRIMARY', fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2', playerColor: 'BLACK', moveNumber: 2, briefing: 'Open Games: fight for the centre, develop knights before bishops, castle early.', firstTime: true, expectedUci: 'b8c6', expectedSan: 'Nc6' },
    { nodeId: 'n2', arsenalId: 'w-CLASSICAL_PRIMARY', fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3', playerColor: 'WHITE', moveNumber: 3 },
    { nodeId: 'n3', arsenalId: 'be4-BULLETPROOF_SOLID', fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', playerColor: 'BLACK', moveNumber: 1 },
  ];

  const puzzles: (Puzzle & { solution: string[]; mate?: boolean })[] = [
    { id: 'p1', fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', rating: 1200, themes: ['back rank', 'mate in 1'], playerColor: 'WHITE', solution: ['d1d8'], mate: true },
    { id: 'p2', fen: 'k7/8/1K6/8/8/8/7Q/8 w - - 0 1', rating: 1000, themes: ['mate in 1'], playerColor: 'WHITE', solution: ['h2h8'], mate: true },
    { id: 'p3', fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 4 4', rating: 900, themes: ['mate in 1', 'f7 weakness'], playerColor: 'WHITE', solution: ['f3f7'], mate: true },
  ];
  let puzzleIdx = 0;

  const exercises: (MiddlegameExercise & { solution: string[]; why: string })[] = [
    { id: 'x1', kind: 'PILLAR', pillar: 'prophylaxis', title: 'Stop the knight jump', fen: 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP3PPP/R2QKB1R w KQ - 0 8', prompt: 'What does Black want? Find a quiet move that stops it.', playerColor: 'WHITE', solution: ['a2a3'], why: 'a3 takes the b4 square away from the knight before it lands there.' },
    { id: 'x2', kind: 'BLIND', title: 'Calculate 3 moves', fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', prompt: 'Without moving pieces, enter the winning move.', playerColor: 'WHITE', plies: 1, solution: ['d1d8'], why: 'Rd8 is checkmate: the pawns on f7, g7 and h7 block the king.' },
    { id: 'x3', kind: 'SOLITAIRE', title: 'Model game: guess move 12', fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3', prompt: 'Guess the master\'s move and type your plan.', playerColor: 'WHITE', solution: ['f1b5'], why: 'The master played Bb5, pressuring the defender of e5.' },
    { id: 'x4', kind: 'ONLY_MOVE', onlyMove: true, title: 'Only move #1', fen: 'k7/8/1K6/8/8/8/7Q/8 w - - 0 1', prompt: 'Only one move wins outright. One mistake ends the run.', playerColor: 'WHITE', solution: ['h2h8'], why: 'Qh8 is mate; everything else lets the king breathe.' },
    { id: 'x5', kind: 'STRUCTURE', title: 'Carlsbad structure', fen: 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP3PPP/R2QKB1R w KQ - 0 8', prompt: 'Typical plan: minority attack with b4–b5.', playerColor: 'WHITE', solution: ['b2b4'], why: 'b4 starts the minority attack against Black\'s queenside pawns.' },
  ];

  const endgames: EndgamePosition[] = [
    { id: 'e1', title: 'Queen vs king: drive to the edge', fen: '8/8/8/4k3/8/8/8/4K2Q w - - 0 1', playerColor: 'WHITE', goal: 'WIN', verification: 'TABLEBASE', pieces: 3 },
    { id: 'e2', title: 'Rook vs king: the box method', fen: '8/8/8/4k3/8/8/8/R3K3 w - - 0 1', playerColor: 'WHITE', goal: 'WIN', verification: 'TABLEBASE', pieces: 3 },
    { id: 'e3', title: 'King on the 6th in front of the pawn', fen: '4k3/8/4K3/4P3/8/8/8/8 w - - 0 1', playerColor: 'WHITE', goal: 'WIN', verification: 'LITERATURE', pieces: 3 },
  ];

  const journal: (JournalItem & { best: string })[] = [
    { id: 'j1', fen: games.get('sample-1')!.moves[5]!.fenBefore, playerColor: 'BLACK', theme: 'f7 weakness', phase: 'OPENING', tier: 'BLUNDER', streak: 1, dueAt: iso(now() - 3600_000), sourceGameId: 'sample-1', best: 'g7g6' },
  ];

  const budgets: DeviceBudgets = { perMode: { SPARRING: { movetimeMs: 800 }, ANALYSIS: { depth: 20 } }, threads: 4, hashMb: 128, lc0Enabled: false, benchmarkNps: 850_000, measuredAt: iso(now()) };

  // ---------- services
  const svc: Omit<AppServices, 'files' | 'puzzlePack' | 'syncReminders'> = {
    isDemo: true,
    async positionThreats(request) {
      if (activeGame()) throw new Error('Opponent threats are locked while a game is in progress (fair play).');
      if (request.kind !== 'REVIEW') throw new Error('Open a finished game to view opponent threats.');
      const { gameId, fromPly, variation = [] } = request.context;
      const game = games.get(gameId);
      let fen = game?.fens[fromPly];
      if (!game || game.view.status !== 'COMPLETED' || !fen || variation.length > 80) throw new Error('Choose a position from a finished game.');
      for (const uci of variation) {
        const move = applyUci(fen, uci);
        if (!move) throw new Error('Choose a legal line from a finished game.');
        fen = move.fen;
      }
      if (fen !== request.fen) throw new Error('Choose a position from a finished game.');
      return opponentThreats(fen, game.view.playerColor);
    },
    gameService: {
      async createGame(o: CreateGameOptions) {
        if (activeGame()) throw new Error('A game is already active. Finish, resign or claim a draw first.');
        const id = newId('game');
        const fen = o.startingFen ?? START_FEN;
        const ms = o.timeControl.initialSec * 1000;
        const clock: ClockState = { whiteMs: ms, blackMs: ms, incrementMs: o.timeControl.incrementSec * 1000, runningSince: iso(now()) };
        const g: StoredGame = {
          view: {
            id, mode: o.mode, engineProfile: o.engineProfile, engineImpl: o.engineProfile === 'LADDER_SPARRING_HUMANLIKE' || o.engineProfile === 'BOA' ? 'STOCKFISH_LIMITED' : 'STOCKFISH_NATIVE',
            engineStrengthCap: o.engineStrengthCap, playerColor: o.playerColor, startingFen: fen, fen, moves: [], clock,
            timeControl: o.timeControl, status: 'ACTIVE', result: '*', claimable: [], automaticEnd: null,
            touchMoveStrict: !!o.touchMoveStrict, engineFallback: false, opponentName: o.engineProfile.replace(/_/g, ' ').toLowerCase(),
          },
          moves: [], fens: [fen], startedAt: iso(now()), coaching: new Map(), interruptions: [],
        };
        games.set(id, g);
        // Engine moves first when the player is Black.
        if (turnOf(fen) !== o.playerColor) {
          const u = engineChoice(fen);
          if (u) playMove(g, u, 500);
        }
        refreshDrawState(g);
        return clone(g.view);
      },
      async getActiveGame() { const g = activeGame(); return g ? clone(g.view) : null; },
      async commitMove({ gameId, uci, clientTimeSpentMs }) {
        const g = games.get(gameId);
        if (!g || g.view.status !== 'ACTIVE') throw new Error('Game is not active');
        if (turnOf(g.view.fen) !== g.view.playerColor) throw new Error('Not your turn');
        settleClock(g);
        // Server-side time: settleClock() already deducted the elapsed time; clientTimeSpentMs is informational.
        void clientTimeSpentMs;
        const m = playMove(g, uci, 0);
        refreshDrawState(g);
        let coaching: CoachingPause | undefined;
        if (g.view.status === 'ACTIVE') {
          const reply = engineChoice(g.view.fen);
          const playerMoves = g.moves.filter((x) => x.side === g.view.playerColor).length;
          if (g.view.mode === 'COACHING' && playerMoves % coachingEvery === 0) {
            coaching = { moveId: m.id, fenBefore: m.fenBefore, fenAfter: m.fenAfter, autopsy: demoAutopsy(m.fenBefore, m.uci, randomLine(m.fenAfter, 3), 'MISTAKE') };
            g.coaching.set(m.id, coaching);
          }
          if (reply) { playMove(g, reply, 300); refreshDrawState(g); }
        }
        if (g.view.status === 'ACTIVE') g.view.clock.runningSince = iso(now());
        return { game: clone(g.view), coaching };
      },
      async claimDraw(gameId, rule) {
        const g = games.get(gameId);
        if (!g || g.view.status !== 'ACTIVE') throw new Error('Game is not active');
        if (!g.view.claimable.includes(rule)) throw new Error('That draw cannot be claimed now');
        finish(g, '1/2-1/2', rule === 'THREEFOLD' ? 'THREEFOLD_CLAIM' : 'FIFTY_MOVE_CLAIM');
        return clone(g.view);
      },
      async resign(gameId) {
        const g = games.get(gameId);
        if (!g || g.view.status !== 'ACTIVE') throw new Error('Game is not active');
        settleClock(g);
        finish(g, g.view.playerColor === 'WHITE' ? '0-1' : '1-0', 'RESIGNATION');
        return clone(g.view);
      },
      async pause(gameId, reason) {
        const g = games.get(gameId);
        if (!g) throw new Error('No game');
        if (g.view.status === 'ACTIVE' && g.view.clock.runningSince) {
          settleClock(g);
          g.view.clock.runningSince = null;
          g.interruptions.push({ pausedAt: iso(now()), reason });
        }
        return clone(g.view);
      },
      async resume(gameId) {
        const g = games.get(gameId);
        if (!g) throw new Error('No game');
        if (g.view.status === 'ACTIVE' && !g.view.clock.runningSince) {
          g.view.clock.runningSince = iso(now());
          const last = g.interruptions[g.interruptions.length - 1];
          if (last && !last.resumedAt) last.resumedAt = iso(now());
        }
        return clone(g.view);
      },
      async getReview(gameId): Promise<ReviewView> {
        const g = games.get(gameId);
        if (!g) throw new Error('No game');
        if (g.view.status !== 'COMPLETED') throw new Error('Review is only available after the game is completed');
        const autopsies = [...g.coaching.values()].map((c) => {
          const m = g.moves.find((x) => x.id === c.moveId)!;
          return { moveId: c.moveId, ply: m.ply, san: m.san, output: c.autopsy };
        });
        const flagged = new Set(g.coaching.keys());
        const chains = autopsies.slice(0, 1).map((a) => {
          const idx = g.moves.findIndex((x) => x.id === a.moveId);
          const chain = g.moves.slice(Math.max(0, idx - 4), idx + 1).filter((x) => x.side === g.view.playerColor).map((x, i, arr) => ({
            moveId: x.id, ply: x.ply, san: x.san, isRoot: i === 0 && arr.length > 1,
            note: i === arr.length - 1 ? 'The blunder itself.' : i === 0 ? 'Root cause: this move left f7 with only the king to defend it.' : 'The weakness was not fixed here.',
          }));
          return { terminalMoveId: a.moveId, chain };
        });
        return {
          game: summary(g), startingFen: g.view.startingFen,
          ...(g.view.terminationReason ? { terminationReason: g.view.terminationReason } : {}),
          moves: g.moves.map((m) => ({ ...m, tier: flagged.has(m.id) ? g.coaching.get(m.id)!.autopsy.factSheet.error_tier : undefined, isRootCause: chains.some((c) => c.chain.some((l) => l.isRoot && l.moveId === m.id)) })),
          autopsies, rootCauseChains: chains,
          openingDebrief: { gameId, exitPly: 6, deviatedBy: 'PLAYER', playedSan: 'Nf6', bookSan: 'g6', idea: 'g6 blocks the queen\'s attack on f7 and prepares Bg7.' },
        };
      },
      async saveReflection(gameId, moveId, text) {
        const g = games.get(gameId);
        const move = g?.moves.find((m) => m.id === moveId && m.side === g.view.playerColor);
        if (!move || g?.view.status !== 'COMPLETED') throw new Error('Choose your move from a finished game.');
        const note = text.trim();
        if (note.length > 500) throw new Error('Keep your note to 500 characters.');
        if (note) move.reflection = note;
        else delete move.reflection;
        return note || null;
      },
      async listGames(limit = 50) {
        return [...games.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit).map(summary);
      },
      async analysePosition(fen, ctx) {
        // Same rule as the real services (M-2): only positions derived from a reviewed (completed) game.
        const key = (f: string) => f.split(' ').slice(0, 4).join(' ');
        const done = [...games.values()].filter((g) => g.view.status === 'COMPLETED');
        const inGame = (g: StoredGame) => g.fens.some((f) => key(f) === key(fen));
        const ok = ctx ? done.some((g) => g.view.id === ctx.gameId) : done.some(inGame);
        if (!ok) throw new Error('Engine analysis is only available for positions from your own finished games (fair play: there is no free position analysis).');
        return fakeLines(fen);
      },
      async endBridgeAtCap(gameId) {
        const g = games.get(gameId);
        if (!g || g.view.status !== 'ACTIVE') throw new Error('Game is not active');
        if (g.view.mode !== 'BRIDGE') throw new Error('Only an Opening-to-Middlegame Bridge game ends at a move cap');
        if (g.moves.length < BRIDGE_CAP_PLIES) throw new Error(`The Bridge exercise ends after ${BRIDGE_CAP_PLIES / 2} moves each; keep playing`);
        settleClock(g);
        finish(g, '*', 'BRIDGE_CAP');
        return clone(g.view);
      },
    },

    coach: {
      async autopsy(moveId) {
        for (const g of games.values()) { const c = g.coaching.get(moveId); if (c) return c.autopsy; }
        throw new Error('No autopsy');
      },
      async sandbox(moveId) {
        for (const g of games.values()) {
          const c = g.coaching.get(moveId);
          if (c) { const san = c.autopsy.factSheet.refutation_line_san; return { startFen: c.fenAfter, sanLine: san, uciLine: [] }; }
        }
        throw new Error('No sandbox');
      },
      async reportExplanation(r) { reports.push({ ...r, exported: false, at: iso(now()) }); },
      async pendingReports() { return reports.filter((r) => !r.exported).length; },
      async exportReports() {
        const pending = reports.filter((r) => !r.exported);
        const text = ['# Explanation reports', ...pending.map((r) => `- ${r.at} move=${r.moveId ?? '-'} templates=${r.templateIds.join(',')} note=${r.note}`)].join('\n');
        pending.forEach((r) => { r.exported = true; });
        return { fileName: 'explanation-reports.md', text, count: pending.length };
      },
    },

    training: {
      calibration: {
        async status() { return { ...calibration }; },
        async runBenchmark() { calibration = { ...calibration, benchmarkDone: true, budgets }; return budgets; },
        async start() { return { ...calibration }; },
        async skip() { calibration = { ...calibration, levelCheckSkipped: true }; return { ...calibration }; },
        async puzzleTest() { return puzzles.map(({ solution: _s, mate: _m, ...p }) => p); },
        async submitPuzzleTest(answers) {
          const correct = answers.filter((a) => {
            const sol = puzzles.find((p) => p.id === a.puzzleId)?.solution ?? [];
            const line = a.uciLine ?? (a.uci ? [a.uci] : []);
            return sol.length > 0 && line.length >= sol.length && sol.every((u, i) => line[i] === u);
          }).length;
          calibration = { ...calibration, puzzleTestDone: true, puzzleRating: 1400 + correct * 80 };
          return { ...calibration };
        },
        async complete() {
          calibration = { ...calibration, levelCheckDone: true, calibratedRating: 1590, rating: 1590, puzzleRating: calibration.puzzleRating ?? 1500, baselineStartedAt: calibration.baselineStartedAt ?? iso(now()) };
          puzzleRating = calibration.puzzleRating ?? puzzleRating;
          return { ...calibration };
        },
      },
      repertoire: {
        async list() { return arsenals.map((a) => ({ ...a })); },
        async importPgn(arsenalId) { const a = arsenals.find((x) => x.id === arsenalId)!; a.lineCount += 1; a.version += 1; return { ...a }; },
      },
      srs: {
        async buildSession(o) { return { cards: srsCards.filter((c) => !o?.repertoireId || c.arsenalId === o.repertoireId).map((c) => ({ ...c })), shockPct: settings.shockPct }; },
        async review(nodeId, playedUci) {
          const ans = srsAnswers.get(nodeId)!;
          const card = srsCards.find((c) => c.nodeId === nodeId)!;
          const expectedSan = uciLineToSan(card.fen, [ans.uci])[0] ?? ans.uci;
          const correct = playedUci === ans.uci;
          return { correct, expectedSan, explanation: correct ? ans.why : `The repertoire move is ${expectedSan}. ${ans.why}`, requeued: !correct };
        },
      },
      openings: {
        async debriefs() { return [{ gameId: 'sample-1', exitPly: 6, deviatedBy: 'PLAYER' as const, playedSan: 'Nf6', bookSan: 'g6', idea: 'g6 blocks the queen and guards f7 indirectly.' }]; },
        async lineTestOptions() { return [{ lineId: 'l1', name: 'Ruy Lopez main line', startingFen: START_FEN, playerColor: 'WHITE' as Color }]; },
        async noveltyScan() {
          if (!online()) throw new Error('Lichess features need internet');
          return [{ sanLine: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'Ng5'], evalCp: 10, scorePct: 63, games: 1840 }];
        },
        async noveltyStart(root) {
          if (!online()) throw new Error('Lichess features need internet');
          novelty = { state: 'DONE', root, lookups: 12, found: 1, complete: true, message: null, lines: [{ sanLine: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'Ng5'], evalCp: 10, scorePct: 63, games: 1840 }] };
          return novelty;
        },
        noveltyStatus() { return novelty; },
        noveltyCancel() { if (novelty.state === 'RUNNING') novelty = { ...novelty, state: 'CANCELLED' }; },
        async trapAlerts() {
          return [{ nodeId: 'n2', arsenalId: 'w-CLASSICAL_PRIMARY', arsenalName: '1.e4 Main', moveNumber: 3, san: 'Bb5', fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3', playerColor: 'WHITE' as Color,
            alerts: ['A bishop pin on g4 against the f3-knight (that is why h3 matters)'], source: 'BRIEFING' as const }];
        },
        async modelGames() { return [{ exerciseId: 'gms-demo', title: 'Push e5 instead of trading on d5', gameTitle: 'Engine game A: Ruy Lopez, closed', moveNumber: 15, ecoCode: 'C84' }]; },
      },
      scouting: {
        async buildDossier(i) {
          if (i.lichessUsername && !online()) throw new Error('Lichess features need internet. Paste a PGN instead.');
          return { id: newId('dos'), opponentName: i.opponentName, summary: ['Plays 1.e4 in most games as White.', 'Often answers 1.d4 with the King\'s Indian.'], drillCount: 12, minutes: 30 };
        },
      },
      middlegame: {
        clockPressure: {
          async positions() { return []; },
          async check() { throw new Error('There are no reviewed clock positions in the demo.'); },
          async published() {
            return exercises.filter((e) => e.kind === 'ONLY_MOVE' && e.onlyMove).map(({ solution: _s, why: _w, ...e }) => e);
          },
          async checkPublished(id, uci) {
            const ex = exercises.find((e) => e.id === id && e.kind === 'ONLY_MOVE' && e.onlyMove);
            if (!ex || !legalUciMoves(ex.fen).includes(uci)) throw new Error('Choose a legal move in a published practice position.');
            const solutionSan = uciLineToSan(ex.fen, ex.solution);
            return { correct: uci === ex.solution[0], expectedSan: solutionSan[0] ?? '', explanation: ex.why, solutionSan };
          },
        },
        async list(kind, pillar, filter) {
          return exercises.filter((e) => e.kind === kind && (!pillar || e.pillar === pillar)
            && (filter?.exerciseId === undefined || e.id === filter.exerciseId)).map(({ solution: _s, why: _w, ...e }) => e);
        },
        async reply() { return { replyUci: null, done: true }; },
        async submit(id, answer) {
          const ex = exercises.find((e) => e.id === id)!;
          const correct = answer.uciLine[0] === ex.solution[0];
          return { correct, expectedSan: uciLineToSan(ex.fen, ex.solution).join(' '), explanation: ex.why, solutionSan: uciLineToSan(ex.fen, ex.solution) };
        },
        async weeklyAssessment() { return { attempts: 6, passRate: 0.5, weakestPillar: 'PROPHYLAXIS', needsWork: true, blindAccuracy: 0.4, byPillar: [{ pillar: 'PROPHYLAXIS', attempts: 3, passRate: 0.33 }] }; },
        async playbooks() {
          return [{ id: 'structure-carlsbad', title: 'Carlsbad', structure: 'CARLSBAD', summary: 'White has a queenside minority; Black has the e-file and kingside chances.', plansWhite: ['Minority attack with b4–b5.'], plansBlack: ['Use the e-file and the e4 square.'], ecoCodes: ['D36'] }];
        },
        async pillars() {
          return [
            { id: 'prophylaxis', name: 'Prophylaxis', plain: 'Stopping your opponent\'s idea before it happens.', done: 3, total: 40 },
            { id: 'structures', name: 'Pawn structures & breaks', plain: 'Knowing which pawn move opens the position for you.', done: 5, total: 40 },
            { id: 'imbalances', name: 'Dynamic imbalances & sacrifices', plain: 'Trading material for activity or attack.', done: 1, total: 40 },
            { id: 'pieces', name: 'Piece improvement & weak squares', plain: 'Finding a better square for your worst piece.', done: 2, total: 40 },
            { id: 'conversion', name: 'Conversion & attack vs defence', plain: 'Turning an advantage into a win.', done: 0, total: 40 },
          ];
        },
      },
      tactics: {
        async nextPuzzle(mode) {
          if (mode === 'FAILED') { const id = [...failed][0]; const p = puzzles.find((x) => x.id === id); return p ? strip(p) : null; }
          if (mode === 'ROUND') {
            if (woodpecker.status !== 'ACTIVE' || (woodpecker.attempted ?? 0) >= woodpecker.size) return null;
            roundPuzzle = puzzles[(woodpecker.attempted ?? 0) % puzzles.length]!;
            return strip(roundPuzzle);
          }
          const p = puzzles[puzzleIdx++ % puzzles.length]!;
          return strip(p);
        },
        async reply(id, uciLine) {
          const p = puzzles.find((x) => x.id === id)!;
          const onTrack = uciLine.every((u, i) => p.solution[i] === u);
          if (!onTrack || uciLine.length >= p.solution.length) return { replyUci: null, done: true };
          return { replyUci: p.solution[uciLine.length] ?? null, done: !p.solution[uciLine.length] };
        },
        async submit(id, uciLine, timeMs) {
          const p = puzzles.find((x) => x.id === id)!;
          const correct = uciLine.length >= p.solution.length && p.solution.every((u, i) => uciLine[i] === u);
          if (!correct) failed.add(id); else failed.delete(id);
          if (roundPuzzle && roundPuzzle.id === id && woodpecker.status === 'ACTIVE' && woodpecker.setId) {
            // A Repeat-rounds puzzle counts toward the round, not the puzzle rating.
            roundPuzzle = null;
            const attempted = (woodpecker.attempted ?? 0) + 1;
            woodpecker = { ...woodpecker, attempted, solved: woodpecker.solved + (correct ? 1 : 0) };
            if (Number.isSafeInteger(timeMs) && timeMs >= 0) { roundTimeMs += timeMs; roundTimedAttempts++; }
            if (attempted >= woodpecker.size) {
              const finishedAt = now(), final = woodpecker.cycleDays <= 1;
              roundHistory.unshift({ cycleId: newId('cycle'), setId: woodpecker.setId!, title: 'Woodpecker set', cycle: woodpecker.cycle,
                cycleDays: woodpecker.cycleDays, startedAt: iso(roundStartedAt), completedAt: iso(finishedAt), final,
                totalPuzzles: woodpecker.size, attempted, correct: woodpecker.solved, timedAttempts: roundTimedAttempts,
                puzzleTimeMs: roundTimedAttempts ? roundTimeMs : null, elapsedMs: Math.max(0, finishedAt - roundStartedAt), cooldownOverridden: roundOverride });
              const hours = settings.woodpeckerCooldownHours ?? DEFAULT_SETTINGS.woodpecker_cooldown_hours;
              woodpecker = final ? { ...emptyWoodpecker } : { ...woodpecker, status: 'COOLDOWN', cooldownUntil: iso(finishedAt + hours * HOUR_MS) };
            }
            return { correct, solutionSan: uciLineToSan(p.fen, p.solution) };
          }
          puzzleRating += correct ? 8 : -8;
          return { correct, solutionSan: uciLineToSan(p.fen, p.solution), newRating: puzzleRating };
        },
        async rating() { return puzzleRating; },
        async failedPuzzles() { return puzzles.filter((p) => failed.has(p.id)).map(strip); },
      },
      woodpecker: {
        async state() { return { ...woodpecker }; },
        async history() { return roundHistory.map((round) => ({ ...round })); },
        async createSet(size) {
          if (woodpecker.locked) throw new Error('The current set is locked once Cycle 1 starts.');
          if (size < 300 || size > 800) throw new Error('Set size must be 300–800 puzzles.');
          woodpecker = { ...woodpecker, setId: newId('wp'), size, cycle: 0, solved: 0, status: 'DRAFT', attempted: 0 };
          return { ...woodpecker };
        },
        async startCycle(override) {
          if (!woodpecker.setId) throw new Error('Create a set first.');
          if (woodpecker.status !== 'DRAFT' && woodpecker.status !== 'COOLDOWN') throw new Error('Finish the current round first.');
          const started = now();
          const cooling = !!woodpecker.cooldownUntil && Date.parse(woodpecker.cooldownUntil) > started;
          if (cooling && !override) throw new Error('Cooldown active.');
          const cycle = woodpecker.cycle + 1;
          roundStartedAt = started; roundOverride = cooling; roundTimeMs = 0; roundTimedAttempts = 0;
          woodpecker = { ...woodpecker, cycle, locked: true, solved: 0, attempted: 0, status: 'ACTIVE', cooldownUntil: null, cycleDays: cycle === 1 ? 28 : Math.max(1, Math.ceil(woodpecker.cycleDays / 2)) };
          return { ...woodpecker };
        },
      },
      journal: {
        async due() { return journal.filter((j) => Date.parse(j.dueAt) <= now()).map(({ best: _b, ...j }) => j); },
        async submit(itemId, line) {
          const j = journal.find((x) => x.id === itemId)!;
          const correct = typeof line === 'string' ? line === j.best : line.length === 1 && line[0] === j.best;
          j.streak = correct ? j.streak + 1 : 0;
          j.dueAt = iso(now() + nextIntervalDays(j.streak) * DAY);
          const graduated = j.streak >= GRADUATION_SOLVES;
          if (graduated) journal.splice(journal.indexOf(j), 1);
          return { correct, streak: j.streak, graduated, bestSan: uciLineToSan(j.fen, [j.best])[0] ?? j.best };
        },
      },
      endgames: {
        async curriculum() { return endgames.map((e) => ({ ...e })); },
        async torture() {
          const on = online();
          return { online: on, positions: endgames.filter((e) => e.pieces <= 7).map((e) => ({ ...e, available: on || e.verification === 'TABLEBASE', reason: on || e.verification === 'TABLEBASE' ? null : 'Needs internet' })) };
        },
        async tortureFeedback() { return { available: false, message: 'Exact feedback appears after your moves in endgame practice.', source: null }; },
        async decompositionNext() { return endgames[2] ? { ...endgames[2], title: 'From your Caro-Kann: king and pawn ending', step: { sourceId: 'sample-1:60', index: 0, total: 2, label: 'Kings and pawns only', stripped: ['rooks'] } } : null; },
        async sparring() { return { games: 3, conversionRate: 0.5, avgConversionMoves: 24, fortressRate: 1, fiftyMoveIncidents: 0, fiftyMoveClaims: 0 }; },
      },
    },

    lichess: {
      async status() { lichess = { ...lichess, online: online() }; return { ...lichess }; },
      async isOnline() { return online(); },
      async liveGameLock() { return { locked: false, reason: null }; },
      async clearLiveGameLock() { return { cleared: true, message: 'No game lock is set.' }; },
      async signIn() {
        if (!online()) throw new Error('Lichess features need internet');
        lichess = { ...lichess, signedIn: true, username: 'demo-player', online: true };
        return { ...lichess };
      },
      async signOut() { lichess = { ...lichess, signedIn: false, username: null }; return { ...lichess }; },
      async syncGames() {
        if (!online()) throw new Error('Lichess features need internet');
        lichess = { ...lichess, lastSyncAt: iso(now()) };
        return { imported: 0 };
      },
      async importPgn(text) {
        const games = text.split(/\n\s*\n(?=\[Event )/).filter((t) => /\[Event /.test(t));
        const errors: { index: number; message: string }[] = [];
        let imported = 0;
        games.forEach((g, index) => {
          if (/\[Result "\*"\]/.test(g) || !/\[Result "/.test(g)) errors.push({ index, message: 'game has no final result (Result "*"): only finished games can be imported' });
          else imported++;
        });
        if (games.length === 0) errors.push({ index: 0, message: 'No game found in the text.' });
        return { imported, duplicates: 0, errors, gameIds: Array.from({ length: imported }, () => newId('otb')) };
      },
      bot: {
        async availability() { return { available: false, reason: 'Bot sparring runs only in the Android app (demo build).' }; },
        async challenge() { throw new Error('Bot sparring runs only in the Android app (demo build).'); },
        async current() { return null; },
        async move() { throw new Error('No bot game in progress'); },
        async resign() { throw new Error('No bot game in progress'); },
        subscribe() { return () => undefined; },
      },
      studies: {
        async pushGame() {
          if (!online()) throw new Error('Lichess features need internet');
          return { chapterId: 'demo-chapter' };
        },
        async status(arsenalId, studyId) {
          if (!online()) throw new Error('Lichess features need internet');
          return { arsenalId, studyId, state: 'LOCAL_AHEAD' as const, message: 'You changed the arsenal since the last sync: push it to the study.', canPush: true, canPull: false };
        },
        async push(arsenalId, studyId) {
          if (!online()) throw new Error('Lichess features need internet');
          return { arsenalId, studyId, state: 'IN_SYNC' as const, message: 'Arsenal pushed to the Lichess study.', canPush: false, canPull: false };
        },
        async pull(arsenalId, studyId) {
          if (!online()) throw new Error('Lichess features need internet');
          return { arsenalId, studyId, state: 'IN_SYNC' as const, message: 'Your arsenal and the Lichess study match.', canPush: false, canPull: false };
        },
      },
    },

    plans: {
      async today(): Promise<TodayPlan> {
        if (!calibration.baselineStartedAt) calibration = { ...calibration, baselineStartedAt: iso(now()) }; // D-29: baseline starts on the first plan day
        const steps: TodayPlan['steps'] = [
          { kind: 'WARMUP', title: 'Tactics warm-up', minutes: 15, done: doneSteps.has('WARMUP'), target: 'tactics' },
          { kind: 'FOCUS', title: 'Opening drills', minutes: 30, done: doneSteps.has('FOCUS'), target: 'openings' },
          { kind: 'SPARRING', title: 'Sparring game 15+10', minutes: 45, done: doneSteps.has('SPARRING'), target: 'play' },
          { kind: 'REVIEW', title: 'Review the game', minutes: 20, done: doneSteps.has('REVIEW'), target: 'review' },
        ];
        return { date: iso(now()).slice(0, 10), steps, focus: 'Openings', restDay: false };
      },
      async week() {
        const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
        const focus = ['Openings', 'Middlegame', 'Openings', 'Tactics', 'Middlegame', 'Long game', 'Rest'];
        const start = now() - ((new Date(now()).getDay() + 6) % 7) * DAY;
        return {
          days: labels.map((l, i) => ({ date: iso(start + i * DAY).slice(0, 10), label: l, focus: focus[i]!, minutes: i === 6 ? 0 : i === 5 ? 150 : 110, done: start + i * DAY < now() - DAY })),
          weights: { Openings: 35, Middlegame: 30, Tactics: 15, Endgames: 10, Sparring: 10 },
        };
      },
      async tournament() { return tournament ? { ...tournament, daysLeft: Math.max(0, Math.ceil((Date.parse(tournament.date) - now()) / DAY)) } : null; },
      async setTournament(name, date) {
        const daysLeft = Math.max(0, Math.ceil((Date.parse(date) - now()) / DAY));
        tournament = { name, date, daysLeft, phase: daysLeft <= 7 ? 'EVENT_WEEK' : daysLeft <= 14 ? 'TAPER' : daysLeft <= 42 ? 'SHARPEN' : 'BUILD' };
        return { ...tournament };
      },
      async completeStep(kind) { doneSteps.add(kind); return svc.plans.today(); },
    },

    analytics: {
      async warRoom(days): Promise<WarRoomData> {
        const series = (base: number, step: number, n = 8) => Array.from({ length: n }, (_, i) => ({ date: iso(now() - (n - 1 - i) * 7 * DAY).slice(0, 10), value: Math.round(base + step * i + (i % 3) * step * 0.4) }));
        return {
          days, baselineDay: calibration.baselineStartedAt ? Math.min(30, Math.ceil((now() - Date.parse(calibration.baselineStartedAt)) / DAY) + 1) : 1,
          phaseMatrix: [
            { phase: 'OPENING', quiet: 82, sharp: 64 }, { phase: 'MIDDLEGAME', quiet: 71, sharp: 52 }, { phase: 'ENDGAME', quiet: 77, sharp: null },
          ],
          pareto: [
            // The demo uses the app's real vocabulary (featureExtractor.ts), so a demo profile shows what a real one shows.
            { theme: 'HANGING_PIECE', pointsLost: 14.5, count: 9 }, { theme: 'FORK', pointsLost: 8.2, count: 6 },
            { theme: 'KING_SHELTER_WEAKENED', pointsLost: 6.1, count: 4 }, { theme: 'PIN', pointsLost: 3.4, count: 3 }, { theme: 'BACK_RANK_WEAKNESS', pointsLost: 2.0, count: 1 },
          ],
          openingRadar: [
            { eco: 'C50', name: 'Italian', evalAt15: -0.9 }, { eco: 'B12', name: 'Caro-Kann Advance', evalAt15: -0.6 },
            { eco: 'D37', name: 'QGD', evalAt15: -0.2 }, { eco: 'C65', name: 'Ruy Lopez Berlin', evalAt15: 0.1 }, { eco: 'B90', name: 'Najdorf', evalAt15: -0.4 },
          ],
          clockVsComplexity: Array.from({ length: 30 }, (_, i) => {
            const complexity = (i * 37) % 100;
            const seconds = 5 + ((i * 53) % 240);
            return { complexity, seconds, flag: complexity > 70 && seconds < 15 ? 'IMPULSIVE_BLITZ' as const : complexity < 25 && seconds > 180 ? 'TIME_SINKHOLE' as const : 'NORMAL' as const };
          }),
          stamina: [
            { moveBucket: '1–10', accuracy: 88 }, { moveBucket: '11–20', accuracy: 81 }, { moveBucket: '21–30', accuracy: 74 },
            { moveBucket: '31–40', accuracy: 69 }, { moveBucket: '41–50', accuracy: 65 }, { moveBucket: '51+', accuracy: 61 },
          ],
          trends: { retention: series(62, 2), puzzleRating: series(1480, 12), sparringAccuracy: series(70, 1), lichessRating: series(1600, 4),
            calibratedRating: calibration.calibratedRating === null ? [] : [{date:iso(now()).slice(0,10),value:calibration.calibratedRating}] },
          kpis: [
            { id: 'BO-01', label: 'Opening recall (first try)', current: 71, target: 90, unit: '%', better: 'HIGHER' },
            { id: 'BO-03', label: 'Middlegame blunders per game', current: 1.4, target: null, unit: '', better: 'LOWER' },
            { id: 'BO-06', label: 'Impulsive-blitz flags per game', current: 0.8, target: 0, unit: '', better: 'LOWER' },
            { id: 'BO-08', label: 'Takeback rate', current: 0, target: 0, unit: '%', better: 'LOWER' },
            { id: 'BO-09', label: 'Plan days per week', current: 4, target: 5, unit: 'days', better: 'HIGHER' },
          ],
          readiness: 54,
        };
      },
      async day30Proposals() { return day30 ? { ...day30, proposals: day30.proposals.map((p) => ({ ...p })) } : null; },
      async acceptDay30(o = {}) {
        if (!day30) throw new Error('There are no KPI target proposals waiting (Day 30 not reached, or already decided)');
        const written = day30.proposals.filter((p) => !o.acceptedIds || o.acceptedIds.includes(p.kpiId)).map((p) => `target-${p.kpiId}`);
        day30 = null;
        return written;
      },
      async maintenance() { return { monthly: { ran: false as const, reason: 'NOT_DUE' as const }, day30: day30 ? { ...day30 } : null }; },
      async selfReport(format) {
        const d = await svc.analytics.warRoom(30);
        const md = ['# Chess Instinct — self-report', '', `Readiness: ${d.readiness}/100`, '', '## KPIs', ...d.kpis.map((k) => `- ${k.id} ${k.label}: ${k.current ?? '—'}${k.unit} (target ${k.target ?? 'set at day 30'})`)].join('\n');
        if (format === 'md') return { fileName: 'self-report.md', mime: 'text/markdown', data: md };
        const blocks: PdfBlock[] = [{ kind: 'h1', text: 'Chess Instinct — self-report' }, { kind: 'p', text: `Readiness: ${d.readiness}/100` },
          { kind: 'table', header: ['KPI', 'Measure', 'Now', 'Target'], rows: d.kpis.map((k) => [k.id, k.label, String(k.current ?? '—'), String(k.target ?? 'day 30')]) }];
        return { fileName: 'self-report.pdf', mime: 'application/pdf', data: buildPdf(blocks, { title: 'Chess Instinct self-report' }) };
      },
    },

    backup: {
      async export() {
        const payload = JSON.stringify({ schema: 1, exportedAt: iso(now()), games: [...games.values()].map((g) => g.view), settings });
        return { fileName: `chessboom-backup-${iso(now()).slice(0, 10)}.gfbak`, bytes: new TextEncoder().encode(payload) };
      },
      async restore(file) {
        try {
          const data = JSON.parse(new TextDecoder().decode(file)) as { schema?: number };
          if (data.schema !== 1) return { ok: false, message: 'This backup is from an unsupported version.' };
          return { ok: true, message: 'Backup restored.' };
        } catch { return { ok: false, message: 'This file is not a Chess Instinct backup.' }; }
      },
      async deleteAllData(o) {
        if (activeGame() && !o?.resignActiveGame) throw Object.assign(new Error('Resign your game in progress first: Delete all data would end it, and that is recorded as a loss. Nothing was changed.'), { code: 'ACTIVE_GAME_IN_PROGRESS' });
        games.clear();
        reports.length = 0;
        journal.length = 0;
        failed.clear();
        doneSteps.clear();
        lichess = { signedIn: false, username: null, online: online(), lastSyncAt: null };
        calibration = {
          benchmarkDone: false, assessmentGamesPlayed: 0, assessmentGamesRequired: 4, provisional: true, puzzleTestDone: false, levelCheckDone: false, levelCheckSkipped: false,
          rating: 1608, calibratedRating: null, puzzleRating: null, baselineStartedAt: null, seedRating: 1608,
        };
        tournament = null;
        woodpecker = { ...emptyWoodpecker };
        roundHistory.length = 0;
        settings.woodpeckerCooldownHours = DEFAULT_SETTINGS.woodpecker_cooldown_hours;
      },
    },

    settings: {
      async get() { return { ...settings }; },
      async update(patch) {
        if (patch.woodpeckerCooldownHours !== undefined && !isWoodpeckerCooldownHours(patch.woodpeckerCooldownHours)) {
          throw new Error('Choose a whole number from 48 to 72 hours.');
        }
        settings = { ...settings, ...patch }; return { ...settings };
      },
      async engineStatus() { return { primary: 'STOCKFISH_NATIVE', nativeOk: true, wasmFallbackActive: false, lc0Enabled: false, lc0Mode: 'OFF', benchmarkNps: calibration.benchmarkDone ? budgets.benchmarkNps : undefined, measuredAt: calibration.benchmarkDone ? budgets.measuredAt : undefined }; },
      async licences() {
        return {
          app: { name: APP_NAME, licence: 'GPL-3.0-or-later' },
          sourceUrl: 'https://github.com/ahilsakthi/Chess-Instinct',
          thirdParty: [
            { name: 'Stockfish', licence: 'GPL-3.0' }, { name: 'Lc0 / Maia (if enabled)', licence: 'GPL-3.0 (weights: check licence)' },
            { name: 'chessground', licence: 'GPL-3.0-or-later' }, { name: 'chessops', licence: 'GPL-3.0-or-later' },
            { name: 'React', licence: 'MIT' }, { name: 'zustand', licence: 'MIT' }, { name: 'ts-fsrs', licence: 'MIT' },
            { name: 'Lichess puzzle database', licence: 'CC0' },
          ],
        };
      },
    },
  };

  const files: AppServices['files'] = {
    async exportBackup() { const b = await svc.backup.export(); return handOff(b.bytes, b.fileName, 'saveAs', 'application/octet-stream'); },
    async exportSelfReport(format) {
      const r = await svc.analytics.selfReport(format);
      return handOff(typeof r.data === 'string' ? new TextEncoder().encode(r.data) : r.data, r.fileName, 'share', r.mime);
    },
    async exportExplanationReports() {
      const pending = reports.filter((r) => !r.exported);
      if (pending.length === 0) return { ok: false, via: 'share' as const, fileName: 'explanation-reports.md', count: 0, error: 'There are no new explanation reports to share.' };
      const text = ['# Explanation reports', ...pending.map((r) => `- ${r.at} move=${r.moveId ?? '-'} templates=${r.templateIds.join(',')} note=${r.note}`)].join('\n');
      const out = await handOff(new TextEncoder().encode(text), 'explanation-reports.md', 'share', 'text/markdown');
      if (out.ok) pending.forEach((r) => { r.exported = true; });
      return { ...out, count: pending.length };
    },
    async exportGamePgn(gameId) {
      const g = games.get(gameId);
      if (!g || g.view.status !== 'COMPLETED') return { ok: false, via: 'share' as const, fileName: '', error: 'Only a finished game can be exported.' };
      const sans = g.moves.map((m, i) => `${i % 2 === 0 ? `${i / 2 + 1}. ` : ''}${m.san}`).join(' ');
      return handOff(new TextEncoder().encode(`[Event "Chess Instinct demo"]\n[Result "${g.view.result}"]\n\n${sans} ${g.view.result}\n`), `game-${gameId}.pgn`, 'share', 'application/x-chess-pgn');
    },
  };
  const puzzlePack: AppServices['puzzlePack'] = {
    progress: () => pack,
    subscribe(cb) { packListeners.add(cb); return () => { packListeners.delete(cb); }; },
  };

  function strip(p: Puzzle & { solution: string[]; mate?: boolean }): Puzzle {
    const { solution: _s, mate: _m, ...rest } = p;
    return rest;
  }
  return Object.assign(svc, { files, puzzlePack, syncReminders: async (_askPermission?: boolean): Promise<void> => undefined });
}
