// Shared by Play and Special games: the adaptive opponent, and one collapsed "Options" row (time control, colour, touch-move).
import { useState } from 'react';
import type { Color, TimeControl } from '../../shared/types';
import { useAsync } from '../../ui/hooks';
import { useServices } from '../../ui/ServicesContext';
import { offsetFromOutcomes, opponentFor, opponentForTarget, outcomesFromGames, type AdaptiveOpponent } from '../../domain/adaptiveOpponent';
import { TIME_PRESETS } from './timeControls';

/**
 * The opponent for the next standard game. Auto (the default, `manualElo === null`) is strong for the player's rating and
 * adapts from their recent results; a rating the player picked plays at exactly that strength.
 */
export function useAdaptiveOpponent(manualElo: number | null = null): { opponent: AdaptiveOpponent | null; rating: number; auto: AdaptiveOpponent | null; error: string | null; reload(): void } {
  const s = useServices();
  const cal = useAsync(() => s.training.calibration.status(), []);
  const games = useAsync(() => s.gameService.listGames(400), []);
  const rating = cal.data?.rating ?? 1608;
  const error = cal.error ?? games.error;
  const reload = () => { cal.reload(); games.reload(); };
  if (!cal.data || !games.data || error) return { opponent: null, rating, auto: null, error, reload };
  const auto = opponentFor(rating, offsetFromOutcomes(outcomesFromGames(games.data)));
  return { opponent: manualElo === null ? auto : opponentForTarget(rating, manualElo), rating, auto, error, reload };
}

export interface GameOptionsState {
  presetIdx: number; setPresetIdx(i: number): void;
  useCustom: boolean; setUseCustom(b: boolean): void;
  custom: { min: number; inc: number }; setCustom(c: { min: number; inc: number }): void;
  color: Color | 'RANDOM'; setColor(c: Color | 'RANDOM'): void;
  touch: boolean; setTouch(b: boolean): void;
}

export function useGameOptions(): GameOptionsState {
  const s = useServices();
  const prefs = useAsync(() => s.settings.get(), []);
  const [presetIdx, setPresetIdx] = useState(3);
  const [useCustom, setUseCustom] = useState(false);
  const [custom, setCustom] = useState({ min: 30, inc: 15 });
  const [color, setColor] = useState<Color | 'RANDOM'>('RANDOM');
  const [touchPick, setTouch] = useState<boolean | null>(null);
  return { presetIdx, setPresetIdx, useCustom, setUseCustom, custom, setCustom, color, setColor, touch: touchPick ?? prefs.data?.touchMoveDefault ?? false, setTouch };
}

export function resolveColor(c: Color | 'RANDOM'): Color { return c === 'RANDOM' ? (Math.random() < 0.5 ? 'WHITE' : 'BLACK') : c; }

export function timeControlOf(o: GameOptionsState): TimeControl {
  if (o.useCustom) return { initialSec: o.custom.min * 60, incrementSec: o.custom.inc, preset: 'custom' };
  const { label: _l, classical: _c, note: _n, ...tc } = TIME_PRESETS[o.presetIdx]!;
  return tc;
}

/** Index of the first classical preset (the Fatigue Gauntlet is a full classical game, FR-TOUR-02). */
export const FIRST_CLASSICAL = TIME_PRESETS.findIndex((p) => p.classical);

export function GameOptions({ o, classicalOnly = false, startOpen = false }: { o: GameOptionsState; classicalOnly?: boolean; startOpen?: boolean }) {
  const idx = classicalOnly && !TIME_PRESETS[o.presetIdx]?.classical ? FIRST_CLASSICAL : o.presetIdx;
  return (
    <details className="options" open={startOpen || undefined}>
      <summary>Game settings</summary>
      <div className="options-body">
        <p className="options-label">Time</p>
        <div className="chip-row" role="radiogroup" aria-label="Time control">
          {TIME_PRESETS.map((p, i) => ({ p, i })).sort((a, b) => a.p.initialSec - b.p.initialSec).map(({ p, i }) => {
            const on = !o.useCustom && idx === i;
            const disabled = classicalOnly && !p.classical;
            return (
              <button key={p.preset} type="button" role="radio" aria-checked={on} disabled={disabled} className={`chip${on ? ' selected' : ''}`}
                onClick={() => { o.setUseCustom(false); o.setPresetIdx(i); }}>{p.label}</button>
            );
          })}
          {!classicalOnly && <button type="button" role="radio" aria-checked={o.useCustom} className={`chip${o.useCustom ? ' selected' : ''}`} onClick={() => o.setUseCustom(true)}>Custom</button>}
        </div>
        {o.useCustom && !classicalOnly && (
          <div className="row">
            <label className="field">Minutes<input type="number" min={1} max={180} value={o.custom.min} onChange={(e) => o.setCustom({ ...o.custom, min: Number(e.target.value) || 1 })} /></label>
            <label className="field">Increment (s)<input type="number" min={0} max={60} value={o.custom.inc} onChange={(e) => o.setCustom({ ...o.custom, inc: Number(e.target.value) || 0 })} /></label>
          </div>
        )}
        <p className="options-label">Colour</p>
        <div className="chip-row" role="radiogroup" aria-label="Colour">
          {(['WHITE', 'BLACK', 'RANDOM'] as const).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={o.color === c} className={`chip${o.color === c ? ' selected' : ''}`} onClick={() => o.setColor(c)}>
              {c === 'WHITE' ? 'White' : c === 'BLACK' ? 'Black' : 'Random'}
            </button>
          ))}
        </div>
        <label className="toggle"><input type="checkbox" checked={o.touch} onChange={(e) => o.setTouch(e.target.checked)} /> Touch-move</label>
      </div>
    </details>
  );
}
