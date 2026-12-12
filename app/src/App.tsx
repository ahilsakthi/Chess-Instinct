// App shell: state-based routing (no router lib), bottom navigation, light/dark theme via CSS variables.
import { ScreenGuard, safeRenderErrorName } from './components/common/ScreenGuard';
import { AccountBoundary } from './components/account/AccountBoundary';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { useEffect, type ReactElement } from 'react';
import { ServicesProvider, useServices } from './ui/ServicesContext';
import { useNav, useUi } from './ui/stores';
import type { AppServices, RouteName } from './ui/services';
import { PlayScreen } from './screens/Play/PlayScreen';
import { SpecialGamesScreen } from './screens/Play/SpecialGamesScreen';
import { TodayScreen } from './screens/Today/TodayScreen';
import { TrainScreen } from './screens/Train/TrainScreen';
import { LearnScreen } from './screens/Learn/LearnScreen';
import { ProgressScreen } from './screens/Progress/ProgressScreen';
import { OpeningsScreen } from './screens/Openings/OpeningsScreen';
import { MiddlegameScreen } from './screens/Middlegame/MiddlegameScreen';
import { TacticsScreen } from './screens/Tactics/TacticsScreen';
import { EndgamesScreen } from './screens/Endgames/EndgamesScreen';
import { WarRoomScreen } from './screens/WarRoom/WarRoomScreen';
import { SettingsScreen } from './screens/Settings/SettingsScreen';
import { ReviewScreen } from './screens/Review/ReviewScreen';
import { AnalysisScreen } from './screens/Review/AnalysisScreen';
import { ResearchScreen } from './screens/Research/ResearchScreen';
import { PlanScreen } from './screens/Plan/PlanScreen';
import { CalibrationScreen } from './screens/Calibration/CalibrationScreen';
import { AboutScreen } from './screens/About/AboutScreen';
import { UpdateGate } from './screens/Update/UpdateGate';
import { Icon, type IconName } from './components/common/icons';
import { onDeepLink, parseSharedPgnUrl } from './platform/deepLinks';

/** The four tabs. Every other screen belongs to exactly one tab and shows a back link to its parent. */
export const TABS: { route: RouteName; label: string; icon: IconName }[] = [
  { route: 'today', label: 'Today', icon: 'today' },
  { route: 'play', label: 'Play', icon: 'play' },
  { route: 'train', label: 'Train', icon: 'train' },
  { route: 'progress', label: 'Progress', icon: 'progress' },
];

/** Screen -> [tab it lives under, screen the back link returns to (default: the tab itself), back-link label]. */
export const PARENT: Partial<Record<RouteName, { tab: RouteName; back?: RouteName; label: string; fixedLabel?: boolean; noBack?: boolean }>> = {
  openings: { tab: 'train', label: 'Train' }, middlegame: { tab: 'train', label: 'Train' }, tactics: { tab: 'train', label: 'Train' },
  learn: { tab: 'train', label: 'Train' },
  endgames: { tab: 'train', label: 'Train' }, modes: { tab: 'train', label: 'Train' },
  review: { tab: 'progress', label: 'Progress' }, warroom: { tab: 'progress', label: 'Progress' }, plan: { tab: 'progress', label: 'Progress' },
  analysis: { tab: 'progress', back: 'review', label: 'Review', noBack: true },
  research: { tab: 'progress', label: 'Progress' },
  calibration: { tab: 'progress', label: 'Progress' }, settings: { tab: 'progress', label: 'Back', fixedLabel: true },
  about: { tab: 'progress', back: 'settings', label: 'Settings' },
};

const SCREENS: Record<RouteName, () => ReactElement> = {
  today: TodayScreen, play: PlayScreen, train: TrainScreen, progress: ProgressScreen,
  learn: LearnScreen,
  analysis: AnalysisScreen,
  research: ResearchScreen,
  openings: OpeningsScreen, middlegame: MiddlegameScreen, tactics: TacticsScreen, endgames: EndgamesScreen, modes: SpecialGamesScreen,
  warroom: WarRoomScreen, settings: SettingsScreen, review: ReviewScreen, plan: PlanScreen, calibration: CalibrationScreen, about: AboutScreen,
};

export function App({ services }: { services: AppServices }) {
  return <ServicesProvider services={services}><AccountBoundary><Shell /></AccountBoundary></ServicesProvider>;
}

function Shell() {
  const s = useServices();
  const { route, go, locked, params } = useNav();
  const theme = useUi((u) => u.theme);
  const setTheme = useUi((u) => u.setTheme);

  useEffect(() => {
    // On every app start: restore an active game and lock the player into it (§6.1.1, Invariant 2).
    void s.gameService.getActiveGame().then((g) => { if (g) go('play'); }, () => undefined);
    // A resumed Lichess bot game locks the player in just the same: open Play so the game (and the hidden nav) show at once.
    void s.lichess.bot.current().then((b) => { if (b && b.ongoing) go('play'); }, () => undefined);
    void s.settings.get().then((p) => {
      setTheme(p.theme);
      document.documentElement.dataset.board = p.boardTheme;
      document.documentElement.dataset.pieces = p.pieceTheme;
      document.documentElement.dataset.sound = p.soundEnabled === false ? 'off' : 'on';
      document.documentElement.dataset.haptics = p.hapticsEnabled === false ? 'off' : 'on';
    }, () => undefined);
  }, [s, go, setTheme]);

  // Share-to-app (FR-LICH-05): a PGN shared from another Android app opens the Review screen's import box, unless a live
  // game is running (then it is kept until the game ends: nothing interrupts a game).
  useEffect(() => onDeepLink((url) => {
    const pgn = parseSharedPgnUrl(url);
    if (!pgn) return;
    useUi.getState().setSharedPgn(pgn);
    if (!useNav.getState().locked) go('review');
  }), [go]);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', theme);
  }, [theme]);

  // The phone's back button (or back gesture) goes up one level, not out of the app: a sub-screen returns to the screen it
  // belongs to, a tab returns to Today, and only Today sends the app to the background. A live game keeps the screen.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let remove: (() => void) | undefined;
    let cancelled = false;
    void CapacitorApp.addListener('backButton', () => {
      const nav = useNav.getState();
      if (nav.locked) return;
      const isTab = TABS.some((t) => t.route === nav.route);
      if (isTab) {
        if (nav.route !== 'today') { nav.go('today'); return; }
        void CapacitorApp.minimizeApp().catch(() => undefined);
        return;
      }
      const parent = PARENT[nav.route];
      nav.go(parent?.back ?? parent?.tab ?? 'today');
    }).then((h) => { if (cancelled) void h.remove(); else remove = () => void h.remove(); });
    return () => { cancelled = true; remove?.(); };
  }, []);

  const Current = SCREENS[route];
  const base = PARENT[route];
  // A screen opened from another tab (Today > Level check, Play result > Review) goes back to where the player came from (PM-09).
  const origin = params.from ? TABS.find((t) => t.route === params.from) : undefined;
  // Settings says "Back" wherever it was opened from; every other screen names the screen it returns to.
  const parent = base && origin ? { tab: origin.route, label: base.fixedLabel ? base.label : origin.label } : base;
  const tab = parent?.tab ?? route;
  return (
    <div className="app">
      <UpdateGate />
      <main className="app-main" key={`${route}:${params.gameId ?? ''}`}>
        {s.isDemo && <p className="demo-banner" role="status">Demo mode — simulated data</p>}
        {parent && !locked && !parent.noBack && (
          <button type="button" className="back-link" onClick={() => go(parent.back ?? parent.tab)}><Icon name="back" />{parent.label}</button>
        )}
        <ScreenGuard onError={(error) => { void s.reportError?.({ screen: route,action: 'render',message: `Unexpected ${safeRenderErrorName(error)}` }).catch(() => undefined); }}><Current /></ScreenGuard>
      </main>
      {!locked && (
        <nav className="bottom-nav" aria-label="Main">
          {TABS.map((n) => (
            <button key={n.route} type="button" className={`nav-btn${n.route === tab ? ' active' : ''}`} aria-current={n.route === tab ? 'page' : undefined} onClick={() => go(n.route)}>
              <Icon name={n.icon} /><span className="nav-label">{n.label}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}
