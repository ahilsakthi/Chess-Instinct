// The shell mounts before Today's local recommendation. Two animation frames
// give the WebView a paint opportunity between the callbacks.
export function firstPlayablePaint(): Promise<void> {
  return new Promise(resolve => {
    // A screen header can appear before its content, and account conflicts
    // leave the screen mounted but block interaction with every control.
    const ready = () => Array.from(document.querySelectorAll(
      '.app-main .lesson-feature button, .app-main .screen[aria-label]:not([aria-label="Today"]) button',
    )).some(button => !button.matches(':disabled') &&
      !button.closest('.screen-head, [inert], [hidden], [aria-disabled="true"]'));
    let frame: number | undefined;
    const finish = () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timeout);
      resolve();
    };
    const check = () => {
      if (frame !== undefined || !ready()) return;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          frame = undefined;
          if (!ready()) return;
          performance.mark('chess:playable');
          finish();
        });
      });
    };
    const observer = new MutationObserver(check);
    // Hidden WebViews may suspend animation frames. Never strand an auto-save.
    const timeout = setTimeout(finish, 5000);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'aria-label', 'inert', 'hidden'] });
    check();
  });
}
