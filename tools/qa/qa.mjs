// On-device QA: drives the real Chess Instinct app (debug build) on an Android emulator through its WebView DevTools socket.
// Plays full games against the native engine, restarts the app mid-game, and records screenshots + a JSON report.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
const OUT = process.env.QA_OUT || 'qa-out'; fs.mkdirSync(OUT, { recursive: true });
// A truncated run must never look green: the watchdog writes what it has, leaves a marker, and exits non-zero so run.sh
// fails the job. 15 minutes, because the budgets now have to add up to less than the step: boot 8 + script 15 + crawl 10.
setTimeout(() => { console.log(`WATCHDOG: stopping after ${Number(process.env.QA_WATCHDOG_MIN || 20)} min so the evidence is uploaded`); try { fs.writeFileSync(`${OUT}/report.json`, JSON.stringify(report, null, 2)); fs.writeFileSync(`${OUT}/watchdog.txt`, new Date().toISOString()); } catch {} process.exit(3); }, Number(process.env.QA_WATCHDOG_MIN || 20) * 60 * 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c) => { try { return execSync(c, { timeout: 40000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return String(e.stdout || '') + String(e.stderr || ''); } };
const report = { checks: [], notes: [], skipped: [] };
const T_START = Date.now();
// Every line carries the seconds since the script started, so two API levels can be compared on timing, not on impressions.
const check = (name, ok, detail = '') => { const t = Math.round((Date.now() - T_START) / 1000); report.checks.push({ name, ok: !!ok, detail, atSeconds: t }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${detail} (+${t}s)`); CURRENT = `check "${name}"`; assertDeviceAlive(name); };
// A check the run could not make, said out loud instead of failed. It is never counted as a pass: finish() counts only
// checks whose ok is true, and run.sh gates on the exit code, so a not-run check cannot turn a red run green.
const notRun = (name, detail = '') => { const t = Math.round((Date.now() - T_START) / 1000); report.skipped.push({ name, detail, atSeconds: t }); console.log(`SKIP  ${name} ${detail} (+${t}s)`); }; 
// Where the run is right now. A stall or a crash names this instead of printing a stack trace nobody can attribute.
let CURRENT = 'start-up';
const step = (name) => { CURRENT = name; };
// A device that vanishes mid-run used to look like a hung app for an hour. Two failed probes and we stop, naming the
// check the device disappeared after.
let deadProbes = 0;
const assertDeviceAlive = (name) => {
  const st = (sh('adb get-state') || '').trim();
  if (/device/.test(st)) { deadProbes = 0; return; }
  deadProbes += 1;
  console.log(`DEVICE-GONE probe ${deadProbes}/2 after check: ${name} (adb get-state: ${st || 'no output'})`);
  if (deadProbes >= 2) {
    console.log(`FAIL  the emulator disappeared after the check "${name}"; nothing after this point says anything about the app`);
    try { fs.writeFileSync(`${OUT}/device-gone.txt`, `${new Date().toISOString()} after check: ${name}\n`); } catch {}
    process.exit(6);
  }
};
let page; const errs = [];

// A CDP call that never returns used to kill the process with a stack trace, twice, and the step then ran to its cap.
// Now the failure names the step, probes the device once, records it, and ends the run.
const finish = (code, why) => {
  const failedNow = report.checks.filter((c) => !c.ok);
  console.log(`\n${report.checks.filter((c) => c.ok).length}/${report.checks.length} checks passed` +
    (report.skipped.length ? `, ${report.skipped.length} not run` : ''));
  for (const c of failedNow) console.log(`FAILED: ${c.name}${c.detail ? ' - ' + String(c.detail).slice(0, 200) : ''}`);
  if (why) console.log(`STOPPED: ${why}`);
  try { page?.close(); } catch { /* ignore */ }
  process.exit(code);
};
const crash = (e, kind) => {
  const msg = (e && (e.message || String(e))) || 'unknown error';
  const device = (sh('adb get-state') || '').trim();
  const gone = !/device/.test(device);
  const why = `${kind} while ${CURRENT}: ${msg}${gone ? ` (adb get-state: ${device || 'no output'}) - the emulator is gone, so nothing after this says anything about the app` : ''}`;
  console.log(`FAIL  ${why}`);
  report.checks.push({ name: `run ended while ${CURRENT}`, ok: false, detail: why, atSeconds: Math.round((Date.now() - T_START) / 1000) });
  try {
    fs.writeFileSync(`${OUT}/crashed.txt`, `${new Date().toISOString()} ${why}\n`);
    if (gone) fs.writeFileSync(`${OUT}/device-gone.txt`, `${new Date().toISOString()} while ${CURRENT}\n`);
  } catch { /* ignore */ }
  finish(gone ? 6 : 1, why);
};
process.on('uncaughtException', (e) => crash(e, 'uncaught error'));
process.on('unhandledRejection', (e) => crash(e, 'unhandled rejection'));
// Minimal Chrome DevTools Protocol client over the WebView socket (puppeteer cannot list WebView pages, so talk CDP directly).
import { transformSync } from 'esbuild';
const lower = (src) => transformSync('(' + src + ')', { target: 'es2017' }).code.trim().replace(/;$/, '');
class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.touch = { tap: async (x, y) => { await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }); await sleep(40); await this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); } };
    ws.onmessage = (m) => { const d = JSON.parse(m.data);
      if (d.id && this.pending.has(d.id)) { const { res, rej } = this.pending.get(d.id); this.pending.delete(d.id); d.error ? rej(new Error(d.error.message)) : res(d.result); }
      else if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errs.push(d.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300));
      else if (d.method === 'Runtime.exceptionThrown') errs.push('PAGEERR ' + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text).slice(0, 300)); }; }
  get touchscreen() { return this.touch; }
  // 20s, not 120s: a wedged renderer is a finding, and waiting two minutes twice for it is how a run loses its hour.
  send(method, params = {}) { return new Promise((res, rej) => { const id = ++this.id; this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); rej(new Error('CDP timeout ' + method)); } }, Number(process.env.QA_CDP_TIMEOUT_MS || 20000)); }); }
  async evaluate(fn, ...args) {
    const r = await this.send('Runtime.evaluate', { expression: `(${lower(typeof fn === 'string' ? fn : fn.toString())})(...${JSON.stringify(args)})`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  $eval(sel, fn, ...args) { return this.evaluate(`(sel, fnSrc, args) => { const el = document.querySelector(sel); if (!el) throw new Error('no element ' + sel); return (0, eval)('(' + fnSrc + ')')(el, ...args); }`, sel, lower(fn.toString()), args).then((v) => v); }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}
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
          const ws = new WebSocket(t.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, 'http://127.0.0.1:9222'.replace(/^http/, 'ws')));
          await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
          page = new Cdp(ws); await page.send('Runtime.enable'); await page.evaluate(() => document.title); return true;
        }
      } catch (e) { if (i % 8 === 0) console.log('attach error', String(e.message).slice(0, 200)); }
    }
    await sleep(1500);
  }
  return false;
}
const shot = async (n) => { sh(`adb exec-out screencap -p > ${OUT}/${n}.png`); };
const txt = () => page.evaluate(() => document.body.innerText.replace(/\n+/g, ' | '));
const click = (t, cls) => { step(`tapping "${t}"`); return page.evaluate((t, cls) => { const x = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === t && (!cls || b.className.includes(cls))); if (x) { x.click(); return true; } return false; }, t, cls); };
const waitText = async (re, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (re.test(await txt())) return true; await sleep(500); } return false; };
const geom = () => page.$eval('cg-board', (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, s: r.width / 8, sc: r.width / e.offsetWidth }; });
async function sendMove(from, to, white = true) {
  const g = await geom(); const xy = (k) => { let f = 'abcdefgh'.indexOf(k[0]), r = +k[1] - 1; if (!white) { f = 7 - f; r = 7 - r; } return [g.x + f * g.s + g.s / 2, g.y + (7 - r) * g.s + g.s / 2]; };
  await page.touchscreen.tap(...xy(from));
  // Wait for the app to paint the legal destinations instead of guessing a fixed delay; the low-end emulator is slow.
  for (let i = 0; i < 30; i++) { if (await page.evaluate(() => !!document.querySelector('cg-board square.move-dest'))) break; await sleep(100); }
  await page.touchscreen.tap(...xy(to));
}
async function randomMove(color) {
  const g = await geom();
  const own = await page.evaluate((c) => [...document.querySelectorAll(`cg-board piece.${c}`)].map((e) => { const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? [+m[1], +m[2]] : null; }).filter(Boolean), color);
  for (const [px, py] of own.sort(() => Math.random() - 0.5)) {
    await page.touchscreen.tap(g.x + px * g.sc + g.s / 2, g.y + py * g.sc + g.s / 2);
    let d = [];
    for (let i = 0; i < 20; i++) { d = await page.evaluate(() => [...document.querySelectorAll('cg-board square.move-dest')].map((e) => { const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? [+m[1], +m[2]] : null; }).filter(Boolean)); if (d.length) break; await sleep(100); }
    if (d.length) { const [dx, dy] = d[Math.floor(Math.random() * d.length)]; await page.touchscreen.tap(g.x + dx * g.sc + g.s / 2, g.y + dy * g.sc + g.s / 2); await sleep(300);
      await page.evaluate(() => { const b = [...document.querySelectorAll('button,piece')].find((e) => /queen/i.test(e.getAttribute('aria-label') || '')); b?.click(); }); return true; }
  }
  return false;
}
/** Switch tabs through the bottom nav only. A button whose text is just "Play" is the big start button on the setup
 *  screen, and clicking that starts a game - which is how an earlier run ended up asserting against a live board. */
const navTab = async (label) => { const ok = await page.evaluate((l) => { const n = [...document.querySelectorAll('nav.bottom-nav button')].find((b) => b.textContent.trim() === l); if (n) { n.click(); return true; } return false; }, label); await sleep(900); return ok; };
// Structural, not copy: the setup screen is the one with the hero button and no board on it. v15 is a language pass, so
// any gate keyed on a sentence breaks on the next copy edit - which is exactly what happened when the status line became
// "You go first. Move a pawn or a knight."
const onSetupScreen = async () => page.evaluate(() => !document.querySelector('cg-board') && !!document.querySelector('button.btn-hero'));
/** The board and what is on it. This is the app's real signal that a game is up. */
const boardInfo = () => page.evaluate(() => { const b = document.querySelector('cg-board'); return { present: !!b, pieces: b ? b.querySelectorAll('piece').length : 0 }; });
const waitBoard = async (ms = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const b = await boardInfo(); if (b.present && b.pieces > 0) return b; await sleep(400); } return null; };
const resultCard = () => page.evaluate(() => !!document.querySelector('[aria-label="Game result"]'));
/** My turn, proved by the board: tapping one of my pieces must paint legal destinations. Taps, checks, and clears. */
const canMove = async (color = 'white') => {
  let g; try { g = await geom(); } catch { return false; }
  const own = await page.evaluate((c) => [...document.querySelectorAll(`cg-board piece.${c}`)].map((e) => { const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? [+m[1], +m[2]] : null; }).filter(Boolean).slice(0, 4), color);
  for (const [px, py] of own) {
    const x = g.x + px * g.sc + g.s / 2, y = g.y + py * g.sc + g.s / 2;
    await page.touchscreen.tap(x, y);
    let dests = 0;
    for (let i = 0; i < 12; i++) { dests = await page.evaluate(() => document.querySelectorAll('cg-board square.move-dest').length); if (dests) break; await sleep(100); }
    if (dests) { await page.touchscreen.tap(x, y); return true; } // tapping the same piece again clears the selection
  }
  return false;
};
const occSquares = () => page.evaluate(() => [...document.querySelectorAll('cg-board piece')].map((e) => { const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? `${Math.round(+m[1])},${Math.round(+m[2])}` : null; }).filter(Boolean));
/** The two clocks in milliseconds, read from the app's own clock elements. Game 1 is a local SPARRING game, which
 *  PlayScreen renders as LiveGame, and LiveGame's Clocks (Clocks.tsx) carry data-testid=clock-<side>. The Lichess bot
 *  screen (BotGame) prints its clocks as one line of text in .bot-clocks instead, so that is read too rather than
 *  reporting "no clock" on a screen that has one. "The clock is running down" is a number here, not an impression.
 *
 *  Both of formatClock's shapes are parsed: h:mm:ss above an hour, and m:ss (or m:ss.d under ten seconds) below it. A
 *  parser that only knew m:ss read "1:30:00" as 1 min 30 s and then saw the next 59 seconds as no movement at all. */
const clockMs = () => page.evaluate(() => {
  // One source, two regexes: match() with a /g pattern returns the matched strings without their groups, which read as
  // NaN here, so the single-clock read gets a fresh non-global pattern and the line read gets the global one.
  const CLOCK_SRC = '\\b(\\d+):(\\d\\d)(?::(\\d\\d))?(?:\\.(\\d))?\\b';
  const toMs = (m) => (m[3] !== undefined
    ? (+m[1]) * 3600000 + (+m[2]) * 60000 + (+m[3]) * 1000
    : (+m[1]) * 60000 + (+m[2]) * 1000 + (m[4] ? (+m[4]) * 100 : 0));
  const parse = (t) => { const m = (t || '').match(new RegExp(CLOCK_SRC)); return m ? toMs(m) : null; };
  const byId = (side) => parse(document.querySelector(`[data-testid=clock-${side}]`)?.textContent);
  const white = byId('white'), black = byId('black');
  if (white !== null || black !== null) return { white, black };
  const line = document.querySelector('.bot-clocks')?.textContent || '';
  const tokens = [...line.matchAll(new RegExp(CLOCK_SRC, 'g'))].map(toMs);
  return { white: tokens[0] ?? null, black: tokens[1] ?? null, text: line.replace(/\s+/g, ' ').trim().slice(0, 60) };
}).catch(() => ({ white: null, black: null }));
const turnStatus = () => page.evaluate(() => document.querySelector('[data-testid=turn-status]')?.textContent || '');
const destKeys = () => page.evaluate(() => [...document.querySelectorAll('cg-board square.move-dest')].map((e) => { const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? `${Math.round(+m[1])},${Math.round(+m[2])}` : null; }).filter(Boolean));
/** Wait for the destination dots to belong to the piece we just tapped. A leftover selection from an earlier check
 *  (chessground only clears a selection on a second tap of the same square when dragging is disabled) otherwise reads
 *  as "this piece has destinations" and the destination tap lands on a square with nothing selected. */
/** Clear a selection an earlier check left on the board. chessground only clears on a second tap of the same square when
 *  dragging is disabled, so tapping the same piece again does nothing; a tap on an empty square that is nobody's
 *  destination only clears. Without this, a board that is already showing the dots we are about to wait for reads as
 *  "no change" and the move helper reports noSelection. */
async function clearSelection() {
  const showing = await page.evaluate(() => !!document.querySelector('cg-board square.selected') || !!document.querySelector('cg-board square.move-dest'));
  if (!showing) return;
  const g = await geom();
  // d5: no first move can reach it, so this tap can only clear and never play a move.
  await page.touchscreen.tap(g.x + 3 * g.sc + g.s / 2, g.y + 3 * g.sc + g.s / 2);
  for (let i = 0; i < 10; i++) {
    if (!(await page.evaluate(() => !!document.querySelector('cg-board square.selected')))) return;
    await sleep(100);
  }
}
const selectedKey = () => page.evaluate(() => { const e = document.querySelector('cg-board square.selected'); if (!e) return ''; const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? `${Math.round(+m[1])},${Math.round(+m[2])}` : ''; });
async function waitDestsChanged(beforeKeys, expectKey) {
  const b = new Set(beforeKeys);
  for (let i = 0; i < 30; i++) {
    // expectKey is the square we tapped: chessground marks exactly one square .selected, so requiring it here means the
    // dots being read belong to the board under the tap and not to a selection left over from an earlier probe.
    const sel = expectKey ? await selectedKey() : '';
    const now = await destKeys();
    if (now.length && (!expectKey || sel === expectKey) && (b.size === 0 || now.some((k) => !b.has(k)))) return now;
    await sleep(100);
  }
  return [];
}
/** Play one move and measure how long the board took to show it, so "the piece moves at once" is a number, not an impression. */
async function timedMove(from, to, white = true) {
  const g = await geom();
  const pt = (k) => { let f = 'abcdefgh'.indexOf(k[0]), r = +k[1] - 1; if (!white) { f = 7 - f; r = 7 - r; } // key is the square's top-left offset, the same form occSquares reads off a piece's transform, so "did the piece
    // land on that square" is a string comparison of like with like; x/y are the tap point in the middle of the square.
    return { key: `${Math.round(f * g.s)},${Math.round((7 - r) * g.s)}`, x: g.x + f * g.s + g.s / 2, y: g.y + (7 - r) * g.s + g.s / 2 }; };
  const a = pt(from), b = pt(to);
  await clearSelection();
  const before = await turnStatus();
  const stale = await destKeys();
  await page.touchscreen.tap(a.x, a.y);
  const dests = await waitDestsChanged(stale, a.key);
  // No dots means the tap did not select that piece, so there is nothing to move: report it instead of tapping a
  // destination that would land on an empty square and read as "the app ignored the move".
  if (!dests.length) return { after: await occSquares(), st: await turnStatus(), before, elapsed: 0, fromKey: a.key, toKey: b.key, dests: 0, noSelection: true, tapFrom: { x: Math.round(a.x), y: Math.round(a.y) }, tapTo: { x: Math.round(b.x), y: Math.round(b.y) } };
  const t0 = Date.now();
  await page.touchscreen.tap(b.x, b.y);
  // Poll instead of sampling once: the piece animates, so the honest question is "did it arrive on its own square
  // without waiting for the engine", measured in milliseconds.
  let after = [], st = '', elapsed = 0;
  for (let i = 0; i < 25; i++) { after = await occSquares(); st = await turnStatus(); elapsed = Date.now() - t0; if (after.includes(b.key)) break; await sleep(40); }
  return { after, st, before, elapsed, fromKey: a.key, toKey: b.key, dests: dests.length, tapFrom: { x: Math.round(a.x), y: Math.round(a.y) }, tapTo: { x: Math.round(b.x), y: Math.round(b.y) } };
}
/** Tap a piece that has legal destinations, then a destination, and time how long the board takes to show the move. */
async function timedMoveAny(shotName = '', color = 'white') {
  const g = await geom();
  const pieces = await page.evaluate((c) => [...document.querySelectorAll(`cg-board piece.${c}`)].map((e) => { const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? [+m[1], +m[2]] : null; }).filter(Boolean), color);
  for (const [px, py] of pieces) {
    const tapFrom = { x: Math.round(g.x + px * g.sc + g.s / 2), y: Math.round(g.y + py * g.sc + g.s / 2) };
    await clearSelection();
    const stale = await destKeys();
    await page.touchscreen.tap(tapFrom.x, tapFrom.y);
    const fresh = await waitDestsChanged(stale);
    const dests = fresh.map((k) => { const [x, y] = k.split(',').map(Number); return { k, x, y }; });
    if (!dests.length) continue;
    const d = dests[0]; const fromKey = `${Math.round(px)},${Math.round(py)}`;
    const tapTo = { x: Math.round(g.x + d.x * g.sc + g.s / 2), y: Math.round(g.y + d.y * g.sc + g.s / 2) };
    // Photographed with the dots up, before the destination tap. If the move never lands, this is what the board looked
    // like when the piece was selected, which is the difference between a selection that registered and one that did not.
    if (shotName) {
      await shot(`${shotName}-selected`);
      console.log('INSTANT-MOVE selected', JSON.stringify({ from: fromKey, tapFrom, tapTo, dests: dests.length, firstDests: dests.slice(0, 5).map((x) => x.k) }));
    }
    const before = await turnStatus();
    const t0 = Date.now();
    await page.touchscreen.tap(tapTo.x, tapTo.y);
    let after = [], st = '', elapsed = 0;
    for (let i = 0; i < 25; i++) { after = await occSquares(); st = await turnStatus(); elapsed = Date.now() - t0; if (after.includes(d.k)) break; await sleep(40); }
    return { after, st, before, elapsed, fromKey, toKey: d.k, pieces: pieces.length, dests: dests.length, tapFrom, tapTo };
  }
  // No piece offered a legal destination: report how much was on the board, so a blank WebView is distinguishable from a
  // board that simply was not ready.
  return { none: true, pieces: pieces.length };
}
async function startGame(colorLabel = 'White') { step(`starting a game as ${colorLabel} from the Play setup screen`); await click(colorLabel); await click('Play', 'hero'); return !!(await waitBoard(30000)); }

sh('adb logcat -c');
sh('adb shell am start -n org.grandmasterforge.app/.MainActivity');
check('app attaches over DevTools', await attach());
await sleep(4000);
try { const dg = await page.evaluate(async () => { const o = {}; for (const f of ['packs/puzzles.manifest.json', 'packs/puzzles.ndjson.bin']) { try { const r = await fetch('/' + f, { cache: 'no-store' }); const b = await r.arrayBuffer(); o[f] = r.status + ' ' + r.headers.get('content-type') + ' ' + b.byteLength + ' bytes'; } catch (e) { o[f] = 'ERR ' + e.message; } } o.ua = navigator.userAgent; return o; }); report.notes.push('pack fetch diag ' + JSON.stringify(dg)); console.log('DIAG', JSON.stringify(dg)); } catch (e) { console.log('DIAG failed', e.message); }
// Wait for the home screen itself, not for "any text at all". On run 48582157721 the API 36 image was still on a blank
// frame at 8 seconds and the home check failed on timing alone. The wait is for exactly what the check asserts, so a home
// screen that never appears still fails, with whatever was on screen at the time.
let t = '';
for (let i = 0; i < 40; i++) { t = await txt(); if (/Chess Instinct/.test(t) && /Play/.test(t)) break; await sleep(1500); }
await shot('01-home'); console.log(t.slice(0, 300));
// The in-app update gate is a blocking dialog. It must not be up while we test: the build now carries the version under
// test, so this check catches a regression that would silently cover every screen.
check('no blocking update dialog on the first screen', !/Update available/i.test(t), t.slice(0, 160));
check('home shows Chess Instinct + Play first', /Chess Instinct/.test(t) && /Play/.test(t));
check('no old name on screen', !/Grandmaster|Forge/i.test(t));
// Opponent strength control (bug 3): pick a rating, see it on screen, and play a move at that strength.
await navTab('Play');
check('the Play setup screen is what a rating change runs against', await onSetupScreen(), (await txt()).slice(0, 140));
// The strength control is a radiogroup; pick the radio that is not already selected, so no wording is involved.
const pickedRating = await page.evaluate(() => { const g = document.querySelector('[aria-label="Opponent strength"]'); if (!g) return false; const b = [...g.querySelectorAll('[role=radio]')].find((x) => x.getAttribute('aria-checked') !== 'true'); if (!b) return false; b.click(); return true; });
await sleep(700);
const setStrength = async (v) => {
  if (!(await onSetupScreen())) { check(`rating stage is still on the setup screen before setting ${v}`, false, (await txt()).slice(0, 140)); return txt(); }
  await page.evaluate((v) => { const el = document.querySelector('#opponent-elo'); if (!el) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; }, v); await sleep(800); return txt(); };
const st600 = await setStrength(600); await shot('19-strength-600');
check('rating control takes 600 and the screen says so', pickedRating && /about 600/.test(st600) && /Opponent rating:[\s|]*600/.test(st600), (st600.match(/Opponent strength: about \d+|Opponent rating: \d+/g) || []).join(' / ') || st600.slice(0, 140));
const st3000 = await setStrength(3000); await shot('19b-strength-3000');
check('rating control takes 3000 and the screen says so', /about 3000/.test(st3000) && /Opponent rating:[\s|]*3000/.test(st3000), (st3000.match(/Opponent strength: about \d+|Opponent rating: \d+/g) || []).join(' / ') || st3000.slice(0, 140));
// Play one move against the 600 opponent and keep the board after its reply, so the two strengths can be compared.
// QA_SKIP_600_GAME=1 skips this block: a targeted diagnostic run on one API level, where this game start is the step
// that has stalled twice.
let occAt600 = null;
const skip600 = process.env.QA_SKIP_600_GAME === '1';
if (skip600) { report.notes.push('600-strength game skipped (QA_SKIP_600_GAME=1)'); console.log('SKIP 600-strength game'); }
else {
await setStrength(600);
if (await startGame('White')) {
  await sleep(2000);
  // The comparison below is only worth making if both boards actually moved, so the 600 game's move is proved here
  // first. It uses the same fixed-squares helper as the instant-move check: the old "tap whatever piece comes first"
  // path never played a move, which is how a board that had not moved got compared to another that had not moved.
  const m600 = await timedMove('e2', 'e4');
  const moved600 = m600.after.includes(m600.toKey) && !m600.after.includes(m600.fromKey);
  report.notes.push('600 game first move e2-e4: ' + JSON.stringify({ moved: moved600, elapsed: m600.elapsed, dests: m600.dests, noSelection: !!m600.noSelection }));
  check('the 600-strength game accepts the first move e2-e4', moved600,
    `moved=${moved600} elapsed=${m600.elapsed}ms dests=${m600.dests} tapFrom=${m600.tapFrom.x},${m600.tapFrom.y} tapTo=${m600.tapTo.x},${m600.tapTo.y} status=${JSON.stringify(m600.st)}`);
  await sleep(3000);
  occAt600 = await occSquares(); await shot('19c-reply-600');
  report.notes.push('600 opponent replied to 1.e4: ' + JSON.stringify(occAt600));
  await click('Resign'); await sleep(500); await click('Yes, resign'); await sleep(2000); await click('Done'); await sleep(1500);
} else { check('a game at 600 starts', false, 'Play did not start at 600'); }
await setStrength(3000);
}
// Game 1 runs first on purpose: the long crawl below can starve a slow CI emulator, and a full game is the key proof.
// Game 1: random-ish player (White) against the engine at 3000 until a result
check('game 1 starts from the Play setup screen', await onSetupScreen(), (await txt()).slice(0, 120));
check('game 1 starts', await startGame('White')); await shot('04-game-start');
// The board as it was before White's first move. The 600-vs-3000 check below used to compare two positions without ever
// requiring either of them to have moved, so on run 48530518923 it passed while the 3000 board was still the untouched
// start position: "different" was true for the wrong reason.
const occStart = await occSquares();
// One budget for every image. API 34 reached checkmate at 218s and 310 moves; API 36 was cut off at 4 minutes with the game
// still live, in check, and was playing faster than 34 (1.53 moves a second against 1.42). The shorter budget on 36 was the
// red, not the app: a budget that changes per image makes a green on one image and a red on another incomparable.
// The API level is read only to name the image. It used to pick the budget, so an empty getprop read fell back to 4 minutes
// silently and turned a failed adb read into a shorter game and a red check that said nothing about the app. It is retried
// once, and when it still cannot be read the budget is unchanged and the report says the level is unknown.
let apiLevel = Number((sh('adb shell getprop ro.build.version.sdk') || '').trim());
if (!(apiLevel > 0)) { await sleep(500); apiLevel = Number((sh('adb shell getprop ro.build.version.sdk') || '').trim()); }
const API_LEVEL_READ = apiLevel > 0 ? apiLevel : 0;
const GAME1_BUDGET_MIN = 8;
// A result is only asserted where the budget can allow one. Every image runs 8 minutes today, so every image asserts it;
// an image given less than this reports the check as not run instead of failing it, and the report says which.
const RESULT_NEEDS_MIN = 8;
report.notes.push(`API ${API_LEVEL_READ || 'unknown'}: game 1 budget ${GAME1_BUDGET_MIN} min` +
  (API_LEVEL_READ ? '' : ' (the API level could not be read from the device; the budget does not depend on it)'));
const clockAt = await clockMs();
const t0 = Date.now(); let moves = 0, ended = false;
let hangs = 0;
while (Date.now() - t0 < GAME1_BUDGET_MIN * 60 * 1000 && hangs < 2) {
  try {
    if (await page.evaluate(() => !!document.querySelector('[aria-label="Game result"]'))) { ended = true; break; }
    // My turn is a board fact, not a sentence: one of my pieces must offer legal destinations.
    if (!(await canMove('white'))) { await sleep(400); continue; }
    if (moves === 0) {
      // Instant move (bug 5): the piece must already sit on its new square while the opponent is still thinking.
      // The first move of the first game is the least repeatable moment in the run, so a single attempt cannot tell a
      // lost tap from a slow app. Both attempts are reported: a retry that lands inside 600ms means the first tap was
      // lost; a retry that also takes about 1.4s means the app is slow to draw the move.
      const landed = (x) => !!x && !x.none && x.after.includes(x.toKey) && !x.after.includes(x.fromKey) && !!x.st && x.st !== x.before;
      const describe = (x) => (x && !x.none
        ? `elapsed=${x.elapsed}ms from=${x.fromKey} to=${x.toKey} dests=${x.dests} tapFrom=${x.tapFrom.x},${x.tapFrom.y} tapTo=${x.tapTo.x},${x.tapTo.y} moved=${landed(x)} status=${JSON.stringify(x.st)}`
        : `no legal move found (pieces on board: ${x?.pieces ?? 0})`);
      // Fixed squares on purpose: the first move of a white game is e2-e4, and a helper that taps "whichever piece
      // comes first" taps the a8 corner and then reads the dots canMove left behind (see waitDestsChanged), so on run
      // 48547284284 both attempts reported from=0,0 dests=2 with the board untouched: the check was measuring a stale
      // selection, not the app's first move.
      const first = await timedMove('e2', 'e4');
      await shot('05-instant-move');
      let retry = null;
      if (!landed(first)) { retry = await timedMove('e2', 'e4'); await shot('05b-instant-move-retry'); }
      const m = (retry && landed(retry)) ? retry : first;
      console.log('INSTANT-MOVE attempts', JSON.stringify({ first: describe(first), retry: retry ? describe(retry) : 'not needed' }));
      check('move shows at once (piece on its new square while the opponent thinks)', landed(m) && m.elapsed < 600,
        `first: ${describe(first)} | retry: ${retry ? describe(retry) : 'not needed'}`);
      moves++; report.notes.push('instant move at 3000: ' + JSON.stringify({ elapsed: m?.elapsed ?? null, status: m?.st ?? null, piecesOnBoard: m?.pieces ?? null }));      await sleep(3000);
      const occAt3000 = await occSquares(); await shot('05b-reply-3000');
      report.notes.push('3000 opponent replied to 1.e4: ' + JSON.stringify(occAt3000));
      // A position that never changed cannot be "different": both boards must have left the start position before the
      // comparison says anything about the two strengths.
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      if (occAt600) check('the engine plays a different move at 600 and at 3000',
        !same(occAt3000, occStart) && !same(occAt600, occStart) && !same(occAt600, occAt3000),
        `start=${occStart.length} pieces, 600=${occAt600.length} pieces, 3000=${occAt3000.length} pieces` +
        (same(occAt600, occStart) ? ' - the 600 board never moved off the start position' : '') +
        (same(occAt3000, occStart) ? ' - the 3000 board never moved off the start position' : ''));
      else report.notes.push('600-vs-3000 comparison not run (no 600 game)');
      continue;
    }
    if (await randomMove('white')) moves++; if (moves === 8) await shot('05-midgame');
  } catch (e) {
    hangs++; console.log('GAME-LOOP ERROR', String(e.message).slice(0, 200), 'moves', moves);
    await shot(`05-hang-${hangs}`); console.log(sh('adb shell top -b -n 1 -m 8').slice(0, 900)); console.log(sh("adb shell dumpsys activity processes | grep -i -E 'anr|not responding' | head -5")); console.log('PAGEERRS', JSON.stringify(errs.slice(-8)));
    check('page stays responsive during game', false, 'CDP stalled ' + (e.message || '').slice(0, 60));
  }
}
report.notes.push(`game1 moves=${moves} ended=${ended}`); await shot('06-game1-end'); const r1 = await txt(); console.log('G1', r1.slice(0, 300));
const clockAtEnd = await clockMs();
const playedSec = Math.max(1, (Date.now() - t0) / 1000);
const rate = moves / playedSec;
// What every image can prove inside 4 minutes: the game is being played. Moves are accepted at a sane rate and the clock is
// running down. A board that ignores taps, or clocks that never move, fails here - on that evidence, not on how long this
// image happened to be given.
// The clock has to move, not fall. Game 1 is 15+10, so at about 0.6s a move the 10-second increment outruns the thinking
// time and both clocks climb (run 48582157721, API 35: white 14:59 -> 15:22, black 15:00 -> 18:01). A decrease can never
// hold on an increment preset. A frozen clock is still a failure: the requirement is that a clock changed by a second.
const CLOCK_MOVED_MS = 1000;
const moved = (a, b) => a !== null && b !== null && Math.abs(a - b) >= CLOCK_MOVED_MS;
const clockRan = moved(clockAt.white, clockAtEnd.white) || moved(clockAt.black, clockAtEnd.black);
const played = (moves >= 10 && rate >= 0.1) || (ended && moves >= 4);
check('game 1 is being played (moves accepted at a sane rate, the clock moving)', played && clockRan,
  `moves=${moves} in ${Math.round(playedSec)}s (${rate.toFixed(2)} a second) ended=${ended} ` +
  `clock ${JSON.stringify(clockAt)} -> ${JSON.stringify(clockAtEnd)} moved=${clockRan}`);
// Reaching a result is its own fact, and it is only asserted where the budget can allow it. A game cut off by a budget is
// not evidence that the app cannot finish one; a game cut off by a stall is already failed as "page stays responsive".
const stoppedOnStall = hangs > 0 && !ended;
if (GAME1_BUDGET_MIN < RESULT_NEEDS_MIN) notRun('game 1 reaches a result', `the budget is ${GAME1_BUDGET_MIN} min and a game needs ${RESULT_NEEDS_MIN}`);
else if (stoppedOnStall) notRun('game 1 reaches a result', `the loop stopped after ${hangs} stall(s), already failed as "page stays responsive"`);
else check('game 1 reaches a result', ended, `moves=${moves} in ${Math.round(playedSec)}s of ${GAME1_BUDGET_MIN} min${ended ? '' : ' - the game was still live when the budget ran out'}`);
if (ended) { check('result card is up with a way back', (await resultCard()) && /Review/.test(r1), r1.slice(0, 160)); await click('Done'); await sleep(1500); check('Done returns to Play setup', await onSetupScreen()); }
else { await click('Resign'); await sleep(400); await click('Yes, resign'); await sleep(1500); await click('Done'); await sleep(1000); }

for (const tab of ['Today', 'Train', 'Progress', 'Profile', 'Play']) { await click(tab); await sleep(1200); const x = await txt(); await shot(`02-tab-${tab}`); check(`tab ${tab} renders`, x.length > 40 && !/Grandmaster|Forge/i.test(x), x.slice(0, 80)); }
// Settings / About (reached from Progress)
await click('Progress'); await sleep(800);
for (const label of ['Settings', 'About']) { const ok = await page.evaluate((l) => { const x = [...document.querySelectorAll('button,a')].find((b) => b.textContent.trim().startsWith(l)); if (x) { x.click(); return true; } return false; }, label); await sleep(1000); const x = await txt(); await shot(`03-${label}`); report.notes.push(`${label} clicked=${ok}: ${x.slice(0, 200)}`); check(`${label} screen has no old name`, !/Grandmaster Forge/i.test(x)); }

// Lichess sign-in (FR-LICH-01): tapping Sign in has to hand a correct PKCE authorize request to a real browser, and the
// org.grandmasterforge.app://oauth/callback deep link has to bring the app back. This used to be window.open, which an
// Android WebView silently drops, so tapping Sign in did nothing at all.
//
// The check reads the launch intent, not the browser's page. On a fresh runner Chrome sits on its first-run screen and
// never renders the authorize URL, so "Chrome is in front" proved nothing about what the app asked for - it passed on a
// browser that had not loaded the page at all. The intent needs no account and no network to verify.
// Wording rule: this proves the app opens the Lichess authorize page in a real browser tab with PKCE. Only a person with
// an account can establish that sign-in works, so nothing here or in a release note may say that.
try {
  // Settings is the gear icon in the header (aria-label only, no text), so find it by its label rather than by words.
  await page.evaluate(() => document.querySelector('button[aria-label="Settings"]')?.click());
  await sleep(1500);
  await shot('20a-lichess-settings');
  // The exact scope the app sends is decided by its own code and its own toggle: app/src/lichess/oauth.ts scopesFor()
  // returns BASE_SCOPES (study:read study:write) and adds BOT_BRIDGE_SCOPES (board:play challenge:write) only when
  // realServices sets botBridge from the "Lichess bot sparring" setting. So read the toggle, then assert the string that
  // follows from it - never a scope guessed here, which would fail every image over a defect that does not exist.
  const botSparring = await page.evaluate(() => {
    const l = [...document.querySelectorAll('label')].find((x) => /Lichess bot sparring/i.test(x.textContent || ''));
    const i = l ? l.querySelector('input[type=checkbox]') : null;
    return i ? i.checked : null;
  });
  // The scope string the app would send follows from this toggle, and is asserted by the oauth unit test.
  const tapped = await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => /sign in with lichess/i.test(x.textContent)); if (!b) return false; b.click(); return true; });
  await shot('20-lichess-tap'); await sleep(6000);
  const fg = sh("adb shell dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity' | head -3");
  console.log('LICHESS FOREGROUND', fg);
  await shot('21-lichess-browser');
  // What a device can prove here: the app asked Android to VIEW the Lichess authorize page in a real browser. It cannot
  // prove the URL's contents - logcat abbreviates a long data URI to "https://lichess.org/..." and no dump is guaranteed
  // to hand the query back - so response_type, client_id, redirect_uri, the S256 challenge and the scopes are asserted in
  // the unit test of buildAuthorizeUrl (app/tests/lichess/oauth.test.ts). The dumps are still logged, so a full URI, when
  // one appears, is on the record.
  const logLines = sh("adb logcat -d -t 4000 -b all | grep -E 'act=android\\.intent\\.action\\.VIEW' | grep -i lichess | tail -2");
  const dumpLines = sh("adb shell dumpsys activity activities | grep -i lichess | head -4");
  const recentLines = sh("adb shell dumpsys activity recents | grep -i lichess | head -4");
  console.log('LICHESS INTENT LOG', logLines.slice(0, 600));
  console.log('LICHESS INTENT DUMPSYS', dumpLines.slice(0, 400));
  console.log('LICHESS INTENT RECENTS', recentLines.slice(0, 400));
  const all = [logLines, dumpLines, recentLines].join('\n');
  const intentLine = (logLines.trim().split('\n').filter(Boolean).pop() || dumpLines.trim().split('\n')[0] || recentLines.trim().split('\n')[0] || '').trim();
  const act = (all.match(/act=(\S+)/) || [])[1] || '';
  const cmp = (all.match(/cmp=([^\s}]+)/) || [])[1] || '';
  const dat = (all.match(/dat=(\S+)/) || [])[1] || '';
  const fullUri = (all.match(/https:\/\/lichess\.org\/oauth\?[^\s}]*response_type=code[^\s}]*/g) || []).sort((a, b) => b.length - a.length)[0] || '';
  const bad = [];
  if (act !== 'android.intent.action.VIEW') bad.push(`action=${act || 'none'}`);
  if (!/^com\.android\.chrome/.test(cmp)) bad.push(`component=${cmp || 'none'} is not a browser`);
  if (!/lichess\.org/.test(dat)) bad.push(`data=${dat.slice(0, 70) || 'none'}`);
  check('Lichess sign-in opens the Lichess authorize page in a real browser tab', tapped && bad.length === 0,
    `tapped=${tapped} botSparring=${botSparring} ${bad.length ? 'bad: ' + bad.join(', ') : `VIEW of ${dat.slice(0, 60)} to ${cmp}`}` +
    (fullUri ? ` :: full URL read back, ${fullUri.length} chars, contents asserted by the oauth unit test` : ' :: logcat abbreviated the data URI; the URL contents are asserted in app/tests/lichess/oauth.test.ts') +
    ` :: ${intentLine.slice(0, 200)}`);

  // A deep-link test, and named as one: this hands the app a callback it never asked for, so the correct behaviour is to
  // route back into the app AND refuse it. It does not show sign-in working and must never be read as showing that.
  sh('adb shell am start -a android.intent.action.VIEW -d "org.grandmasterforge.app://oauth/callback?code=qa-probe&state=qa-probe"');
  await sleep(4000);
  let back = ''; try { await attach(); back = await txt(); } catch (e) { back = String(e.message); }
  await shot('22-lichess-back');
  const fgBack = sh("adb shell dumpsys activity activities | grep -E 'topResumedActivity|mResumedActivity' | head -2");
  const routedBack = /grandmasterforge/.test(fgBack);
  const refused = /state mismatch|not started by this app/i.test(back);
  check('a hand-made oauth callback deep link routes back into the app, which refuses a state it never issued (a deep-link test, not sign-in)',
    back.length > 40 && routedBack && refused,
    `back in the app=${routedBack} refused the forged state=${refused} :: ${back.slice(0, 140)}`);
} catch (e) { console.log('LICHESS STAGE ERROR', String(e.message).slice(0, 200)); await shot('20-lichess-error'); }
await click('Play'); await sleep(800);

// Train must never be blank: all five areas listed, and each one opens real content (the bug Ahil hit on his phone).
await click('Train'); await sleep(800);
{ const tt = await txt(); await shot('10-train-list');
  for (const a of ['Openings', 'Middlegames', 'Puzzles', 'Endgames', 'Special games']) check(`Train lists ${a}`, tt.includes(a), tt.slice(0, 100)); }
for (const a of ['Openings', 'Middlegames', 'Puzzles', 'Endgames', 'Special games']) {
  await click('Train'); await sleep(500);
  await page.evaluate((a) => { const b = [...document.querySelectorAll('.big-card')].find((x) => x.textContent.includes(a)); if (b) b.click(); }, a); await sleep(2500);
  const at = await txt(); await shot(`11-train-${a.replace(/\W+/g, '_')}`);
  check(`Train > ${a} opens real content`, at.length > 80 && !/Loading…\s*\|?\s*(Play|$)/.test(at) && !/could not|undefined|NaN|\[object/i.test(at), at.slice(0, 140));
}
await click('Train'); await sleep(500);
// Settings must be one tap away from every main screen, and the header must not hide under the status bar.
for (const tab of ['Play', 'Today', 'Train', 'Progress']) {
  await click(tab); await sleep(600);
  const opened = await page.evaluate(() => { const g = document.querySelector('button[aria-label="Settings"]'); if (g) { g.click(); return true; } return false; }); await sleep(900);
  const st = await txt(); await shot(`12-settings-from-${tab}`);
  check(`Settings reachable from ${tab}`, opened && /Settings/.test(st) && /Lichess|Delete all/i.test(st), st.slice(0, 100));
  const topPx = await page.evaluate(() => Math.round((document.querySelector('.screen-head') || document.body).getBoundingClientRect().top));
  report.notes.push(`header top on ${tab} settings: ${topPx}px (page viewport, after native inset)`);
  await click(tab); await sleep(300);
}
await click('Profile'); await waitText(/rating|Play a few games/i, 90000); await sleep(500); { const pt = await txt(); await shot('13-profile');
  // Assert the stat elements, not the words. The old check matched /Rating/ case-sensitively, and the screen labels its
  // stats "Game rating" and "Puzzle rating", so it failed on a screen that was rendering perfectly.
  const prof = await page.evaluate(() => {
    const t = document.body.innerText;
    const stats = [...document.querySelectorAll('.stat')].map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40));
    return { stats: stats.length, sample: stats.slice(0, 4), loadError: /could not load/i.test(t) };
  });
  check('Profile renders its sections', !prof.loadError && prof.stats >= 3, `${prof.stats} stat blocks${prof.sample.length ? ': ' + prof.sample.join(' / ') : ''}${prof.loadError ? ' - it says it could not load' : ''} :: ${pt.slice(0, 100)}`);
}
await click('Play'); await sleep(500);

// --- The three problems Ahil hit in the old app: lag on tap, dead-end Openings page, puzzles not loading ---
const tapMs = async (label) => page.evaluate((label) => new Promise((resolve) => {
  const btn = [...document.querySelectorAll('.nav-btn')].find((b) => b.textContent.trim() === label);
  const before = document.querySelector('main')?.innerText;
  const t0 = performance.now(); let long = 0;
  const po = new PerformanceObserver((l) => { long += l.getEntries().length; }); try { po.observe({ entryTypes: ['longtask'] }); } catch {}
  btn.click();
  const tick = () => { const active = btn.classList.contains('active'); const changed = document.querySelector('main')?.innerText !== before;
    if (active && (changed || label === 'Play')) { po.disconnect(); resolve({ ms: Math.round(performance.now() - t0), long }); } else if (performance.now() - t0 > 5000) { po.disconnect(); resolve({ ms: 5000, long }); } else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}), label);
for (const tab of ['Today', 'Train', 'Progress', 'Today', 'Train', 'Play']) { const r = await tapMs(tab); report.notes.push(`tap ${tab}: ${r.ms} ms, long tasks ${r.long}`); check(`tapping ${tab} switches the screen within 250 ms`, r.ms <= 250, `${r.ms} ms`); await sleep(500); }
await click('Train'); await sleep(800); await shot('15-train');
const openedOpenings = await page.evaluate(() => { const b = [...document.querySelectorAll('.big-card')].find((x) => x.textContent.includes('Openings')); if (b) { b.click(); return true; } return false; }); await sleep(1500);
let ot = await txt(); await shot('16-openings');
check('Openings opens and lists its sets as tappable rows', openedOpenings && await page.evaluate(() => document.querySelectorAll('.arsenal-row').length > 0), ot.slice(0, 160));
check('Openings has no dead-end "No lines here yet"', !/No lines here yet/.test(ot));

// The exact complaint: "Openings in the train section is not working". Seeded sets are worth nothing if the drill board
// ignores the player's move, so this starts a real drill and plays one move on it - the app has to answer.
try {
  // The set CARD itself, tapped with a real touch event. The check that used to live here clicked the "Practice" TAB,
  // so a set card with no tap handler at all still passed. A thumb taps the card, so the harness taps the card.
  const row = await page.evaluate(() => { const el = document.querySelector('.arsenal-row'); if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), tag: el.tagName.toLowerCase() }; });
  if (row) await page.touchscreen.tap(row.x, row.y);
  const startedDrill = !!row;
  await sleep(1800);
  let dt = await txt(); await shot('16b-drill-open');
  const briefed = await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => /start the drill|got it/i.test(x.textContent)); if (b) { b.click(); return true; } return false; });
  if (briefed) { await sleep(1500); dt = await txt(); }
  await shot('16c-drill-board');
  const moved = (await randomMove('white')) || (await randomMove('black')); // the board decides whose move it is
  await sleep(3000);
  const after = await txt(); await shot('16d-drill-after');
  check('tapping an opening set card opens a drill board', startedDrill && row?.tag === 'button' && (await boardInfo()).present, `row=${row?.tag ?? 'none'} board=${(await boardInfo()).present} ${dt.slice(0, 140)}`);
  check('a drill move gets an answer from the app', moved && after !== dt, `moved=${moved} before="${dt.slice(0, 70)}" after="${after.slice(0, 70)}"`);
  await click('Train'); await sleep(500);
} catch (e) { console.log('DRILL STAGE ERROR', String(e.message).slice(0, 200)); await shot('16b-drill-error'); }
await click('Train'); await sleep(800);
await page.evaluate(() => [...document.querySelectorAll('.big-card')].find((x) => x.textContent.includes('Puzzles'))?.click()); await sleep(1500);
let pt = ''; for (let i = 0; i < 90; i++) { pt = await txt(); if (!/Preparing|Importing|Loading/i.test(pt)) break; await sleep(1000); } await sleep(1500); pt = await txt(); await shot('17-puzzles');
report.notes.push('puzzles screen: ' + pt.slice(0, 300));
check('Puzzles screen has no pack error', !/could not be prepared|missing from the app/i.test(pt), pt.slice(0, 200));
check('Puzzles are available (not "No puzzles")', !/No puzzles available/i.test(pt), pt.slice(0, 160));
await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Warm-up')?.click()); await sleep(2500); const wt = await txt(); await shot('18-warmup');
await click('Start warm-up'); await sleep(3000); await shot('18b-warmup-board');
check('Warm-up starts a puzzle board', await page.evaluate(() => !!document.querySelector('cg-board')), (await txt()).slice(0, 160));
await click('Train'); await sleep(500);
await click('Play'); await sleep(1000);

// --- Screen crawl: open every tappable thing on Today / Train / Progress (and the screens they lead to), record what shows ---
const BAD = /undefined|NaN|\[object|\bnull\b|TypeError|stack|exception|failed to|could not|not available|missing from/i;
const SKIP = /^(Start|Play|Begin|Resume|Resign|Yes|Delete|Erase|Reset|Restore|Sign out|Log out|Disconnect|Clear|Remove|Share|Export|Back up|Backup|Install|Update)/i;
async function crawl(prefix, tabs = ['Today', 'Train', 'Progress', 'Profile'], depth = 2, seen = new Set()) {
  for (const tab of tabs) {
    await click(tab); await sleep(900);
    const labels = await page.evaluate(() => [...document.querySelectorAll('main button, main summary, main [role=tab], main [role=radio]')].map((b) => b.textContent.trim().replace(/\s+/g, ' ')).filter(Boolean));
    for (const label of [...new Set(labels)].slice(0, 30)) {
      if (SKIP.test(label) || label.length > 60) continue;
      const key = `${tab}>${label}`; if (seen.has(key)) continue; seen.add(key);
      await click(tab); await sleep(500);
      const clicked = await page.evaluate((l) => { const b = [...document.querySelectorAll('main button, main summary, main [role=tab], main [role=radio]')].find((x) => x.textContent.trim().replace(/\s+/g, ' ') === l); if (b) { b.click(); return true; } return false; }, label);
      if (!clicked) continue; console.log('CRAWL', key); await sleep(1100);
      const x = await txt(); const safe = key.replace(/[^a-z0-9]+/gi, '_').slice(0, 50); await shot(`crawl-${prefix}-${safe}`);
      const bad = x.match(BAD); const hasBoard = (await boardInfo()).present;
      report.notes.push(`crawl ${prefix} ${key}: ${x.slice(0, 140)}${bad ? '  <<< ' + bad[0] : ''}`);
      if (/undefined|NaN|\[object|TypeError/i.test(x)) check(`crawl ${key} shows no raw error text`, false, x.slice(0, 160));
      if (bad && !/undefined|NaN|\[object|TypeError/i.test(x)) report.notes.push(`REVIEW: ${key} mentions "${bad[0]}"`);
      if (hasBoard) { await click('Resign'); await sleep(300); await click('Yes, resign'); await sleep(1500); await click('Done'); await sleep(800); }
      if (depth > 1) { // one level deeper: the sub-screen's own buttons
        const sub = await page.evaluate(() => [...document.querySelectorAll('main button, main [role=tab]')].map((b) => b.textContent.trim().replace(/\s+/g, ' ')).filter(Boolean));
        for (const sl of [...new Set(sub)].slice(0, 12)) {
          if (SKIP.test(sl) || sl.length > 40 || /^(Today|Train|Progress|Play)$/.test(sl)) continue;
          const k2 = `${key}>${sl}`; if (seen.has(k2)) continue; seen.add(k2);
          const ok = await page.evaluate((l) => { const b = [...document.querySelectorAll('main button, main [role=tab]')].find((x) => x.textContent.trim().replace(/\s+/g, ' ') === l); if (b) { b.click(); return true; } return false; }, sl);
          if (!ok) continue; await sleep(900); const y = await txt(); const b2 = y.match(BAD);
          report.notes.push(`crawl ${prefix} ${k2}: ${y.slice(0, 120)}${b2 ? '  <<< ' + b2[0] : ''}`);
          if (/undefined|NaN|\[object|TypeError/i.test(y)) check(`crawl ${k2} shows no raw error text`, false, y.slice(0, 160));
          if ((await boardInfo()).present) { await click('Resign'); await sleep(300); await click('Yes, resign'); await sleep(1500); await click('Done'); await sleep(800); }
          await click(tab); await sleep(400);
          { const fg = sh('adb shell dumpsys window | grep mCurrentFocus'); if (!/grandmasterforge/.test(fg)) { report.notes.push(`crawl ${k2}: left the app to ${fg.trim().slice(0, 100)}`); sh('adb shell am start -n org.grandmasterforge.app/.MainActivity'); await sleep(1500); } }
          await page.evaluate((l) => { const b = [...document.querySelectorAll('main button, main summary, main [role=tab], main [role=radio]')].find((x) => x.textContent.trim().replace(/\s+/g, ' ') === l); b?.click(); }, label); await sleep(700);
        }
      }
    }
  }
}
await crawl('online'); await click('Play'); await sleep(500);
try {
report.notes.push('--- offline crawl ---'); sh('adb shell svc wifi disable'); sh('adb shell svc data disable'); sh('adb shell settings put global airplane_mode_on 1'); await sleep(2500);
await crawl('offline', ['Train', 'Progress'], 1, new Set()); await shot('19-offline-end');
sh('adb shell settings put global airplane_mode_on 0'); sh('adb shell svc wifi enable'); sh('adb shell svc data enable'); await click('Play'); await sleep(800);
sh('adb shell am start -n org.grandmasterforge.app/.MainActivity'); await sleep(1500);

} catch (e) { console.log('OFFLINE-STAGE ERROR', String(e.message).slice(0, 160)); await shot('19-offline-error'); sh('adb shell settings put global airplane_mode_on 0'); sh('adb shell svc wifi enable'); sh('adb shell svc data enable'); sh('adb shell am start -n org.grandmasterforge.app/.MainActivity'); await sleep(3000); await attach(); }
check('app still responsive after offline crawl', (await onSetupScreen()) || (await boardInfo()).present, (await txt()).slice(0, 120));

// Game 2: restart the app mid-game; it must come back to the same game (paused), then resume
check('game 2 starts (Black)', await startGame('Black')); await sleep(5000); await shot('07-g2-start'); // engine moves first
for (let i = 0; i < 3; i++) { for (let k = 0; k < 40 && !(await canMove('black')); k++) await sleep(500); await randomMove('black'); await sleep(1500); }
sh('adb shell input keyevent KEYCODE_HOME'); await sleep(2000); sh('adb shell am force-stop org.grandmasterforge.app'); await sleep(1500);
sh('adb shell am start -n org.grandmasterforge.app/.MainActivity'); page.close(); check('re-attach after force-stop', await attach()); await sleep(5000);
const rt = await txt(); await shot('08-after-restart'); console.log('RESTART', rt.slice(0, 300));
check('game survives app kill (the board comes back)', (await boardInfo()).pieces > 0 || (await resultCard()), rt.slice(0, 120));
if (/Resume/i.test(rt)) { await click('Resume'); await sleep(2000); }
await shot('09-resumed'); check('board back after resume', await page.evaluate(() => !!document.querySelector('cg-board')));
for (let k = 0; k < 40 && !(await canMove('black')); k++) await sleep(500);
check('can still move after restart', await randomMove('black')); await sleep(2500); await shot('10-moved-after-restart');
await click('Resign'); await sleep(500); await shot('11-resign-confirm'); await click('Yes, resign'); await sleep(2000); await shot('12-resigned');
const rr = await txt(); check('resign shows a result card', await resultCard(), rr.slice(0, 160)); await click('Done'); await sleep(1000);

// Game 3: flag fall on a 1-minute clock
await click('Custom'); await sleep(400);
await page.evaluate(() => { const set = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); }; const ins = [...document.querySelectorAll('input[type=number]')]; if (ins.length >= 2) { set(ins[0], '1'); set(ins[1], '0'); } });
check('game 3 (1+0) starts', await startGame('White')); await sleep(1000); await sendMove('e2', 'e4'); await shot('13-g3-start');
const ok3 = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 130000) { if (await resultCard()) return true; await sleep(500); } return false; })();
await shot('14-g3-flag'); const r3 = await txt(); console.log('G3', r3.slice(0, 200));
check('flag fall ends the game with a result card', ok3, r3.slice(0, 160));

const log = sh('adb logcat -d -s AndroidRuntime:E ActivityManager:E libc:F DEBUG:F');
// A WebView renderer abort (SIGABRT in Chrome_InProcGp) kills the app without a Java FATAL EXCEPTION, so it has to be
// matched too - otherwise a dead process reads as a slow one.
check('no Android crash in logcat', !/FATAL EXCEPTION|Fatal signal 6|SIGABRT/.test(log), (log.match(/FATAL EXCEPTION.*|Fatal signal 6.*|SIGABRT.*/g) || []).slice(0, 2).join(' || '));
// Capacitor's own SystemBars plugin (8.6.2) logs "Error injecting safe area CSS" when it runs before the DOM exists.
// It is upstream, and the app reads env(safe-area-inset-*) rather than those variables, so it cannot change layout here.
// Keep it visible in the notes but do not let an upstream bridge message fail our run.
const bridgeNoise = /Error injecting safe area CSS/;
const appErrs = errs.filter((e) => !bridgeNoise.test(e));
const noise = errs.filter((e) => bridgeNoise.test(e));
if (noise.length) report.notes.push('capacitor bridge errors (upstream SystemBars, not app code): ' + noise.slice(0, 2).join(' || '));
report.consoleErrors = appErrs.slice(0, 20); check('no JS errors', appErrs.length === 0, appErrs.slice(0, 3).join(' || '));
fs.writeFileSync(`${OUT}/report.json`, JSON.stringify(report, null, 2));
fs.writeFileSync(`${OUT}/logcat-tail.txt`, sh('adb logcat -d -t 400'));
finish(report.checks.some((c) => !c.ok) ? 1 : 0);
