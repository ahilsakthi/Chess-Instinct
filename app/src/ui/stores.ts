// UI-only state (zustand). Domain state lives in services; nothing here is persisted.
import { create } from 'zustand';
import type { RouteName } from './services';

export interface NavState {
  route: RouteName;
  params: Record<string, string>;
  /** True while a live game is in progress: the bottom nav is hidden (Invariant 2 — the only exits are finish/resign/draw). */
  locked: boolean;
  go(route: RouteName, params?: Record<string, string>): void;
  setLocked(locked: boolean): void;
}

export const useNav = create<NavState>((set) => ({
  route: 'today',
  params: {},
  locked: false,
  go: (route, params = {}) => set({ route, params }),
  setLocked: (locked) => set({ locked }),
}));

export interface UiState {
  theme: 'system' | 'light' | 'dark';
  setTheme(t: UiState['theme']): void;
  /** PGN text handed to the app by the Android share sheet (FR-LICH-05); the Review screen offers to import it. */
  sharedPgn: string | null;
  setSharedPgn(text: string | null): void;
}

export const useUi = create<UiState>((set) => ({
  theme: 'system',
  setTheme: (theme) => set({ theme }),
  sharedPgn: null,
  setSharedPgn: (sharedPgn) => set({ sharedPgn }),
}));

/**
 * After "Delete all data" (FR-DATA-03, L-4): every `gf.*` key the app keeps in localStorage (UI conveniences) is removed and the in-memory copies are reset. Storage errors are ignored (private windows).
 */
export function clearLocalAppData(): void {
  try {
    const ls = globalThis.localStorage;
    if (ls) {
      const keys: string[] = [];
      for (let i = 0; i < ls.length; i++) { const k = ls.key(i); if (k && k.startsWith('gf.')) keys.push(k); }
      for (const k of keys) ls.removeItem(k);
    }
  } catch { /* storage unavailable */ }
  useUi.setState({ theme: 'system', sharedPgn: null });
}

export function resetUiStores(): void {
  useNav.setState({ route: 'today', params: {}, locked: false });
  useUi.setState({ theme: 'system', sharedPgn: null });
}
