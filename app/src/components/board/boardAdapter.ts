// Thin adapter over chessground so board mode logic can be tested independently of the rendering library.
// The default factory uses the real chessground (it also runs in happy-dom); tests may inject a recorder.
import { createContext } from 'react';
import { Chessground } from '@lichess-org/chessground';
import type { Config } from '@lichess-org/chessground/config';
import type { DrawBrushes } from '@lichess-org/chessground/draw';

export type BoardConfig = Config;
export interface BoardAdapter { set(config: BoardConfig): void; destroy(): void; cancelPremove?():void; }
export type BoardAdapterFactory = (el: HTMLElement, config: BoardConfig) => BoardAdapter;

// Keep brush keys stable for annotations. Alert Red is reserved for avoid/warning marks.
export const BOARD_DRAW_BRUSHES: DrawBrushes = {
  green: { key: 'g', color: '#2EC4B6', opacity: 1, lineWidth: 10 },
  red: { key: 'r', color: '#C62E2E', opacity: 1, lineWidth: 10 },
  blue: { key: 'b', color: '#1C1C3C', opacity: 1, lineWidth: 10 },
  yellow: { key: 'y', color: '#FF8C42', opacity: 1, lineWidth: 10 },
  paleBlue: { key: 'pb', color: '#A3A3B8', opacity: 1, lineWidth: 15 },
  paleGreen: { key: 'pg', color: '#A6ECE5', opacity: 1, lineWidth: 15 },
  paleRed: { key: 'pr', color: '#FFB07A', opacity: 1, lineWidth: 15 },
  paleGrey: { key: 'pgr', color: '#E2E6EC', opacity: 1, lineWidth: 15 },
  purple: { key: 'purple', color: '#34345C', opacity: 1, lineWidth: 10 },
  pink: { key: 'pink', color: '#E06F24', opacity: 1, lineWidth: 10 },
  white: { key: 'white', color: '#FFFFFF', opacity: 1, lineWidth: 10 },
  paleWhite: { key: 'pwhite', color: '#FFF8F1', opacity: 1, lineWidth: 10 },
  variation: { key: 'variation', color: '#E2E6EC', opacity: 1, lineWidth: 12 },
};

export const BOARD_MARK_LABELS = { green: 'Teal', red: 'Avoid (red)', blue: 'Midnight', yellow: 'Orange' } as const;

export const chessgroundAdapter: BoardAdapterFactory = (el, config) => {
  const api = Chessground(el, config);
  // A collapsing save banner moves the board without a scroll or resize.
  // Refresh hit testing before Chessground reads its cached rectangle.
  const clearBounds = () => api.state.dom.bounds.clear();
  el.addEventListener('touchstart', clearBounds, { capture: true, passive: true });
  el.addEventListener('mousedown', clearBounds, true);
  return {
    set: (c) => api.set(c),
    cancelPremove: () => api.cancelPremove(),
    destroy: () => {
      el.removeEventListener('touchstart', clearBounds, true);
      el.removeEventListener('mousedown', clearBounds, true);
      api.destroy();
    },
  };
};

export const BoardAdapterContext = createContext<BoardAdapterFactory>(chessgroundAdapter);
