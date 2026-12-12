// Human-Killer Novelty Lab as a background job (FR-OPEN-08, M-7). The scan itself is the paginated, best-first
// NoveltyScan in domain/openingsLab.ts; this wrapper adds what a long Explorer + engine job needs on a phone:
//   - it returns at once (start) and runs page by page, yielding to the event loop between pages, so the UI never blocks;
//   - progress (lookups, lines found) can be polled, partial results are kept, and the notification's Cancel stops it;
//   - the fair-play lock is re-checked before every page (a live game that starts meanwhile aborts the job);
//   - online-only, needs the Lichess token (the Explorer requires it).
import type { Db, TimeSource } from '../shared/platform';
import { APP_NAME } from '../shared/branding';
import type { AnalysisProvider, ExplorerPort } from '../shared/ports';
import type { DeviceBudgets } from '../shared/types';
import * as cal from '../domain/calibration';
import * as lab from '../domain/openingsLab';
import type { NoveltyLine } from '../ui/services';
import type { BackgroundJobs, BackgroundJobScope } from './backgroundJobs';
import { JobCancelledError } from './backgroundJobs';

export type NoveltyJobState = 'IDLE' | 'RUNNING' | 'DONE' | 'CANCELLED' | 'FAILED';
export interface NoveltyJobStatus {
  state: NoveltyJobState;
  /** The ECO code / moves / FEN the player entered. */
  root: string | null;
  lookups: number;
  found: number;
  /** Lines found so far (final once state is not RUNNING). */
  lines: NoveltyLine[];
  /** DONE only: true when the whole subtree was scanned, false when the lookup budget ended it. */
  complete: boolean;
  message: string | null;
}

export interface NoveltyJobDeps {
  db: Db;
  time: TimeSource;
  explorer: ExplorerPort | null | undefined;
  analysis: AnalysisProvider | null | undefined;
  isOnline(): Promise<boolean>;
  hasLichessToken?(): Promise<boolean>;
  /** Throws while a live game forbids engine output (Invariant 5, FR-LICH-09). */
  assertAnalysisAllowed?(what: string): Promise<void>;
  budgets(): DeviceBudgets | undefined;
  jobs?: BackgroundJobs | null;
  /** Hands control back between pages (default: macrotask). */
  yieldFn?: () => Promise<void>;
  scanOptions?: Partial<Pick<lab.NoveltyOptions, 'maxLookups' | 'pageLookups' | 'maxPly' | 'bandUp'>>;
}

const IDLE: NoveltyJobStatus = { state: 'IDLE', root: null, lookups: 0, found: 0, lines: [], complete: false, message: null };
const macrotask = () => new Promise<void>((r) => setTimeout(r, 0));
const toLines = (rep: lab.NoveltyScanReport): NoveltyLine[] =>
  rep.lines.map((l) => ({ sanLine: l.sanLine, evalCp: l.evalCp, scorePct: l.scorePct, games: l.games, playerColor: l.playerColor }));

export class NoveltyJobs {
  private st: NoveltyJobStatus = { ...IDLE };
  private running: Promise<NoveltyJobStatus> | null = null;
  constructor(private readonly d: NoveltyJobDeps) {}

  status(): NoveltyJobStatus { return { ...this.st, lines: [...this.st.lines] }; }

  /** Stops the running scan after the current lookup; the lines found so far stay available. */
  cancel(): void { this.cancelFlag = true; }
  private cancelFlag = false;

  /**
   * Validates the preconditions, then starts the scan in the background and returns the RUNNING status. Throws a plain
   * Error with a player-readable message when the scan cannot start (offline, signed out, live game, bad root).
   */
  async start(ecoRoot: string): Promise<NoveltyJobStatus> {
    const d = this.d;
    if (this.st.state === 'RUNNING') throw new Error('A Novelty Lab scan is already running.');
    if (!(await d.isOnline())) throw new Error('The Novelty Lab needs internet (it reads the Lichess Opening Explorer). Nothing was scanned; your training is unaffected.');
    if (!d.explorer || !(await d.hasLichessToken?.())) throw new Error('Sign in with Lichess first: the Opening Explorer needs your free Lichess account.');
    await d.assertAnalysisAllowed?.('The Novelty Lab');
    const root = lab.resolveEcoRoot(ecoRoot); // throws a readable NoveltyInputError for bad input
    const playerColor = await lab.repertoireColorAt(d.db, root.fen);
    const playerRating = await cal.currentRating(d.db);
    this.cancelFlag = false;
    this.st = { ...IDLE, state: 'RUNNING', root: ecoRoot };
    const explorer = d.explorer;
    const run = async (job?: BackgroundJobScope): Promise<NoveltyJobStatus> => {
      const scan = new lab.NoveltyScan(ecoRoot, {
        explorer, analysis: d.analysis ?? null, playerRating, playerColor, limits: d.budgets()?.perMode.ANALYSIS ?? { depth: 14 }, ...d.scanOptions,
        guard: () => { job?.guard(); if (this.cancelFlag) throw new JobCancelledError('CANCELLED'); },
        onProgress: (p) => {
          this.st.lookups = p.lookups; this.st.found = p.found;
          job?.update({ progress: p.lookups, total: d.scanOptions?.maxLookups ?? 400, text: `Novelty Lab: ${p.found} lines found` });
        },
      });
      try {
        for (;;) {
          await d.assertAnalysisAllowed?.('The Novelty Lab'); // live game started meanwhile → stop
          const page = await scan.runPage();
          this.st.lines = toLines(scan.report());
          if (page.done) break;
          await (d.yieldFn ?? macrotask)();
        }
        const rep = scan.report();
        if (rep.lookups <= 1 && !rep.complete && rep.lines.length === 0) {
          return (this.st = { ...this.st, state: 'FAILED', lines: [], message: 'Lichess did not answer (offline, signed out or rate-limited). Try the scan again later.' });
        }
        return (this.st = { ...this.st, state: 'DONE', lines: toLines(rep), lookups: rep.lookups, found: rep.lines.length, complete: rep.complete,
          message: rep.complete ? null : 'Stopped at the lookup limit; these are the best lines found so far.' });
      } catch (e) {
        const lines = toLines(scan.report());
        if (e instanceof JobCancelledError) {
          return (this.st = { ...this.st, state: 'CANCELLED', lines, found: lines.length, message: e.reason === 'TIMEOUT' ? 'Android paused the scan; run it again to continue.' : 'Cancelled. Lines found so far are shown.' });
        }
        return (this.st = { ...this.st, state: 'FAILED', lines, found: lines.length, message: e instanceof Error ? e.message : String(e) });
      }
    };
    this.running = d.jobs ? d.jobs.run({ title: APP_NAME, text: 'Novelty Lab scan' }, run).catch((e: unknown) => {
      return (this.st = { ...this.st, state: 'FAILED', message: e instanceof Error ? e.message : String(e) });
    }) : run();
    return this.status();
  }

  /** Resolves with the final status of the current / last scan (used by the blocking noveltyScan() compatibility call). */
  async wait(): Promise<NoveltyJobStatus> { await this.running; return this.status(); }
}
