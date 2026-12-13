import { afterEach, expect, it, vi } from 'vitest';
import { firstPlayablePaint } from '../../src/ui/firstPlayablePaint';

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['Today', 'Play'])('waits for two frames on %s before marking the first usable screen', async title => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
  const mark = vi.spyOn(performance, 'mark');
  document.body.innerHTML = '<main class="app-main"><section class="screen" aria-label="Today"><button>Settings</button></section></main>';
  const paint = firstPlayablePaint();
  expect(frames).toHaveLength(0);
  const screen = document.querySelector('section')!;
  if (title === 'Today') screen.innerHTML = '<div class="lesson-feature"><button>Continue</button></div>';
  else {
    screen.setAttribute('aria-label', title);
    screen.innerHTML = '<button>Play</button>';
  }
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  frames.shift()!(0);
  expect(mark).not.toHaveBeenCalledWith('chess:playable');
  frames.shift()!(16);
  await paint;
  expect(mark).toHaveBeenCalledWith('chess:playable');
});

it.each(['Today', 'Play'])('ignores inert %s controls until the account overlay releases them', async title => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
  document.body.innerHTML = `<div inert><main class="app-main"><section class="screen" aria-label="${title}"><div class="${title === 'Today' ? 'lesson-feature' : 'play'}"><button>Start</button></div></section></main></div>`;
  const paint = firstPlayablePaint();
  expect(frames).toHaveLength(0);
  document.querySelector('[inert]')!.removeAttribute('inert');
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  frames.shift()!(0);
  frames.shift()!(16);
  await paint;
});

it('ignores the Play loading shell, header actions and disabled controls', async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
  document.body.innerHTML = '<main class="app-main"><section class="screen" aria-label="Play"><header class="screen-head"><button>Settings</button></header><p>Loading</p><button disabled>Play</button></section></main>';
  const paint = firstPlayablePaint();
  expect(frames).toHaveLength(0);
  document.querySelector('button[disabled]')!.removeAttribute('disabled');
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  frames.shift()!(0);
  frames.shift()!(16);
  await paint;
});

it('unblocks saving after five seconds without recording a paint in a suspended WebView', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const mark = vi.spyOn(performance, 'mark');
  const done = vi.fn();
  const paint = firstPlayablePaint().then(done);
  await vi.advanceTimersByTimeAsync(4999);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await paint;
  expect(mark).not.toHaveBeenCalledWith('chess:playable');
});
