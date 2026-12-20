// Tap crawl: walks the configured screens of the debug build and taps eligible visible controls with a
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
const MAX_PER_SCREEN = Number(process.env.QA_CRAWL_MAX_PER_SCREEN || Infinity);
if (!(BUDGET_MS > 0 && Number.isFinite(BUDGET_MS)) || !(MAX_PER_SCREEN > 0)) throw new Error('Invalid crawl limits');
const progress = process.env.QA_CRAWL_PROGRESS === '1';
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
    ...skipped.map((d) => `SKIP  ${d.screen} | ${d.label} | ${d.detail}`),
  ];
  for (const l of lines) console.log(l);
  // The all-clear is withheld whenever a failure line was written, not only when a tap was dead or the app crashed.
  const failures = dead.length + gone.length + crashes.length + wrong.length;
  if (complete && failures === 0) console.log(`CRAWL: ${ok.length} tested controls responded, ${skipped.length} skipped.`);
  else console.log(`CRAWL: NOT clean - ${failures} failure line(s) above, so no all-clear.`);
}

// A crawl that runs out of budget must never look green.
setTimeout(() => { writeReport(false, 'budget spent'); fs.writeFileSync(`${OUT}/crawl-watchdog.txt`, new Date().toISOString()); process.exit(3); }, BUDGET_MS + 60000);

// ---------------------------------------------------------------- CDP client (same technique as qa.mjs)
const lower = (src) => transformSync('(' + src + ')', { target: 'es2017' }).code.trim().replace(/;$/, '');
// React catches rendering errors, so Runtime.exceptionThrown alone misses them.
// Keep failures between polls, including a fallback removed before the next read.
function watchScreenGuard() {
  const key = Symbol.for('qa.screenGuard');
  if (!window[key]) {
    const selector = 'section.screen[role="alert"]';
    const state = { pending: false };
    window[key] = state;
    const inspect = node => {
      if (node.nodeType !== 1) return;
      const alert = node.closest(selector) || node.querySelector(selector);
      if (alert?.textContent.includes('This page could not open.')) state.pending = true;
    };
    inspect(document.documentElement);
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) inspect(node);
      }
    }).observe(document, { childList: true, subtree: true });
  }
  const failed = window[key].pending;
  window[key].pending = false; // allow navigation away after recording the failure
  return failed;
}
const guardCheck = `(${lower(watchScreenGuard.toString())})()`;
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
    const call = `(${lower(typeof fn === 'string' ? fn : fn.toString())})(...${JSON.stringify(args)})`;
    const r = await this.send('Runtime.evaluate', { expression: `${guardCheck} ? {guardFailed:true} : Promise.resolve(${call}).then(value => ({value}))`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    if (r.result.value.guardFailed) {
      // Persist even if an optional cleanup or attachment step catches the error.
      consoleErrors.push('PAGEERR ScreenGuard: This page could not open.');
      throw new Error('ScreenGuard: This page could not open.');
    }
    return r.result.value.value;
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
const clickText = (re) => page.evaluate((src) => { const r = new RegExp(src, 'i'); const b = [...document.querySelectorAll('button, [role="tab"], a, .big-card')].find((x) => r.test((x.textContent || '').trim()) && x.offsetParent !== null); if (!b) return false; b.click(); return true; }, typeof re === 'string' ? re : re.source);

/** Every interactive control inside the screen body, in reading order, with a stable-ish label. */
const controls = (target = null) => page.evaluate((want) => {
  const SEL = 'button, a[href], [role="button"], [role="tab"], summary, input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])';
  const root = document.querySelector('main') || document.body;
  const out = [];
  const counts = new Map();
  for (const el of root.querySelectorAll(SEL)) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (r.width < 8 || r.height < 8 || st.visibility === 'hidden' || st.display === 'none') continue;
    if (el.matches(':disabled,[aria-disabled="true"]') || el.closest('[aria-hidden="true"],[inert]')) continue;
    if (el.getAttribute('role') === 'tab' && el.getAttribute('aria-selected') === 'true') continue; // already the open tab
    const tag = el.tagName.toLowerCase(), type = el.getAttribute('type') || '';
    const field = el.labels?.[0]?.cloneNode(true);
    field?.querySelectorAll('input,select,textarea').forEach(x => x.remove());
    const bot = el.matches('.bot-choices [role="radio"]');
    const group = el.matches('[role="radio"]') ? el.closest('[role="radiogroup"]')?.getAttribute('aria-label') : '';
    const gameChoice = ['Time control', 'Colour', 'Special game', 'Opponent strength'].includes(group) ? group : '';
    // The due count, descriptive text and "Selected" suffix can change between visits.
    const title = (bot || el.matches('button.big-card')) && el.querySelector('strong')?.textContent;
    const label = (el.getAttribute('aria-label') || title || field?.textContent || el.getAttribute('placeholder') || el.textContent || el.name || '').replace(/\s+/g, ' ').trim() || '<' + tag + '>';
    const parents = [];
    for (let d = el.closest('details'); d; d = d.parentElement?.closest('details')) {
      const summary = d.querySelector(':scope > summary');
      if (summary && !summary.contains(el)) parents.unshift(summary.textContent.trim().replace(/^Reviews due · \d+$/, 'Reviews due'));
    }
    const key = JSON.stringify([tag, type, label, parents, gameChoice]);
    const ordinal = (counts.get(key) || 0) + 1;
    counts.set(key, ordinal);
    if (!want) { out.push({ label, tag, type, ordinal, parents, bot, gameChoice }); continue; }
    if (want.tag !== tag || want.type !== type || want.label !== label || want.ordinal !== ordinal || want.gameChoice !== gameChoice || JSON.stringify(want.parents) !== JSON.stringify(parents)) continue;
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const box = el.getBoundingClientRect();
    for (const factor of [0.5, 0.25, 0.75]) {
      // A midpoint tap does nothing when the slider is already at its default midpoint.
      const fraction = type === 'range' ? (el.valueAsNumber > (Number(el.min) + Number(el.max))/2 ? .25 : .75) : .5;
      const x = Math.round(box.x + box.width * fraction), y = Math.round(box.y + box.height * factor);
      const hit = document.elementFromPoint(x, y);
      if (hit && el.contains(hit)) return { x, y, w: Math.round(box.width), h: Math.round(box.height), selected: el.getAttribute('aria-checked') === 'true' };
    }
    return null;
  }
  return want ? null : out;
}, target);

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
    choice: [...m.querySelectorAll('details,[aria-checked],[aria-pressed],[aria-expanded]')].map(el => el.open ?? el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed') ?? el.getAttribute('aria-expanded')).join('|'),
    count: m.querySelectorAll('button, a[href], [role="tab"], input, select, textarea').length,
    tabs: [...m.querySelectorAll('[role="tab"][aria-selected="true"]')].map((t) => t.textContent.trim()).join(','),
    form: [...m.querySelectorAll('input, select, textarea')].map((i) => `${i.name || i.id}=${i.type === 'checkbox' || i.type === 'radio' ? i.checked : i.value}`).join('|'),
  };
});

// Do not inspect or select actual documents. Verify the OS handoff and cancellation
// before touching the WebView, whose JavaScript may be paused behind the picker.
async function checkNativeHandoff(label) {
  const file = /^(Export backup|Restore from file|Choose opponent PGN file|Choose \.pgn file|Import (?:a )?(?:file|PGN)(?: from file)?)$/i.test(label);
  const share = /^(Share reports|Share problem report)$/i.test(label);
  if (!file && !share) return '';
  const focus = () => sh('adb shell dumpsys window').split(/\r?\n/).find(line => /mCurrentFocus=/.test(line)) || '';
  const app = /org\.grandmasterforge\.app\//;
  const picker = /com\.(?:google\.)?android\.documentsui\//;
  const chooser = /(?:ChooserActivity|IntentResolver|com\.android\.intentresolver\/)/i;
  const waitFor = async (match, seconds) => {
    const deadline = Date.now() + seconds * 1000;
    do {
      if (match.test(focus())) return true;
      await sleep(300);
    } while (Date.now() < deadline);
    return false;
  };
  if (!await waitFor(file ? picker : chooser, share ? 6 : 30)) {
    if (label === 'Share problem report' && app.test(focus()) && (await txt()).includes('No problems recorded.')) {
      return 'empty report notice displayed; no share sheet tested';
    }
    throw new Error('Native handoff not observed: ' + label);
  }
  sh('adb shell input keyevent 4');
  if (!await waitFor(app, 12)) throw new Error('App did not regain focus after cancelling ' + label);
  return (file ? 'document picker' : 'share sheet') + ' opened and cancelled, app refocused; no file selected, saved or sent';
}

const appAlive = async () => {
  if (!(sh('adb shell pidof org.grandmasterforge.app') || '').trim()) return false;
  try { await page.send('Runtime.evaluate', { expression: 'document.readyState' }); return true; } catch { return false; }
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
  const actions = document.querySelector('.live-actions');
  return shown(board) && !!actions?.getClientRects().length;

});

/** Leave a live game the way a player does - resign, confirm, Done - so the next screen opens on the real app. */
/** Everything the live-game detector looks at, printed at the moment it fires. The detector is a guess about the screen;
 *  when the guess is wrong this is the only way to see why without a second run spent on the wrong theory. */
const detectorSnapshot = () => page.evaluate(() => {
  const box = (el) => { if (!el) return ''; const r = el.getBoundingClientRect(); return `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`; };
  const shown = (el) => { if (!el || el.offsetParent === null) return false; const r = el.getBoundingClientRect(); return r.width > 40 && r.height > 40; };
  const boards = [...document.querySelectorAll('cg-board')];
  const resigns = [...document.querySelectorAll('button')].filter((b) => /^resign$/i.test((b.textContent || '').trim()));
  return {
    boards: boards.length, boardShown: boards.map(shown), boardBox: boards.map(box),
    resigns: resigns.length, resignShown: resigns.map(shown), resignText: resigns.map((b) => b.textContent.trim()), resignBox: resigns.map(box),
    turnStrip: !!document.querySelector('[data-testid=turn-status]'), resultCard: !!document.querySelector('[aria-label="Game result"]'),
    headings: [...document.querySelectorAll('h1,h2,h3')].map((h) => (h.textContent || '').trim()).filter(Boolean).slice(0, 4),
    nav: [...document.querySelectorAll('nav.bottom-nav button')].map((b) => b.textContent.trim()),
    text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
  };
});

async function leaveGame() {
  await dismiss();
  const result = () => page.evaluate(() => !!document.querySelector('[aria-label="Game result"]'));
  if (await liveGame()) {
    // Prefer a no-result exit, even on disposable QA data.
    let confirm = '';
    if (await clickLabel('End without a result')) confirm = 'End game';
    else if (await clickText('^(White|Black) resigns$')) confirm = 'Resign';
    else if (await clickText('^Resign$')) confirm = 'Yes, resign';
    if (!confirm) throw new Error('No game exit: ' + JSON.stringify(await detectorSnapshot()));
    await sleep(250);
    if (!await clickLabel(confirm)) throw new Error('Game confirmation missing: ' + confirm);
    await until(result, 'Expected a game result', 15000);
  }
  if (await result()) {
    await clickLabel('Done');
    await until(async () => !await result(), 'Game result did not close');
  }
  return true;
}

// Never tapped: these either destroy the player's data or leave the app (system browser / sign-in).
const SKIP = /delete|remove|reset|erase|wipe|clear all|start over|sign out|log out|uninstall|sign in|sign-in|log in|login|connect to lichess|delete everything/i;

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


async function until(test, detail, ms = 30000) {
  const end = Date.now() + ms;
  do {
    if (await test()) return;
    await sleep(140);
  } while (Date.now() < end);
  throw new Error(detail + ': ' + (await txt()).slice(0, 135));
}

const at = title => page.evaluate(title => {
  const screen = document.querySelector('main section.screen');
  return screen?.getAttribute('aria-label') === title && !screen.querySelector('.loading-slot');
}, title);
async function rootTab(name) {
  if (!await backToTabs() || !await nav(name)) throw new Error('Missing tab ' + name);
  await until(() => at(name === 'Play' ? 'Chess Boy' : name), 'Root did not open ' + name);
}
async function area(name) {
  await rootTab('Train');
  const clicked = await page.evaluate(name => {
    // "Openings" occurs twice. The first shortcut may go straight into practice.
    const button = [...document.querySelectorAll('main button.big-card')].find(el =>
      !el.closest('details') && el.querySelector('strong')?.textContent.trim() === name);
    button?.click();
    return !!button;
  }, name);
  if (!clicked) throw new Error('No training card ' + name);
  await until(() => at(name), 'Training area did not open ' + name);
}
const openingTabActive = label => page.evaluate(label => {
  const picker = document.querySelector('select[aria-label="Openings sections"]');
  if (picker?.offsetParent) return picker.options[picker.selectedIndex]?.textContent.trim() === label;
  return document.querySelector('[aria-label="Openings sections"] [aria-selected="true"]')?.textContent.trim() === label;
}, label);
async function openOpenings(tab = 'My openings') {
  await area('Openings');
  await page.evaluate(() => {
    const summary = [...document.querySelectorAll('main details summary')].find(el => el.textContent.trim() === 'Your own opening sets');
    if (summary && !summary.parentElement.open) summary.click();
  });
  await clickLabel('Open my sets');
  await until(() => openingTabActive('My openings'), 'Opening repertoire did not open');
  if (tab === 'My openings') {
    await until(() => page.evaluate(() => !!document.querySelector('main button.arsenal-row')), 'Missing opening set');
    return;
  }
  await page.evaluate(label => {
    const picker = document.querySelector('select[aria-label="Openings sections"]');
    if (picker?.offsetParent) {
      const option = [...picker.options].find(x => x.textContent.trim() === label);
      if (!option) throw new Error('Missing opening option ' + label);
      picker.value = option.value;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      [...document.querySelectorAll('[aria-label="Openings sections"] [role=tab]')].find(el => el.textContent.trim() === label)?.click();
    }
  }, tab);
  await until(async () => await at('Openings') && await openingTabActive(tab), 'Missing opening section ' + tab);
}
const SCREENS = [
  ...['Play','Today','Train','Progress'].map(name => ({ name, open: () => rootTab(name) })),
  { name: 'Settings', open: async () => {
    await rootTab('Today');
    await clickLabel('Settings');
    await until(() => at('Settings'), 'Settings did not open');
  } },
  { name: 'Train > Openings (my sets)', open: () => openOpenings() },
  ...['Practice','After games','New ideas','Opponent prep'].map(tab => ({
    name: 'Train > Openings > ' + tab, open: () => openOpenings(tab)
  })),
  ...['Middlegames','Puzzles','Endgames','Special games'].map(name => ({
    name: 'Train > ' + name, open: () => area(name)
  })),
];

/** Why the screen changed, or '' when the tap did nothing at all. */
function judge(before, after, label) {
  if (after.url !== before.url) return 'moved to ' + after.url;
  if (after.dialog && !before.dialog) return 'opened a dialog';
  if (after.text !== before.text) return 'the screen text changed';
  if (after.tabs !== before.tabs) return 'switched to the "' + after.tabs + '" section';
  if (after.choice !== before.choice) return 'changed selection or expanded a section';
  if (after.form !== before.form) return 'changed a control value';
  if (after.count !== before.count) return 'the controls on screen changed';
  if (after.focus !== before.focus && /^(INPUT|TEXTAREA|SELECT)\|/.test(after.focus)) return 'focused ' + after.focus;
  return '';
}

// ---------------------------------------------------------------- the proof Main asked for: a thumb tap on a set card
async function openingCardTap() {
  await leaveGame();
  await openOpenings();
  const rows = await page.evaluate(() => [...document.querySelectorAll('.arsenal-row')].map((e) => e.tagName.toLowerCase()));
  const inert = rows.length > 0 && rows.some((t) => t !== 'button');
  if (inert) throw new Error('Opening set rows are not buttons');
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
  await until(async () => await openingTabActive('Practice') && /learn this move|nothing due in|to play|move [0-9]+/i.test(await txt()), 'Opening drill did not load');
  await sleep(1500);
  const t = await txt();
  const opened = await openingTabActive('Practice') && /learn this move|nothing due in|to play|move [0-9]+/i.test(t);
  console.log(`${opened ? 'PASS' : 'FAIL'}  tapping the opening set card "${first.label}" with a real touch opens the drill (+${Math.round((Date.now() - T_START) / 1000)}s) :: ${t.slice(0, 140)}`);
  results.push({ screen: 'Train > Openings (my sets)', label: 'set card: ' + first.label, verdict: opened ? 'ok' : 'dead', detail: opened ? 'opened the drill on a real touch tap' : 'a real touch tap on the set card did nothing' });
  await dismiss();
}

// ---------------------------------------------------------------- crawl
function checkpoint(screen, current, total) {
  if (!progress) return;
  console.log('CRAWL ' + screen + ' ' + current + '/' + total + ' elapsed=' + Math.round((Date.now() - T_START) / 1000) + 's');
  fs.writeFileSync(OUT + '/crawl-progress.json', JSON.stringify({complete:false,screen,current,total,results,notes,consoleErrors},null,2));
}

async function crawlScreen(sc) {
  await leaveGame();
  await sc.open();
  await sleep(350);
  const els = await controls();
  if (!els.length) throw new Error('No interactive controls on ' + sc.name);
  checkpoint(sc.name, 0, els.length);
  let tapped = 0;
  for (let i = 0; i < els.length; i++) {
    if (Date.now() - T_START > BUDGET_MS) { notes.push('budget spent during ' + sc.name); return; }
    const entry = els[i];
    const label = entry.label + (entry.ordinal > 1 ? ' [#' + entry.ordinal + ']' : '');
    if (SKIP.test(label) || entry.tag === 'a' || entry.type === 'file') {
      const detail = entry.type === 'file' ? 'system file picker' : entry.tag === 'a' ? 'link' :
        'protected action matching ' + label.match(SKIP)[0];
      results.push({ screen: sc.name, label, verdict: 'skipped', detail });
      continue;
    }
    if (tapped >= MAX_PER_SCREEN) throw new Error('Control limit reached before ' + label);
    if (i > 0) {
      await leaveGame();
      await sc.open();
      await sleep(220);
    }
    // Navigating away remounts collapsed details. Reopen only this control's ancestors.
    for (const [depth, name] of entry.parents.entries()) {
      const summary = (await controls()).filter(c => c.tag === 'summary' &&
        c.label.replace(/^Reviews due · \d+$/, 'Reviews due') === name &&
        JSON.stringify(c.parents) === JSON.stringify(entry.parents.slice(0, depth)));
      if (summary.length !== 1) throw new Error('Missing or ambiguous section: ' + name);
      const expanded = () => page.evaluate(name => [...document.querySelectorAll('main details[open] > summary')]
        .some(s => s.textContent.trim().replace(/^Reviews due · \d+$/, 'Reviews due') === name), name);
      if (!await expanded()) {
        const point = await controls(summary[0]);
        if (!point) throw new Error('Cannot tap section: ' + name);
        await page.touchscreen.tap(point.x, point.y);
        await until(expanded, 'Section did not open: ' + name);
      }
    }
    let target = await controls(entry);
    if (!target) { await sleep(750); target = await controls(entry); }
    if (entry.gameChoice && target?.selected) {
      const alternate = (await controls()).find(c => c.gameChoice === entry.gameChoice &&
        c.label !== entry.label && c.label !== 'Custom' && JSON.stringify(c.parents) === JSON.stringify(entry.parents));
      const point = alternate && await controls(alternate);
      if (!point) throw new Error('Cannot switch away from ' + label);
      await page.touchscreen.tap(point.x, point.y);
      await until(async () => (await controls(alternate))?.selected === true && (await controls(entry))?.selected === false,
        'Alternative did not become selected: ' + alternate.label);
      target = await controls(entry);
    }
    if (entry.bot && target?.selected) {
      // Pip may be the only unlocked bot. Leave bot mode before testing its actual selection.
      const alternate = (await controls()).find(c => c.label === 'Other computer settings');
      const point = alternate && await controls(alternate);
      if (!point) throw new Error('Cannot deselect ' + label);
      await page.touchscreen.tap(point.x, point.y);
      await until(async () => (await controls(entry))?.selected === false, 'Bot still selected: ' + label);
      target = await controls(entry);
    }
    if (!target) {
      results.push({ screen: sc.name, label, verdict: 'gone', detail: 'missing or obscured when re-opened' });
      continue;
    }

    // Scroll can still be settling on slower WebViews. Recheck the actual hit target
    // after the next frame before committing to a navigation or game start.
    await sleep(260);
    target = await controls(entry);
    if (!target) {
      results.push({screen:sc.name,label,verdict:'gone',detail:'target moved before touch'});
      continue;
    }
    const before = await snapshot();
    const saveNow = sc.name === 'Settings' && entry.label === 'Save now';
    if (saveNow) {
      // QA's Google provider always returns 503. A quick retry can start and
      // finish between snapshots, leaving the same error on both screens.
      await page.evaluate(({ x, y }) => {
        const button = document.elementFromPoint(x, y)?.closest('button');
        if (!button || button.disabled || button.textContent.trim() !== 'Save now') throw Error('Save now target changed');
        let started = false, finished = false;
        const observer = new MutationObserver(records => {
          for (const record of records) {
            if (record.oldValue === null) started = true;
            else if (started) finished = true;
          }
        });
        observer.observe(button, { attributes: true, attributeFilter: ['disabled'], attributeOldValue: true });
        window.__qaSaveRetry = {
          done: () => finished && button.isConnected && !button.disabled &&
            document.body.innerText.includes('Your last save did not finish. Your games are still on this phone.'),
          stop: () => observer.disconnect(),
        };
      }, { x: target.x, y: target.y });
    }
    try {
      await page.touchscreen.tap(target.x, target.y);
      if (saveNow) await until(() => page.evaluate(() => window.__qaSaveRetry?.done() === true),
        'Save now must disable, re-enable and report the failed QA save');
    } finally {
      if (saveNow) await page.evaluate(() => {
        window.__qaSaveRetry?.stop();
        delete window.__qaSaveRetry;
      });
    }
    await sleep(300);
    const handoff = await checkNativeHandoff(entry.label);
    if (!(await appAlive())) {
      results.push({ screen: sc.name, label, verdict: 'crash', detail: 'the app stopped responding after this tap' });
      if (!(await relaunch())) { notes.push('the app did not come back after the crash; crawl stopped'); return; }
      continue;
    }
    // Poll for up to five seconds for a live game or a changed screen, and record which happened. One look after 600ms was
    // how the crawl started a game, saw nothing yet, filed "the screen text changed", and only then landed on a board it
    // could not leave - the board that then broke every later screen.
    const startsGame = (sc.name === 'Play' && ['Play', 'Two players on this phone'].includes(entry.label)) ||
      (sc.name === 'Train > Endgames' && entry.label === 'Practise') || (sc.name === 'Train > Special games' && entry.label === 'Start game');
    let startedGame = false, after = before, why = saveNow ? 'verified save retry and local data warning' : handoff;
    if (handoff) await snapshot();
    if (startsGame) {
      // A loading message during game creation is not proof that the board opened.
      await until(liveGame, 'No playable board after ' + label, 30000);
      startedGame = true;
    }
    for (let i = 0; !startedGame && !handoff && !saveNow && i < 10; i++) {
      await sleep(500);
      if (await liveGame()) { startedGame = true; break; }
      after = await snapshot();
      why = judge(before, after, label);
      if (why) break;
    }
    if (startedGame) { after = await snapshot(); why = why || 'started a game'; }
    if (entry.gameChoice) {
      await until(async () => (await controls(entry))?.selected === true, 'Selection failed: ' + label);
      why = 'verified selected option in ' + entry.gameChoice;
    }
    if (entry.label === 'Re-run phone speed test') {
      await until(async () => (await txt()).includes('Speed test finished.'), 'Missing benchmark completion', 30000);
      why = 'speed test finished';
    }
    if (entry.bot) {
      await until(async () => (await controls(entry))?.selected === true, 'Bot did not become selected: ' + label);
      why = 'selected the requested bot';
    }
    if (entry.label === 'Watch two computers') {
      await until(() => at('Watch computers'), 'Watch computers did not open');
      why = 'opened Watch computers';
    }
    results.push({ screen: sc.name, label, verdict: why ? 'ok' : 'dead', detail: why || `no visible change: ${target.w}x${target.h} at ${target.x},${target.y}` });
    tapped++;
    if (startedGame) await leaveGame();
    // Close Android's system picker/keyboard before navigating to the next control.
    if (entry.tag === 'select' || entry.tag === 'textarea' || (entry.tag === 'input' && !['checkbox','radio','range','button'].includes(entry.type))) {
      sh('adb shell input keyevent 4');
      await sleep(220);
    }
    checkpoint(sc.name, i + 1, els.length);
  }
}

// ---------------------------------------------------------------- main
if (!(await attach())) { console.log('FAIL  crawl could not attach to the app'); writeReport(false, 'could not attach'); process.exit(1); }
function failedScreen(name, error) {
  const detail = String(error?.message || error).slice(0,300);
  notes.push(name + ': ' + detail);
  results.push({screen:name,label:'<navigation>',verdict:'wrong-screen',detail});
}
try { await openingCardTap(); } catch (e) { failedScreen('Train > Openings (my sets)', e); }
for (const sc of SCREENS) {
  if (Date.now() - T_START > BUDGET_MS) { notes.push('budget spent before ' + sc.name); break; }
  try { await crawlScreen(sc); } catch (e) { failedScreen(sc.name, e); }
}
try {
  await leaveGame();
  await rootTab('Today');
  await sleep(750);
  if (await liveGame()) {
    await leaveGame();
    await rootTab('Today');
    throw new Error('Late game start after cleanup');
  }
  if (!await at('Today')) throw new Error('Could not restore Today');
} catch (e) { failedScreen('Final WebView check', e); }
for (const err of consoleErrors.filter(x => x.startsWith('PAGEERR '))) failedScreen('WebView', err);
const complete = Date.now() - T_START <= BUDGET_MS && !notes.some((n) => /budget spent/.test(n));
writeReport(complete, complete ? '' : 'time budget');
page?.close();
const bad = results.filter((r) => !['ok','skipped'].includes(r.verdict));
process.exit(bad.length || !complete ? 1 : 0);
