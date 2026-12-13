// Play: one big Play button. The opponent is Automatic (adaptive, see domain/adaptiveOpponent.ts) unless the player picks a
// rating himself; time control and colour live behind a collapsed "Options" row. Specialist modes are under Train > Special games.
import { useEffect, useState } from 'react';
import { useServices } from '../../ui/ServicesContext';
import { APP_NAME } from '../../shared/branding';
import { useStartGame } from '../../ui/useStartGame';
import type { BotGameView, LiveGameView } from '../../ui/services';
import { BotGame } from './BotGame';
import { ErrorNote, Loading, Screen } from '../../components/common/ui';
import { LiveGame } from './LiveGame';
import { GameOptions, resolveColor, timeControlOf, useAdaptiveOpponent, useGameOptions } from './gameOptions';
import { MAX_MANUAL_ELO, MIN_MANUAL_ELO, MIN_OFFSET, OFFSET_DELTA, START_OFFSET } from '../../domain/adaptiveOpponent';
import { BOT_PRESETS } from '../../domain/practice';
import { errorText } from '../../ui/hooks';
import { botLabel } from './botLabels';
import { WatchGame } from './WatchGame';

export function PlayScreen() {
  const s = useServices();
  const [active, setActive] = useState<LiveGameView | null | undefined>(undefined);
  const [bot, setBot] = useState<BotGameView | null>(null);
  const [loadError,setLoadError] = useState<string | null>(null);
  const load = () => { setLoadError(null); return s.gameService.getActiveGame().then(setActive, (e: unknown) => setLoadError(errorText(e))); };
  // On mount (and on every return to this tab) lock the player into an active game (§6.1.1).
  useEffect(() => {
    void load();
    void s.lichess.bot.current().then((b) => setBot(b && b.ongoing ? b : null), () => setBot(null));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (loadError) return <Screen title="Play"><ErrorNote error={loadError} /><button type="button" className="btn btn-primary" onClick={() => void load()}>Try again</button></Screen>;
  if (active === undefined) return <Screen title="Play"><Loading /></Screen>;
  if (active) return <LiveGame key={active.id} initial={active} onExit={() => setActive(null)} />;
  if (bot) return <BotGame key={bot.lichessGameId} initial={bot} onExit={() => setBot(null)} />;
  return <GameSetup onStarted={() => void load()} />;
}

/** Rating the slider starts on when the player first switches from Automatic: his own rating, rounded to 25. */
const sliderStart = (rating: number): number => Math.min(MAX_MANUAL_ELO, Math.max(MIN_MANUAL_ELO, Math.round(rating / 25) * 25));
const beginnerBots = BOT_PRESETS.filter(bot => bot.rating < 1800 && !bot.fullStrength);
const strongerBots = BOT_PRESETS.filter(bot => !beginnerBots.includes(bot));

function GameSetup({ onStarted }: { onStarted(): void }) {
  const s = useServices();
  const { start, busy, error } = useStartGame();
  const [manualElo, setManualElo] = useState<number | null>(null);
  const { opponent, rating, auto, error: opponentError, reload } = useAdaptiveOpponent(manualElo);
  const o = useGameOptions();
  const [botId, setBotId] = useState<string | null>(s.learning ? 'pip' : null);
  const selectedBot = BOT_PRESETS.find((b) => b.id === botId);
  const [watching,setWatching] = useState(false);
  const onStart = async () => {
    if (selectedBot) {
      await start({ mode: 'COACHING', casualBotId: selectedBot.id,
        engineProfile: selectedBot.fullStrength ? 'LADDER_HARD_APEX' : strongerBots.includes(selectedBot) ? 'LADDER_CLUB_PLUS' : 'LADDER_SPARRING_HUMANLIKE',
        engineStrengthCap: selectedBot.fullStrength ? undefined : selectedBot.rating,
        playerColor: resolveColor(o.color), timeControl: timeControlOf(o), touchMoveStrict: o.touch });
      onStarted(); return;
    }
    if (!opponent) return;
    await start({ mode: 'SPARRING', engineProfile: opponent.profile, engineStrengthCap: opponent.strengthCap, playerColor: resolveColor(o.color), timeControl: timeControlOf(o), touchMoveStrict: o.touch });
    onStarted();
  };
  if (watching && s.watch) return <WatchGame watch={s.watch} onBack={() => setWatching(false)} />;
  return (
    <Screen title={APP_NAME}>
      <div className="hero">
        <button type="button" className="btn btn-primary btn-hero" disabled={busy || (!selectedBot && !opponent)} onClick={() => void onStart()}>Play</button>
        <p className="hero-note muted">{selectedBot ? botLabel(selectedBot) : opponent ? opponent.strengthCap === undefined ? 'Opponent strength: full engine strength' : `Opponent strength: about ${manualElo ?? Math.round(opponent.approxElo / 50) * 50}` : ' '}</p>
      </div>
      {s.learning && <section className="card" aria-label="Practice bots"><h2>Choose a bot</h2>
        <div className="bot-choices" role="radiogroup" aria-label="Choose a bot">{beginnerBots.map((bot) => <button type="button" role="radio" aria-checked={botId === bot.id} key={bot.id}
          className={`choice${botId === bot.id ? ' selected' : ''}`} onClick={() => setBotId(bot.id)}>
          <strong>{bot.name} · {bot.rating}</strong><span className="small muted">{botId === bot.id ? 'Selected' : `Level ${bot.unlockLevel}`}</span>
        </button>)}</div>
        <label className="field">Stronger bots
          <select value={selectedBot && strongerBots.includes(selectedBot) ? selectedBot.id : ''} onChange={e => setBotId(e.target.value)}>
            <option disabled value="">1800 – Max</option>
            {strongerBots.map(bot => <option key={bot.id} value={bot.id}>{botLabel(bot)}</option>)}
          </select>
        </label>
        {selectedBot && <p className="small muted">{selectedBot.personality} 3 take-backs · First hint free</p>}
        <button type="button" className="link-btn" onClick={() => setBotId(botId ? null : 'pip')}>{botId ? 'Other computer settings' : 'Back to practice bots'}</button>
      </section>}
      {!selectedBot && <section className="card" aria-label="Opponent strength">
        <h3>Opponent</h3>
        <div className="chip-row" role="radiogroup" aria-label="Opponent strength">
          <button type="button" role="radio" aria-checked={manualElo === null} className={`chip${manualElo === null ? ' selected' : ''}`}
            onClick={() => setManualElo(null)}>Automatic</button>
          <button type="button" role="radio" aria-checked={manualElo !== null} className={`chip${manualElo !== null ? ' selected' : ''}`}
            onClick={() => setManualElo(sliderStart(rating))}>Pick a rating</button>
        </div>
        {/* The rule in numbers, built from the ladder's own constants so the sentence cannot drift from the behaviour. */}
        {manualElo === null ? (
          <p className="small muted">
            {`Starts ${START_OFFSET} above you · Minimum +${MIN_OFFSET}. Win +${OFFSET_DELTA.WIN} · Draw +${OFFSET_DELTA.DRAW} · Loss −${Math.abs(OFFSET_DELTA.LOSS)}${auto ? auto.strengthCap === undefined ? '. Full strength' : `. Now ≈ ${Math.round(auto.approxElo / 50) * 50}` : ''}.`}
          </p>
        ) : (
          <>
            <label className="field" htmlFor="opponent-elo">Opponent rating: <strong>{manualElo}</strong>
              <input id="opponent-elo" type="range" min={MIN_MANUAL_ELO} max={MAX_MANUAL_ELO} step={5} value={manualElo}
                onChange={(e) => setManualElo(Number(e.target.value))} />
            </label>
            {s.learning && <p className="small muted">For easier games, choose Pip, Milo or Luna above.</p>}
          </>
        )}
      </section>}
      <GameOptions o={o} />
      {(s.gameService.commitLocalMove || s.watch) && <details className="options"><summary>More ways to play</summary><div className="options-body">
        {s.gameService.commitLocalMove && <button type="button" className="btn" disabled={busy} onClick={() => void start({ localPlayerGame: true,mode: 'COACHING',engineProfile: 'LADDER_SPARRING_HUMANLIKE',playerColor: 'WHITE',timeControl: timeControlOf(o),touchMoveStrict: o.touch }).then(onStarted)}>Two players on this phone</button>}
        {s.watch && <button type="button" className="btn" onClick={() => setWatching(true)}>Watch two computers</button>}
      </div></details>}
      <ErrorNote error={opponentError} />
      {opponentError && <button type="button" className="btn" onClick={reload}>Retry opponent</button>}
      <ErrorNote error={error} />
    </Screen>
  );
}
