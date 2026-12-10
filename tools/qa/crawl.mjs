// Tap crawl: walks every screen of the real app (debug build) on the emulator and taps every interactive control with a
// real touch event, the way a thumb does. A control that swallows the tap is a failure named by screen and label.
//
// This exists because the check that was supposed to cover Train > Openings clicked the "Practice" TAB and called it
// "a seeded set opens a drill board": it never touched the set cards, which had no tap handler at all.
//
// Standalone process on purpose: it has its own time budget and its own report, so a crawl that runs long cannot hide
// the main check run's result and vice versa. It attaches to the same running app over the WebView DevTools socket.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { transformSync } from 'esbuild';

const OUT = process.env.QA_OUT || 'qa-out';
fs.mkdirSync(OUT, { recursive: true });
const BUDGET_MS = Number(process.env.QA_CRAWL_BUDGET_MIN || 10) * 60 * 1000;
const MAX_PER_SCREEN = Number(process.env.QA_CRAWL_MAX_PER_SCREEN || 14);
const T_START = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c) => { try { return execSync(c, { timeout: 40000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return String(e.stdout || '') + String(e.stderr || ''); } };
const results = [];
const notes = [];
const consoleErrors = [];

function writeReport(complete, why = '') {
  const dead = results.filter((r) => r.verdict === 'dead');
  const crashes = results.filter((r) => r.verdict === 'crash');
  const skipped = results.filter((r) => r.verdict === 'skipped');
  const ok = results.filter((r) => r.verdict === 'ok');
  // "gone" is a control that was on the screen and had vanished when the crawl came back for it. It was never counted, so
  // run 48552142383 filed twelve Play setup controls as gone, printed 27 FAIL lines, and still said every control
  // responded. A control that disappears is a failure of the crawl's own premise and has to be in the count.
  const gone = results.filter((r) => r.verdict === 'gone');
  fs.writeFileSync(`${OUT}/crawl.json`, JSON.stringify({
    complete, why, budgetMinutes: BUDGET_MS / 60000, generatedAt: new Date().toISOString(),
    totals: { tapped: ok.length + dead.length, responded: ok.length, dead: dead.length, gone: gone.length, crashes: crashes.length, skipped: skipped.length },
    results, notes, consoleErrors,
  }, null, 2));
  const wrong = results.filter((r) => r.verdict === 'wrong-screen');
  const lines = [
    `crawl: ${ok.length} controls responded, ${dead.length} dead, ${gone.length} vanished, ${crashes.length} crashes, ${skipped.length} skipped, ${wrong.length} screens never opened${complete ? '' : ' (INCOMPLETE: ' + why + ')'}`,
    ...wrong.map((d) => `FAIL  harness: ${d.screen} | ${d.detail}`),
    ...gone.map((d) => `FAIL  gone: ${d.screen} | ${d.label} | ${d.detail}`),
    ...dead.map((d) => `FAIL  dead tap: ${d.screen} | ${d.label} | ${d.detail}`),
    ...crashes.map((d) => `FAIL  crash: ${d.screen} | ${d.label} | ${d.detail}`),
  ];
  for (const l of lines) console.log(l);
  // The all-clear is withheld whenever a failure line was written, not only when a tap was dead or the app crashed.
  const failures = dead.length + gone.length + crashes.length + wrong.length;
  if (complete && failures === 0) console.log('CRAWL: every control on every crawled screen responded to a tap.');
  else console.log(`CRAWL: NOT clean - ${failures} failure line(s) above, so no all-clear.`);
}

// A crawl that runs out of budget must never look green.
setTimeout(() => { writeReport(false, 'budget spent'); fs.writeFileSync(`${OUT}/crawl-watchdog.txt`, new Date().toISOString()); process.exit(3); }, BUDGET_MS + 60000);

// ---------------------------------------------------------------- CDP client (same technique as qa.mjs)
const lower = (src) => transformSync('(' + src + ')', { target: 'es2017' }).code.trim().replace(/;$/, '');
class Cdp {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    this.touch = { tap: async (x, y) => { await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }); await sleep(40); await this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); } };
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && this.pending.has(d.id)) { const { res, rej } = this.pending.get(d.id); this.pending.delete(d.id); d.error ? rej(new Error(d.error.message)) : res(d.result); }
      else if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') consoleErrors.push(d.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200));
      else if (d.method === 'Runtime.exceptionThrown') consoleErrors.push('PAGEERR ' + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text).slice(0, 200));
    };
  }
  get touchscreen() { return this.touch; }
  send(method, params = {}) { return new Promise((res, rej) => { const id = ++this.id; this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); rej(new Error('CDP timeout ' + method)); } }, 60000); }); }
  async evaluate(fn, ...args) {
    const r = await this.send('Runtime.evaluate', { expression: `(${lower(typeof fn === 'string' ? fn : fn.toString())})(...${JSON.stringify(args)})`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}
let page;
async function attach() {
  for (let i = 0; i < 40; i++) {
    const pid = (sh('adb shell pidof org.grandmasterforge.app') || '').trim().split(/\s+/)[0];
    const all = sh('adb shell cat /proc/net/unix').match(/webview_devtools_remote_\d+/g) || [];
    const sock = all.find((x) => pid && x.endsWith('_' + pid)) || all[all.length - 1];
    if (sock) {
      sh(`adb forward tcp:9222 localabstract:${sock}`);
      try {
        const list = JSON.parse(sh('curl -s http://127.0.0.1:9222/json'));
        const t = list.find((x) => x.type === 'page' && /localhost|capacitor/.test(x.url)) || list.find((x) => x.type === 'page');
        if (t) {
          const ws = new WebSocket(t.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, 'ws://127.0.0.1:9222'));
          await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
          page = new Cdp(ws); await page.send('Runtime.enable'); await page.evaluate(() => document.title); return true;
        }
      } catch (e) { if (i % 8 === 0) console.log('attach error', String(e.message).slice(0, 160)); }
    }
    await sleep(1500);
  }
  return false;
}

// ---------------------------------------------------------------- page helpers
const txt = () => page.evaluate(() => document.body.innerText.replace(/\n+/g, ' | '));
const nav = (label) => page.evaluate((l) => { const b = [...document.querySelectorAll('.nav-btn')].find((x) => x.textContent.trim() === l); if (!b) return false; b.click(); return true; }, label);
const clickLabel = (label) => page.evaluate((l) => { const b = [...document.querySelectorAll('button, a, [role="tab"]')].find((x) => ((x.getAttribute('aria-label') || '').trim() === l || (x.textContent || '').trim() === l) && x.offsetParent !== null); if (!b) return false; b.click(); return true; }, label);
const clickText = (re) => page.evaluate((src) => { const r = new RegExp(src, 'i'); const b = [...document.querySelectorAll('button, [role="tab"], a, .big-card')].find((x) => r.test((x.textContent || '').trim()) && x.offsetParent !== null); if (!b) return false; b.click(); return true; }, re.source);

/**
 * Click by text, waiting for the control to be there. A screen that is still painting is not a missing button, and the
 * Resign control on a just-started game appears a beat after the board does. When nothing matches, say what the DOM
 * actually holds: a candidate with a box that the search skipped is a search bug, a leaf text with no box is a render
 * bug, and no candidate at all is a screen that never got the control.
 */
const clickTextWaiting = async (re, label, tries = 10, gap = 200) => {
  let last = { clicked: false };
  for (let i = 0; i < tries; i++) {
    last = await page.evaluate((src) => {
      const r = new RegExp(src, 'i');
      const sel = 'button, [role="button"], [role="tab"], a, .big-card, .row-link';
      const box = (x) => { const b = x.getBoundingClientRect(); return { at: `${Math.round(b.x)},${Math.round(b.y)}`, size: `${Math.round(b.width)}x${Math.round(b.height)}`, w: b.width, h: b.height }; };
      const all = [...document.querySelectorAll(sel)];
      const hit = all.find((x) => r.test((x.textContent || '').trim()) && box(x).w > 0 && box(x).h > 0);
      if (hit) { const b = box(hit); hit.click(); return { clicked: true, tag: hit.tagName.toLowerCase(), at: b.at, size: b.size }; }
      const describe = (x) => { const b = box(x); return { tag: x.tagName.toLowerCase(), cls: String(x.className || '').slice(0, 30), at: b.at, size: b.size, offsetParentNull: x.offsetParent === null }; };
      return {
        clicked: false,
        candidates: all.filter((x) => r.test((x.textContent || '').trim())).slice(0, 3).map(describe),
        textLeaves: [...document.querySelectorAll('*')].filter((x) => x.children.length === 0 && r.test((x.textContent || '').trim())).slice(0, 3).map(describe),
      };
    }, re.source);
    if (last.clicked) { if (i > 0) console.log(`LEAVE-GAME: ${label} took ${i * gap}ms to appear`); return last; }
    await sleep(gap);
  }
  console.log(`LEAVE-GAME: no control matched ${label} after ${tries} tries :: ${JSON.stringify(last).slice(0, 420)}`);
  return last;
};

/** Every interactive control inside the screen body, in reading order, with a stable-ish label. */
const enumerate = () => page.evaluate(() => {
  const SEL = 'button, a[href], [role="button"], [role="tab"], summary, input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])';
  const root = document.querySelector('main') || document.body;
  const out = [];
  for (const el of root.querySelectorAll(SEL)) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (r.width < 8 || r.height < 8 || st.visibility === 'hidden' || st.display === 'none') continue;
    if (el.disabled || el.getAttribute('aria-hidden') === 'true') continue;
    if (el.getAttribute('role') === 'tab' && el.getAttribute('aria-selected') === 'true') continue; // already the open tab
    const label = (el.getAttribute('aria-label') || el.textContent || el.value || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 70);
    out.push({ label: label || `<${el.tagName.toLowerCase()}>`, tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0, 40), type: el.getAttribute('type') || '' });
  }
  return out;
});

/** Scroll the control with this label into view and return its centre in viewport coordinates. */
const locate = (label) => page.evaluate((want) => {
  const SEL = 'button, a[href], [role="button"], [role="tab"], summary, input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])';
  const root = document.querySelector('main') || document.body;
  for (const el of root.querySelectorAll(SEL)) {
    const lab = (el.getAttribute('aria-label') || el.textContent || el.value || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 70);
    if (lab !== want) continue;
    const r0 = el.getBoundingClientRect();
    if (r0.width < 8 || r0.height < 8 || getComputedStyle(el).display === 'none') continue;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
  }
  return null;
}, label);

/** What the screen looks like right now: text, route, dialog, focus, control count, form state. */
const snapshot = () => page.evaluate(() => {
  const m = document.querySelector('main') || document.body;
  const dlg = document.querySelector('dialog[open], [role="dialog"], .confirm');
  const ae = document.activeElement;
  return {
    text: (m.innerText || '').replace(/\s+/g, ' ').slice(0, 3000),
    url: location.pathname + location.search + location.hash,
    dialog: !!dlg,
    focus: ae && ae !== document.body ? ae.tagName + '|' + (ae.getAttribute('aria-label') || ae.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50) : '',
    count: m.querySelectorAll('button, a[href], [role="tab"], input, select, textarea').length,
    tabs: [...m.querySelectorAll('[role="tab"][aria-selected="true"]')].map((t) => t.textContent.trim()).join(','),
    form: [...m.querySelectorAll('input, select, textarea')].map((i) => `${i.name || i.id}=${i.type === 'checkbox' || i.type === 'radio' ? i.checked : i.value}`).join('|'),
  };
});

const appAlive = async () => {
  if (!(sh('adb shell pidof org.grandmasterforge.app') || '').trim()) return false;
  try { await page.evaluate(() => document.readyState); return true; } catch { return false; }
};

async function relaunch() {
  sh('adb shell am force-stop org.grandmasterforge.app');
  await sleep(1000);
  sh('adb shell monkey -p org.grandmasterforge.app -c android.intent.category.LAUNCHER 1');
  await sleep(5000);
  page?.close();
  return attach();
}

async function dismiss() {
  const closed = await page.evaluate(() => {
    const dlg = document.querySelector('dialog[open], [role="dialog"], .confirm');
    if (!dlg) return false;
    const b = [...dlg.querySelectorAll('button')].find((x) => /close|cancel|ok|got it|dismiss|no\b/i.test((x.textContent || '') + (x.getAttribute('aria-label') || '')));
    if (b) { b.click(); return true; }
    return false;
  }).catch(() => false);
  if (!closed) { try { await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); } catch { /* ignore */ } }
  await sleep(250);
}

/**
 * A live board is on screen: the app is inside a game or a drill. Every screen walked from here is the board, not the
 * screen the crawl thinks it opened. Run 48530518923 is the case: the crawl tapped Play, started a game, and then
 * asserted against the board for every later screen - its Openings stage found only Resign and Hint, and it reported
 * "no opening set card" for a build whose set cards the main script tapped successfully two minutes earlier.
 */
const liveGame = () => page.evaluate(() => {
  // Visible only. The app keeps a board and a Resign button in the DOM on screens that are not a game, and counting those
  // made the crawl declare a live game on every screen of run 48542044505 and refuse to walk any of them.
  const shown = (el) => {
    if (!el || el.offsetParent === null) return false;
    const r = el.getBoundingClientRect();
    return r.width > 40 && r.height > 40;
  };
  const board = document.querySelector('cg-board');
  const resign = [...document.querySelectorAll('button')].find((b) => /^resign$/i.test((b.textContent || '').trim()));
  return shown(board) && shown(resign);
});

/** Everything the live-game detector looks at, printed at the moment it fires. The detector is a guess about the screen;
 *  when the guess is wrong this is the only way to see why without a second run spent on the wrong theory. */
const detectorSnapshot = () => page.evaluate(() => {
  const box = (el) => { if (!el) return ''; const r = el.getBoundingClientRect(); return `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`; };
  const shown = (el) => { if (!el || el.offsetParent === null) return false; const r = el.getBoundingClientRect(); return r.width > 40 && r.height > 40; };
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const boards = [...document.querySelectorAll('cg-board')];
  const resigns = [...document.querySelectorAll('button')].filter((b) => /^resign$/i.test((b.textContent || '').trim()));
  const confirm = document.querySelector('.confirm');
  const card = document.querySelector('[aria-label="Game result"]');
  return {
    boards: boards.length, boardShown: boards.map(shown), boardBox: boards.map(box),
    resigns: resigns.length, resignShown: resigns.map(shown), resignText: resigns.map((b) => b.textContent.trim()), resignBox: resigns.map(box),
    turnStrip: !!document.querySelector('[data-testid=turn-status]'),
    // DOM facts, not a prefix of the screen text. On a live game the actions row and the confirm dialog come after the board
    // and the guidance line, so a 200-character slice of innerText ended inside "You go first. Move" and said nothing about
    // whether the dialog had opened. These are exact, and they say which half broke: the crawl's click, or the app's answer.
    confirm: {
      present: !!confirm,
      says: confirm ? clean(confirm.getAttribute('aria-label') || '') : '',
      text: confirm ? clean(confirm.textContent) : '',
      buttons: confirm ? [...confirm.querySelectorAll('button')].map((b) => clean(b.textContent)) : [],
    },
    status: [...document.querySelectorAll('[role=status]')].map((e) => clean(e.getAttribute('aria-label') || e.textContent)).filter(Boolean).slice(0, 4),
    errors: [...document.querySelectorAll('.error')].map((e) => clean(e.textContent)).filter(Boolean).slice(0, 4),
    resultCard: { present: !!card, says: card ? clean(card.textContent) : '' },
    done: [...document.querySelectorAll('button')].some((b) => /^done$/i.test((b.textContent || '').trim())),
    headings: [...document.querySelectorAll('h1,h2,h3')].map((h) => (h.textContent || '').trim()).filter(Boolean).slice(0, 4),
    nav: [...document.querySelectorAll('nav.bottom-nav button')].map((b) => b.textContent.trim()),
  };
});

/** Is the page still running, or is the crawl reading a screen that stopped updating? A live game whose clock freezes with
 *  the board and Resign still visible is either a hung WebView or a backgrounded one, and the two need different fixes. */
const livenessProbe = async () => {
  try {
    const r = await page.evaluate(async () => {
      const t0 = Date.now();
      const read = () => document.body.innerText.replace(/\s+/g, ' ').slice(0, 160);
      const a = read();
      await new Promise((res) => setTimeout(res, 1500));
      const b = read();
      return { timerAdvancedMs: Date.now() - t0, visibility: document.visibilityState, hasFocus: document.hasFocus(), textChanged: a !== b, readyState: document.readyState, before: a, after: b };
    });
    let focus = '';
    try { focus = sh('adb shell dumpsys window | grep -E "mCurrentFocus|mFocusedApp" | head -2').replace(/\s+/g, ' ').trim(); } catch { /* device gone: the probe still says what the page did */ }
    return { ...r, deviceFocus: focus.slice(0, 120) };
  } catch (e) {
    // A page that cannot answer a 1.5s evaluate is hung, and that is the finding, not an error to swallow.
    return { evaluateThrew: String(e.message || e).slice(0, 120) };
  }
};

/**
 * Out of a live game without resigning.
 *
 * The crawl never starts a game (the Play setup screen's hero button is on the skip list), so a board here is a tap it did
 * not expect to start one. It leaves with the system back key or a page reload: both land on a screen the crawl can read.
 * Resigning needs the app to finish a game nobody asked it to finish, and qa.mjs check 59 already proves the resign flow
 * works, so the crawl resigning only ever proved that a 39-line failure trail could be written.
 *
 * Returns true when no board is left. When it cannot leave, the caller stops the walk on one line: the run is already red.
 */
async function escapeGame(where) {
  if (!(await liveGame())) return true;
  console.log(`LEAVE-GAME: a game is live on ${where} and the crawl did not start one; leaving with the back key or a reload, not the resign flow :: ` + JSON.stringify(await detectorSnapshot()));
  for (let i = 0; i < 3; i++) {
    sh('adb shell input keyevent 4');
    await sleep(900);
    if (!(await appAlive()) && !(await relaunch())) return false;
    if (!(await liveGame())) return true;
    // A back key the app swallows still ends with a reload: the page comes back on the screen the app opens on, which is a
    // screen the crawl can read.
    try { await page.evaluate(() => { location.reload(); return true; }); } catch { /* the reload destroys the context that asked for it */ }
    await sleep(4000);
    if (!(await appAlive()) && !(await relaunch())) return false;
    if (!(await liveGame())) return true;
  }
  console.log('FAIL  harness: could not leave a live game with the back key or a reload; the crawl would be reading a board as if it were a screen :: detector sees ' + JSON.stringify(await detectorSnapshot()));
  console.log('LEAVE-GAME liveness :: ' + JSON.stringify(await livenessProbe()));
  return false;
}

/** The walk cannot go on. One line, the report on disk, non-zero: thirty-nine identical lines hide the one fact that matters. */
function stopWalk(why) {
  console.log('FAIL  harness: the walk stopped early - ' + why);
  notes.push('walk stopped: ' + why);
  writeReport(false, why);
  page?.close();
  process.exit(1);
}

// Never tapped, each with the reason recorded on the line: a skip that says why is evidence, a bare one is a hole.
const SKIP_RULES = [
  // Destroys the player's data or leaves the app (system browser / sign-in).
  { re: /delete|remove|reset|erase|wipe|clear all|start over|sign out|log out|uninstall|sign in|sign-in|log in|login|connect to lichess|delete everything/i,
    why: 'destructive or leaves the app, checked by hand instead' },
  // The Play setup screen's hero button starts a real game. This crawl exists to prove controls respond, not to play: qa.mjs
  // starts games on purpose and check 59 already proves resign works, while a crawl-started game is what turned every later
  // screen into a board. Structural (the button's own class), so a copy edit cannot put the start control back in the walk.
  { hero: true, re: /^(play|resume|continue|play again)$/i, why: 'starts a game; the app suite already proves this button works' },
];
/** The reason this control is never tapped, or '' when it should be tapped. */
const skipReason = (el) => {
  for (const r of SKIP_RULES) {
    if (r.hero && !/btn-hero/.test(el.cls || '')) continue;
    if (r.re.test(el.label || '')) return r.why;
  }
  return '';
};

// ---------------------------------------------------------------- screens
/** Back to a tab root. A tap that opens a sub-screen leaves the crawl with no bottom nav to navigate from, which is why
 *  12 controls came back "gone" in run 48542044505: it was still on Settings while it thought it was re-opening Play. */
async function backToTabs() {
  for (let i = 0; i < 3; i++) {
    if (await page.evaluate(() => !!document.querySelector('.nav-btn'))) return true;
    const left = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button, a, [role="button"]')].find((x) => x.offsetParent !== null &&
        /^(‹|<|back|close|done|cancel|not now)/i.test((x.getAttribute('aria-label') || x.textContent || '').trim()));
      if (b) { b.click(); return true; }
      return false;
    });
    if (!left) sh('adb shell input keyevent 4');
    await sleep(900);
  }
  return page.evaluate(() => !!document.querySelector('.nav-btn'));
}

const openOpenings = async () => {
  await backToTabs();
  await nav('Train'); await sleep(400); await clickText('^Openings'); await sleep(500);
  // A DOM click on the Train card did not open the list on run 48542044505; a thumb taps the card, so tap it for real.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await page.evaluate(() => /Your opening sets|No openings to sync yet/i.test(document.body.innerText))) break;
    const card = await page.evaluate(() => {
      const c = [...document.querySelectorAll('.big-card, button')].find((x) => /^Openings/i.test((x.textContent || '').trim()) && x.offsetParent !== null);
      if (!c) return null;
      c.scrollIntoView({ block: 'center' });
      const r = c.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    if (!card) break;
    await page.touchscreen.tap(card.x, card.y);
    await sleep(1000);
  }
  // The set list comes out of the local store, and "Your opening sets are still loading" is a real state. A fixed 700ms
  // wait once found no rows on a screen that had them a second later, so wait for the rows (or the empty state) itself.
  for (let i = 0; i < 32; i++) {
    const settled = await page.evaluate(() => !!document.querySelector('.arsenal-row') || /No openings to sync yet|still loading/i.test(document.body.innerText)).catch(() => false);
    if (settled) break;
    await sleep(250);
  }
  await sleep(200);
};
const openOpeningsTab = async (tab) => { await openOpenings(); await clickText('^' + tab + '$'); await sleep(700); };
const SCREENS = [
  { name: 'Play', open: async () => { await nav('Play'); await sleep(500); } },
  { name: 'Today', open: async () => { await nav('Today'); await sleep(600); } },
  { name: 'Train', open: async () => { await nav('Train'); await sleep(500); } },
  { name: 'Progress', open: async () => { await nav('Progress'); await sleep(800); } },
  { name: 'Profile', open: async () => { await nav('Profile'); await sleep(800); } },
  { name: 'Settings', open: async () => { await nav('Today'); await sleep(400); await clickLabel('Settings'); await sleep(700); } },
  { name: 'Train > Openings (my sets)', open: openOpenings },
  { name: 'Train > Openings > Practice', open: async () => { await openOpeningsTab('Practice'); } },
  { name: 'Train > Openings > After games', open: async () => { await openOpeningsTab('After games'); } },
  { name: 'Train > Openings > New ideas', open: async () => { await openOpeningsTab('New ideas'); } },
  { name: 'Train > Openings > Opponent prep', open: async () => { await openOpeningsTab('Opponent prep'); } },
  { name: 'Train > Middlegames', open: async () => { await nav('Train'); await sleep(400); await clickText('^Middlegames'); await sleep(800); } },
  { name: 'Train > Puzzles', open: async () => { await nav('Train'); await sleep(400); await clickText('^Puzzles'); await sleep(1500); } },
  { name: 'Train > Endgames', open: async () => { await nav('Train'); await sleep(400); await clickText('^Endgames'); await sleep(800); } },
  { name: 'Train > Special games', open: async () => { await nav('Train'); await sleep(400); await clickText('^Special games'); await sleep(800); } },
];

/** Why the screen changed, or '' when the tap did nothing at all. */
function judge(before, after, label) {
  if (after.url !== before.url) return 'moved to ' + after.url;
  if (after.dialog && !before.dialog) return 'opened a dialog';
  if (after.text !== before.text) return 'the screen text changed';
  if (after.tabs !== before.tabs) return 'switched to the "' + after.tabs + '" section';
  if (after.form !== before.form) return 'changed a control value';
  if (after.count !== before.count) return 'the controls on screen changed';
  if (after.focus !== before.focus) return 'focused ' + after.focus;
  return '';
}

// ---------------------------------------------------------------- the proof Main asked for: a thumb tap on a set card
async function openingCardTap() {
  if (!(await escapeGame('the opening-card proof'))) return stopWalk('a live game could not be left before the opening-card proof');
  await openOpenings();
  const rows = await page.evaluate(() => [...document.querySelectorAll('.arsenal-row')].map((e) => e.tagName.toLowerCase()));
  const inert = rows.length > 0 && rows.some((t) => t !== 'button');
  if (inert) { console.log(`FAIL  opening set rows are not buttons: ${JSON.stringify(rows)}`); }
  const first = await page.evaluate(() => {
    const el = document.querySelector('.arsenal-row');
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60) };
  });
  if (!first) {
    // Photograph what is on screen at the moment the row was missing, then ask again. If the row is there on the second
    // look, the screen changed under the first query and the failure was the harness's timing, not the app's list - which
    // is exactly the drift the auditor caught between a screenshot of the card and a null query on the same screen.
    const seen = (await txt()).slice(0, 200);
    sh(`adb exec-out screencap -p > ${OUT}/crawl-openings-missing.png`);
    await sleep(500);
    const again = await page.evaluate(() => document.querySelectorAll('.arsenal-row').length).catch(() => -1);
    const seen2 = (await txt()).slice(0, 200);
    const drift = seen !== seen2;
    const onList = /Your opening sets|No openings to sync yet/i.test(seen2);
    const appDefect = onList && again === 0;
    console.log(`${appDefect ? 'FAIL ' : 'FAIL  harness:'} no opening set card on Train > Openings: rows on the second look=${again} screen changed under the query=${drift} screenshot crawl-openings-missing.png :: ${seen2}`);
    results.push({ screen: 'Train > Openings (my sets)', label: 'set card', verdict: appDefect ? 'dead' : 'wrong-screen', detail: `rows=${again} on the second look, screen changed under the query=${drift}, crawl-openings-missing.png :: ${seen2.slice(0, 140)}` });
    return;
  }
  await page.touchscreen.tap(first.x, first.y);
  await sleep(1500);
  const t = await txt();
  const opened = /before you drill this line|nothing due in|to play|move \d+/i.test(t) && !/Your opening sets/i.test(t);
  console.log(`${opened ? 'PASS' : 'FAIL'}  tapping the opening set card "${first.label}" with a real touch opens the drill (+${Math.round((Date.now() - T_START) / 1000)}s) :: ${t.slice(0, 140)}`);
  results.push({ screen: 'Train > Openings (my sets)', label: 'set card: ' + first.label, verdict: opened ? 'ok' : 'dead', detail: opened ? 'opened the drill on a real touch tap' : 'a real touch tap on the set card did nothing' });
  await dismiss();
}

// ---------------------------------------------------------------- crawl
async function crawlScreen(sc) {
  // Never walk into a live game: it is the one state that makes every later screen look broken.
  if (!(await escapeGame(sc.name))) return stopWalk(`a live game could not be left before ${sc.name}`);
  // And always start from a tab root, or sc.open() has no bottom nav to work from.
  await backToTabs();
  const before = await snapshot();
  await sc.open();
  if (await liveGame()) {
    if (!(await escapeGame(sc.name + ' (after its own navigation)'))) return stopWalk(`a live game appeared on ${sc.name} and could not be left`);
    await sc.open();
  }
  const here = await snapshot();
  // Navigation must have actually happened. A screen that did not change is the harness talking to itself, and it must
  // never be reported as a dead control on that screen.
  const arrived = here.url !== before.url || here.text !== before.text || here.tabs !== before.tabs || here.count !== before.count;
  if (!arrived) {
    const seen = here.text.slice(0, 140);
    console.log(`FAIL  harness: ${sc.name} did not open (the screen did not change after its own navigation) :: ${seen}`);
    results.push({ screen: sc.name, label: '<navigation>', verdict: 'wrong-screen', detail: `navigation did not change the screen; nothing tapped :: ${seen}` });
    return;
  }
  let els = await enumerate();
  if (!els.length) { notes.push(`${sc.name}: no interactive controls found`); return; }
  let tapped = 0;
  const seen = new Set();
  for (let i = 0; i < els.length; i++) {
    if (Date.now() - T_START > BUDGET_MS) { notes.push('budget spent during ' + sc.name); return; }
    if (tapped >= MAX_PER_SCREEN) { notes.push(`${sc.name}: stopped after ${MAX_PER_SCREEN} taps (${els.length} controls on the screen)`); break; }
    const label = els[i].label;
    // Two controls with the same label cannot be told apart by a label-based re-find: tap the first, note the rest.
    if (seen.has(label)) { results.push({ screen: sc.name, label, verdict: 'skipped', detail: 'same label as a control already tapped on this screen' }); continue; }
    seen.add(label);
    const whySkip = skipReason(els[i]);
    if (whySkip) { results.push({ screen: sc.name, label, verdict: 'skipped', detail: whySkip }); continue; }
    await sc.open();
    if (await liveGame()) {
      if (!(await escapeGame(`${sc.name} | ${label}`))) return stopWalk(`the tap on ${sc.name} | ${label} started a game that could not be left`);
      await backToTabs(); await sc.open();
    }
    const target = await locate(label);
    if (!target) { results.push({ screen: sc.name, label, verdict: 'gone', detail: 'not on the screen when re-opened' }); continue; }
    const before = await snapshot();
    await page.touchscreen.tap(target.x, target.y);
    await sleep(300);
    if (!(await appAlive())) {
      results.push({ screen: sc.name, label, verdict: 'crash', detail: 'the app stopped responding after this tap' });
      if (!(await relaunch())) { notes.push('the app did not come back after the crash; crawl stopped'); return; }
      continue;
    }
    // Poll for up to five seconds for a live game or a changed screen, and record which happened. One look after 600ms was
    // how the crawl started a game, saw nothing yet, filed "the screen text changed", and only then landed on a board it
    // could not leave - the board that then broke every later screen.
    let startedGame = false, after = before, why = '';
    for (let i = 0; i < 10; i++) {
      await sleep(500);
      if (await liveGame()) { startedGame = true; break; }
      after = await snapshot();
      why = judge(before, after, label);
      if (why) break;
    }
    if (startedGame) { after = await snapshot(); why = why || 'started a game (a tap that should not have started one)'; }
    // A tap that changed nothing is the one place the DOM facts earn their keep: they say whether a confirm dialog opened, a
    // status line or an error appeared, the result card is up, or a Done button is there - which is the difference between
    // the crawl's tap not landing and the app not answering. Only paid for when the tap looked dead.
    const facts = why ? null : await detectorSnapshot();
    results.push({ screen: sc.name, label, verdict: why ? 'ok' : 'dead', detail: why || `no visible change: ${target.w}x${target.h} at ${target.x},${target.y}; DOM :: ${JSON.stringify(facts)}` });
    tapped++;
    if (startedGame && !(await escapeGame(`${sc.name} | ${label}`))) return stopWalk(`the tap on ${sc.name} | ${label} started a game that could not be left`);
    await dismiss();
  }
}

// ---------------------------------------------------------------- main
if (!(await attach())) { console.log('FAIL  crawl could not attach to the app'); writeReport(false, 'could not attach'); process.exit(1); }
await openingCardTap();
for (const sc of SCREENS) {
  if (Date.now() - T_START > BUDGET_MS) { notes.push('budget spent before ' + sc.name); break; }
  try { await crawlScreen(sc); } catch (e) { notes.push(`${sc.name}: crawl error ${String(e.message).slice(0, 160)}`); }
}
const complete = Date.now() - T_START <= BUDGET_MS && !notes.some((n) => /budget spent/.test(n));
writeReport(complete, complete ? '' : 'time budget');
page?.close();
const bad = results.filter((r) => r.verdict === 'dead' || r.verdict === 'crash' || r.verdict === 'wrong-screen');
process.exit(bad.length || !complete ? 1 : 0);
