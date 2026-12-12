import { Capacitor,registerPlugin } from '@capacitor/core';

export type BoardCue = 'move' | 'capture' | 'check' | 'end' | 'low-clock';
interface FeedbackPlugin { play(options: { kind: BoardCue }): Promise<{ played: boolean }> }
const nativeFeedback = registerPlugin<FeedbackPlugin>('BoardFeedback');

/** Optional feedback never delays play. Native respects the phone's own haptic preference. */
export function playBoardHaptic(kind: BoardCue): void {
  if (document.visibilityState === 'hidden' || document.documentElement.dataset.haptics === 'off') return;
  try {
    if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('BoardFeedback')) {
      void nativeFeedback.play({ kind }).catch(() => undefined);
    } else if (!Capacitor.isNativePlatform() && typeof navigator.vibrate === 'function') {
      const patterns: Record<BoardCue,number | number[]> = { move:9,capture:14,check:[12,35,12],end:[18,50,24],'low-clock':[25,60,25] };
      navigator.vibrate(patterns[kind]);
    }
  } catch { /* Unsupported/disabled feedback is optional; no move is retried or changed. */ }
}
