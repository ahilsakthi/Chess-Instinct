// Live game screen: IronChessboard in LIVE/COACHING mode, clocks, pause overlay (D-17), resign, result.
// Invariant 2: there is no move-reversal control anywhere on this screen.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ClaimableDraw } from '../../shared/ports';
import { turnOf } from '../../ui/chess';
import { errorText, newClientId, useAppLifecycle, useAsync, useKeepAwake, useNow } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { useNav } from '../../ui/stores';
import type { CoachingPause, LiveGameView, RouteName, TortureFeedbackView } from '../../ui/services';
import { pieceCount } from '../../ui/chess';
import { playUci } from '../../domain/drawRules';
import { IronChessboard } from '../../components/board/IronChessboard';
import { Clocks, displayedMs } from '../../components/board/Clocks';
import { PauseOverlay } from '../../components/board/PauseOverlay';
import { EngineFallbackBanner } from '../../components/board/EngineFallbackBanner';
import { ConfirmButton } from '../../components/common/ui';
import { Guidance, GAME_HINTS } from '../../components/board/Guidance';
import { endgameGoal, stateLine, watchLine } from '../../domain/guidance';
import { OnlyMoveSprint } from './OnlyMoveSprint';
import { gameCountsAsFinished, useOnceWhen, useStepCompletion } from '../../ui/useStepCompletion';
import { useGameEndFeedback } from '../../components/board/GameFeedback';
import { LiveScoresheet } from '../../components/board/LiveScoresheet';

/** Only teaching modes may show chess advice; tournament games keep the player's decisions unaided. */
const TEACHING_MODES = new Set(['COACHING', 'ENDGAME']);

/** FR-OPEN-10: the Opening-to-Middlegame Bridge lasts 15 moves each (matches BRIDGE_CAP_PLIES in gameService). */
const BRIDGE_CAP_MOVES = 15;

const RESULT_TEXT: Record<string, string> = {
  CHECKMATE: 'Checkmate', STALEMATE: 'Stalemate', INSUFFICIENT_MATERIAL: 'Draw — not enough pieces to mate', RESIGNATION: 'Resigned',
  THREEFOLD_CLAIM: 'Draw claimed (threefold repetition)', FIFTY_MOVE_CLAIM: 'Draw claimed (50-move rule)', FIVEFOLD: 'Draw — fivefold repetition',
  SEVENTY_FIVE_MOVE: 'Draw — 75-move rule', TIMEOUT_VS_INSUFFICIENT_MATERIAL: 'Draw — time ran out, but the other side cannot mate', BRIDGE_CAP: 'The exercise ends after 15 moves each. Review it to see where the position stood.',
  ABORT_BEFORE_FIRST_MOVE: 'Game aborted. No win or loss.',
};

/** Which plan step a finished game fulfils (PM-08). A sparring game is the SPARRING step, or the Stamina focus when that is already done. */
const FOCUS_ROUTE_FOR_MODE: Partial<Record<LiveGameView['mode'], RouteName>> = { ENDGAME: 'endgames', BRIDGE: 'openings', LINE_TEST: 'openings', CHAOS: 'middlegame' };

/** Where "Done" returns: a game started from a Train screen or the level check goes back there, not to the Play tab (PM-21). */
export function doneDestination(g: Pick<LiveGameView, 'mode' | 'engineProfile'>): { route: RouteName; params: Record<string, string> } | null {
  switch (g.mode) {
    case 'CALIBRATION': return { route: 'calibration', params: { from: 'today' } };
    case 'ENDGAME': return { route: 'endgames', params: {} };
    case 'LINE_TEST': return { route: 'openings', params: { tab: 'debrief' } };
    case 'BRIDGE': return { route: 'openings', params: {} };
    case 'CHAOS': return { route: 'middlegame', params: { tab: 'chaos' } };
    case 'COACHING': case 'TORTURE': case 'SWINDLE': case 'CONVERSION': case 'FATIGUE': return { route: 'modes', params: {} };
    default: return g.engineProfile === 'BOA' || g.engineProfile === 'PRACTICAL_NIGHTMARE' ? { route: 'modes', params: {} } : null;
  }
}

/** Plain-English reason under the result. A flag fall reads from the player's side (PM-07); never a raw code. */
export function resultText(reason: string | undefined, result: LiveGameView['result'], playerColor: LiveGameView['playerColor']): string {
  if (reason === 'TIME_FORFEIT') return (result === '1-0') === (playerColor === 'WHITE') ? 'The opponent ran out of time' : 'You ran out of time';
  if (!reason) return '';
  return RESULT_TEXT[reason] ?? reason.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());
}

/** The position after `uci`, for drawing the player's move before the service confirms it; null when the move is illegal. */
function optimisticFen(fen: string, uci: string): string | null {
  try { return playUci(fen, uci); } catch { return null; }
}

export function LiveGame({ initial, onExit }: { initial: LiveGameView; onExit(): void }) {
  const s = useServices();
  const go = useNav((n) => n.go);
  const setLocked = useNav((n) => n.setLocked);
  const [game, setGame] = useState(initial);
  const liveRoot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Setup and the board share the Play scroll container. Reveal both clocks before
    // the first paint, then let the player scroll freely during moves and sync updates.
    const main = liveRoot.current?.closest('main');
    if (main) main.scrollTop = 0;
  }, [initial.id]);
  const [judgment, setJudgment] = useState<string | null>(null);
  const [coaching, setCoaching] = useState<CoachingPause | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resync, setResync] = useState(0);
  /** The player's move as drawn on the board while the engine is still thinking (display only; see onMove). */
  const [pending, setPending] = useState<{ fen: string; uci: string } | null>(null);
  const [tb, setTb] = useState<TortureFeedbackView | null>(null);
  const [sprint, setSprint] = useState(false);
  const [casualHint, setCasualHint] = useState<{ san: string; from: string; to: string; free: boolean } | null>(null);
  const [drawReply, setDrawReply] = useState<string | null>(null);
  const [endingResult, setEndingResult] = useState<string | null>(null);
  const [premovesEnabled,setPremovesEnabled]=useState(false),[premoveReset,setPremoveReset]=useState(0);
  useEffect(()=>{setPremovesEnabled(false);setPremoveReset((n)=>n+1);},[game.id,initial.id]);
  const prefs = useAsync(() => s.settings.get(), []);
  const active = game.status === 'ACTIVE';
  const fatigueSprintAvailable = game.mode === 'FATIGUE' && game.status === 'COMPLETED' && game.result !== '*' &&
    game.terminationReason !== 'ABORT_BEFORE_FIRST_MOVE';
  useGameEndFeedback(game.id,game.status);
  useEffect(() => {
    if (active || game.mode !== 'ENDGAME' || !s.practice) return;
    let alive = true;
    const key = (fen: string) => fen.split(' ').slice(0, 4).join(' ');
    const drill = s.practice.endgameDrills().find((d) => d.playerColor === game.playerColor && key(d.fen) === key(game.startingFen));
    if (drill) void s.practice.endgameResult(drill.id, game.id).then((r) => { if (alive) setEndingResult(r.message); }, () => undefined);
    return () => { alive = false; };
  }, [active, game.id, game.mode, game.playerColor, game.startingFen, s.practice]);
  // Plan step (PM-08): ticked only when the game is really finished (COMPLETED, not an early resignation).
  const finish = useStepCompletion();
  useOnceWhen(!game.localPlayerGame && gameCountsAsFinished(game), () => {
    const route = FOCUS_ROUTE_FOR_MODE[game.mode];
    if (route) void finish('FOCUS', { target: route });
    else if (game.mode === 'SPARRING') void finish('SPARRING').then((k) => (k ? null : finish('FOCUS', { target: 'play' })));
  });
  // Frozen clock on an active game (after backgrounding or an app restart) ⇒ show the pause overlay.
  // The COACHING autopsy hold also freezes the clock, but then the autopsy overlay (not the pause overlay) is shown.
  const paused = active && !game.clock.runningSince && !coaching;

  useEffect(() => { setLocked(active); return () => setLocked(false); }, [active, setLocked]);
  // L-2: honours the Settings switch; native KeepAwake plugin on the phone (platform/keepAwake.ts).
  useKeepAwake(active, !prefs.loading && (prefs.data?.keepAwake ?? true));
  useAppLifecycle({
    onBackground: () => { setPremoveReset((n)=>n+1);if (active && game.clock.runningSince) void s.gameService.pause(game.id, 'BACKGROUNDED').then(setGame, () => undefined); },
    onForeground: () => { void s.gameService.getActiveGame().then((g) => { if (g && g.id === game.id) setGame(g); }, () => undefined); },
  }, active);

  const run = async (fn: () => Promise<void>) => {
    setPremoveReset((n)=>n+1);
    setBusy(true); setError(null);
    try { await fn(); } catch (e) {setPremoveReset((n)=>n+1);setError(errorText(e)); setResync((n) => n + 1); } finally { setBusy(false); }
  };

  // The board must show the player's move the moment it is released, not after the engine has replied. `commitMove` plays
  // the move, waits for the engine's answer, saves and returns the new position, so the confirmed position arrives a second
  // or more later on a phone. `pending` is that move applied locally for display only; the service result replaces it, and a
  // rejected move drops it and snaps the board back to the last confirmed position.
  const onMove = (uci: string) => {
    setCasualHint(null);
    setDrawReply(null);
    const shown = optimisticFen(game.fen, uci);
    if (shown) setPending({ fen: shown, uci });
    void run(async () => {
      try {
        const commit = game.localPlayerGame ? s.gameService.commitLocalMove : s.gameService.commitMove;
        if (!commit) throw new Error('Two-player play could not open. Try reopening the app.');
        const r = await commit({ gameId: game.id, uci, clientMoveId: newClientId(), clientTimeSpentMs: 0 });
        setGame(r.game);
        const note = r.coaching?.autopsy;
        if (note?.factSheet.is_near_equal) {
          setJudgment(`${note.rendered.layer1_tactical_refutation} ${note.rendered.layer2_positional_cause}`);
        } else {
          setJudgment(null);
          if (r.coaching) setCoaching(r.coaching);
        }
        // Endgame practice is a teaching drill: exact tablebase feedback after each move (FR-END-02). Never in tournament modes.
        if (r.game.mode === 'ENDGAME' && pieceCount(r.game.fen) <= 7) {
          void s.training.endgames.tortureFeedback(r.game.id).then(setTb, () => setTb(null));
        }
      } finally { setPending(null); }
    });
  };
  const onClaim = (rule: ClaimableDraw) => run(async () => setGame(await s.gameService.claimDraw(game.id, rule)));
  const onResign = () => run(async () => setGame(await s.gameService.resign(game.id)));
  const onResume = () => run(async () => setGame(await s.gameService.resume(game.id)));

  // M-9 / FR-OPEN-10: the Bridge exercise ends by itself after 15 moves each, with no result (this is not a takeback).
  const isBridge = game.mode === 'BRIDGE';
  const bridgeMovesDone = game.moves.filter((m) => m.side === game.playerColor).length;
  const bridgeCapReached = isBridge && game.moves.length >= BRIDGE_CAP_MOVES * 2;
  useEffect(() => {
    if (!active || !bridgeCapReached || coaching) return;
    void s.gameService.endBridgeAtCap(game.id).then(setGame, (e: unknown) => setError(errorText(e)));
  }, [active, bridgeCapReached, coaching, game.id, s]);

  const last = game.moves[game.moves.length - 1];
  const turn = turnOf(game.fen);
  // What the board draws: the optimistic move while it is in flight, otherwise the confirmed position.
  const boardFen = pending?.fen ?? game.fen;
  const boardLast: [string, string] | undefined = pending
    ? [pending.uci.slice(0, 2), pending.uci.slice(2, 4)]
    : last ? [last.uci.slice(0, 2), last.uci.slice(2, 4)] : undefined;
  // When the running clock reaches zero the game must end by itself: ask the game service to settle it (it ends the game on
  // time, or changes nothing if the clock still has time left, and then the timer is set again).
  const [clockTick, setClockTick] = useState(0);
  useEffect(() => {
    if (!active || !game.clock.runningSince || !s.gameService.checkClock) return;
    const left = displayedMs(game.clock, turn, turn, Date.now(), game.status);
    const h = setTimeout(() => {
      void s.gameService.checkClock?.(game.id).then((g) => { setGame(g); setClockTick((n) => n + 1); }, () => setClockTick((n) => n + 1));
    }, Math.max(500, left + 400));
    return () => clearTimeout(h);
  }, [active, game.clock.runningSince, game.clock.whiteMs, game.clock.blackMs, game.status, game.id, turn, clockTick, s]);
  const isCoaching = game.mode === 'COACHING' && !game.localPlayerGame;
  const teaching = TEACHING_MODES.has(game.mode) && !game.localPlayerGame;
  const premoveEligible=!!game.casual && game.mode==='COACHING' && !game.localPlayerGame;

  // A level-named opponent ("hard") belongs in a level label, not where a player's name goes.
  const levelName = /^(easy|medium|hard|expert|beginner|club)$/i.test(game.opponentName.trim()) ? game.opponentName.trim().toLowerCase() : null;
  const now = useNow(!!game.clock.runningSince, 1000);
  const msLeft = displayedMs(game.clock, game.playerColor, turn, now, game.status);

  if (sprint && fatigueSprintAvailable) return <div className="live-game"><OnlyMoveSprint onDone={onExit} /></div>;

  return (
    <div ref={liveRoot} className="live-game" style={{ overflowAnchor: 'none' }}>
      {!game.localPlayerGame && <EngineFallbackBanner active={game.engineFallback} />}
      {isBridge && <div className="live-head small muted">Move {Math.min(BRIDGE_CAP_MOVES, bridgeMovesDone + (active && turn === game.playerColor ? 1 : 0))} of {BRIDGE_CAP_MOVES}</div>}
      {levelName && <p className="small muted level-line">Level: {levelName}</p>}
      <Clocks gameId={game.id} notifyBoth={game.localPlayerGame} clock={game.clock} turn={turn} playerColor={game.localPlayerGame ? 'WHITE' : game.playerColor} status={game.status} opponentName={game.localPlayerGame ? 'Black' : levelName ? 'Them' : game.opponentName} playerName={game.localPlayerGame ? 'White' : 'You'} />
      <IronChessboard mode={isCoaching ? 'COACHING' : 'LIVE'} fen={boardFen} orientation={game.localPlayerGame ? 'WHITE' : game.playerColor} playerColor={game.localPlayerGame ? turn : game.playerColor}
        endFeedback={false}
        premoves={premoveEligible?{enabled:premovesEnabled && !game.touchMoveStrict && active && !paused && !coaching && !error,gameId:game.id,authoritativeFen:game.fen,authoritativeMoves:game.moves.length,resetKey:premoveReset+resync}:undefined}
        arrows={game.casual && casualHint ? [{ orig: casualHint.from, dest: casualHint.to, brush: 'green' }] : undefined}
        interactive={active && !paused && !busy && !coaching} lastMove={boardLast}
        onMove={(u) => void onMove(u)} resyncKey={resync} touchMoveStrict={game.touchMoveStrict}
        claimable={active ? game.claimable : []} onClaimDraw={(r) => void onClaim(r)}
        coaching={coaching} onLoadSandbox={(id) => s.coach.sandbox(id)} onResumeLive={() => void run(async () => { setGame(await s.gameService.resume(game.id)); setCoaching(null); })}
        onReport={(r) => s.coach.reportExplanation(r)} />
      {active && !coaching && !paused && (
        <div data-testid="turn-status">
          {game.mode === 'COACHING' && judgment && !busy && <p className="small judgment" role="status">{judgment}</p>}
          <Guidance
            positionKey={`${game.id}:${boardFen}`}
            state={game.localPlayerGame ? `${turn === 'WHITE' ? 'White' : 'Black'} to move.` : !teaching || game.casual ? (busy || turnOf(boardFen) !== game.playerColor ? 'Opponent to move.' : 'Your turn.') : game.mode === 'ENDGAME' ? endgameGoal(boardFen, game.playerColor) : stateLine({
              fen: boardFen, playerColor: game.playerColor, thinking: busy || turnOf(boardFen) !== game.playerColor,
              firstMove: game.moves.length === 0, msLeft,
            })}
            watch={teaching && !game.casual ? watchLine(boardFen, game.playerColor) : null}
            hint={GAME_HINTS}
            hintHidden={!teaching || !!game.casual}
          />
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <LiveScoresheet game={game} />
      {game.casual && active && !coaching && !paused && <div className="casual-help">
        {premoveEligible && <><label className="toggle"><input type="checkbox" checked={premovesEnabled && !game.touchMoveStrict} disabled={game.touchMoveStrict} onChange={(e)=>setPremovesEnabled(e.target.checked)}/> Premoves</label><p className="small muted">{game.touchMoveStrict?'Premoves are unavailable with touch-move.':'Queue one move while the bot thinks. It is checked after the reply.'}</p></>}
        <div className="row">
          {s.gameService.takeBack && <button type="button" className="btn" disabled={busy || game.casual.takeBacksRemaining === 0 || game.moves.length === 0} onClick={() => void run(async () => {
            const next = await s.gameService.takeBack!(game.id); setCasualHint(null); setCoaching(null); setGame(next);
          })}>Take back ({game.casual.takeBacksRemaining} left)</button>}
          {s.gameService.hint && <button type="button" className="btn" disabled={busy || turn !== game.playerColor} onClick={() => void run(async () => setCasualHint(await s.gameService.hint!(game.id)))}>Hint</button>}
        </div>
        {casualHint && <p className="small" role="status">Try {casualHint.san}. {casualHint.free ? 'Your first hint is free. Extra hints are counted at no cost.' : 'Extra hint counted. No charge.'}</p>}
        {game.casual.takeBacksRemaining === 0 && <p className="small muted">No take-backs left.</p>}
      </div>}
      {game.mode === 'ENDGAME' && tb && (
        <p className={`small ${tb.available ? (tb.resultKept === false ? 'error' : '') : 'muted'}`} role="status" aria-label="Tablebase feedback">
          {tb.message}
        </p>
      )}
      {active && !coaching && (
        <div className="row live-actions">
          {game.canAbortBeforeFirstMove && s.gameService.abortBeforeFirstMove && <ConfirmButton label="End without a result" confirmLabel="End game" prompt="End this game? No win or loss." onConfirm={() => run(async () => setGame(await s.gameService.abortBeforeFirstMove!(game.id)))} />}
          {game.casual && s.gameService.offerDraw && game.moves.length >= 20 && <button type="button" className="btn" disabled={busy || paused || turn !== game.playerColor} onClick={() => void run(async () => {
            setDrawReply(null);
            const reply = await s.gameService.offerDraw!(game.id);
            setGame(reply.game);
            if (!reply.accepted && reply.game.status === 'ACTIVE') setDrawReply('The bot declined the draw. Keep playing.');
          })}>Offer a draw</button>}
          {game.localPlayerGame && s.gameService.finishLocalGame ? <>
            <ConfirmButton label="Agree a draw" confirmLabel="Both agree" prompt="Do both players agree to a draw?" onConfirm={() => run(async () => setGame(await s.gameService.finishLocalGame!(game.id,{ kind: 'DRAW' })))} />
            <ConfirmButton label={`${turn === 'WHITE' ? 'White' : 'Black'} resigns`} confirmLabel="Resign" prompt={`Does ${turn === 'WHITE' ? 'White' : 'Black'} resign?`} onConfirm={() => run(async () => setGame(await s.gameService.finishLocalGame!(game.id,{ kind: 'RESIGN',side: turn })))} danger />
          </> : <ConfirmButton label="Resign" confirmLabel="Yes, resign" prompt="Resign this game? It counts as a loss." onConfirm={onResign} danger />}
        </div>
      )}
      {active && drawReply && <p className="small" role="status">{drawReply}</p>}
      {!active && (
        <div className="card result" role="status" aria-label="Game result">
          <h2>{game.result === '*' ? game.terminationReason === 'ABORT_BEFORE_FIRST_MOVE' ? 'Game ended' : 'Exercise complete' : game.result === '1/2-1/2' ? 'Draw' : game.localPlayerGame ? game.result === '1-0' ? 'White won' : 'Black won' : (game.result === '1-0') === (game.playerColor === 'WHITE') ? 'You won' : 'You lost'} · {game.result === '*' ? 'no result' : game.result}</h2>
          <p>{resultText(game.terminationReason, game.result, game.playerColor)}</p>
          {endingResult && <p>{endingResult}</p>}
          {fatigueSprintAvailable && (
            <div className="banner" role="status">
              <strong>Part 2:</strong> 20-minute only-move sprint.
              <div><button type="button" className="btn btn-primary" onClick={() => setSprint(true)}>Start the sprint</button></div>
            </div>
          )}
          <div className="row">
            <button type="button" className="btn btn-primary" onClick={() => go('review', { gameId: game.id, from: 'play' })}>Review this game</button>
            <button type="button" className="btn" onClick={() => { onExit(); const d = game.localPlayerGame || game.casual ? null : doneDestination(game); if (d) go(d.route, d.params); }}>Done</button>
          </div>
        </div>
      )}
      {paused && <PauseOverlay onResume={() => void onResume()} />}
    </div>
  );
}
