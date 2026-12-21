// On-device QA drives the opted-in Chess Boy debug APK through its WebView DevTools socket.
// Plays full games against the native engine, restarts the app mid-game, and records screenshots + a JSON report.
import { execSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
const OUT = process.env.QA_OUT || 'qa-out'; fs.mkdirSync(OUT, { recursive: true });
// A truncated run must never look green: the watchdog writes what it has, leaves a marker, and exits non-zero so run.sh
// fails the job. 15 minutes, because the budgets now have to add up to less than the step: boot 8 + script 15 + crawl 10.
setTimeout(() => { console.log(`WATCHDOG: stopping after ${Number(process.env.QA_WATCHDOG_MIN || 20)} min so the evidence is uploaded`); try { fs.writeFileSync(`${OUT}/report.json`, JSON.stringify(report, null, 2)); fs.writeFileSync(`${OUT}/watchdog.txt`, new Date().toISOString()); } catch {} process.exit(3); }, Number(process.env.QA_WATCHDOG_MIN || 20) * 60 * 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c) => { try { return execSync(c, { timeout: 40000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return String(e.stdout || '') + String(e.stderr || ''); } };
const report = { checks: [], notes: [] };
const T_START = Date.now();
// Every line carries the seconds since the script started, so two API levels can be compared on timing, not on impressions.
const check = (name, ok, detail = '') => { const t = Math.round((Date.now() - T_START) / 1000); report.checks.push({ name, ok: !!ok, detail, atSeconds: t }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${detail} (+${t}s)`); CURRENT = `check "${name}"`; assertDeviceAlive(name); };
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
  console.log(`\n${report.checks.length - failedNow.length}/${report.checks.length} checks passed`);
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
const openDetails = (label) => page.evaluate((label) => {
  const summary = [...document.querySelectorAll('main details > summary')].find((item) => item.textContent.trim() === label);
  if (!summary) return false;
  if (!summary.parentElement.open) summary.click();
  return summary.parentElement.open;
}, label);
const waitText = async (re, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (re.test(await txt())) return true; await sleep(500); } return false; };
const geom = () => page.$eval('cg-board', (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, s: r.width / 8, sc: r.width / e.offsetWidth }; });
async function sendMove(from, to, white = true) {
  const g = await geom(); const xy = (k) => { let f = 'abcdefgh'.indexOf(k[0]), r = +k[1] - 1; if (!white) { f = 7 - f; r = 7 - r; } return [g.x + f * g.s + g.s / 2, g.y + (7 - r) * g.s + g.s / 2]; };
  const [x, y] = xy(from);
  const key = [x - g.x - g.s / 2, y - g.y - g.s / 2].map(Math.round).join(',');
  if (await selectedKey() !== key) await page.touchscreen.tap(x, y);
  if (!(await waitDestsChanged([], key)).length) return false;
  Object.assign(g, await geom());
  const [tx, ty] = xy(to);
  const legal = await page.evaluate((x, y) => [...document.querySelectorAll('cg-board square.move-dest')].some(e => {
    const r = e.getBoundingClientRect();
    return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
  }), tx, ty);
  if (!legal) return false;
  await page.touchscreen.tap(tx, ty);
  return true;
}
import { chooseLegal } from './choose-legal.mjs';
function activePosition() {
  const sql = "SELECT current_fen,(SELECT count(*) FROM game_moves WHERE game_id=games.id) FROM games WHERE status='ACTIVE' ORDER BY rowid DESC LIMIT 1";
  return execFileSync('adb', ['shell', 'run-as org.grandmasterforge.app sqlite3 -readonly databases/grandmaster_forgeSQLite.db "' + sql + '"'], { encoding: 'utf8', timeout: 10000 }).trim().split('|');
}
async function playLegalMove() {
  const [fen, count] = activePosition();
  if (!fen.includes(' w ')) return false;
  const move = chooseLegal(fen);
  if (!move) return false;
  if (!await sendMove(move.from, move.to)) {
    console.log('Board tap rejected', count, move, await selectedKey(), await destKeys(), await geom());
    return false;
  }
  for (let i = 0; i < 12; i++) {
    await sleep(200);
    const promoted = await page.evaluate(() => {
      const queen = [...document.querySelectorAll('.promotion-choice button:not(:disabled)')]
        .find(button => button.textContent.trim() === 'Queen');
      queen?.click();
      return !!queen;
    });
    if (promoted) {
      for (let attempt = 0; attempt < 30; attempt++) {
        if (!await page.evaluate(() => !!document.querySelector('.promotion-choice'))) break;
        await sleep(100);
      }
      if (await page.evaluate(() => !!document.querySelector('.promotion-choice'))) throw Error('Promotion chooser stayed open');
    }
    if (await resultCard() || Number(activePosition()[1]) > Number(count)) return true;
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
  const own = await page.evaluate((c) => [...document.querySelectorAll(`cg-board piece.${c}`)].map((e) => { const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? [+m[1], +m[2]] : null; }).filter(Boolean), color);
  for (const [px, py] of own) {
    const x = g.x + px * g.sc + g.s / 2, y = g.y + py * g.sc + g.s / 2;
    await page.touchscreen.tap(x, y);
    let dests = 0;
    for (let i = 0; i < 4; i++) { dests = await page.evaluate(() => [...document.querySelectorAll('cg-board square.move-dest')].filter(el => el.getClientRects().length).length); if (dests) break; await sleep(100); }
    if (dests) { await page.touchscreen.tap(x, y); return true; } // tapping the same piece again clears the selection
  }
  return false;
};
const occSquares = () => page.evaluate(() => [...document.querySelectorAll('cg-board piece')].map((e) => { const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? `${Math.round(+m[1])},${Math.round(+m[2])}` : null; }).filter(Boolean));
const turnStatus = () => page.evaluate(() => document.querySelector('[data-testid=turn-status]')?.textContent || '');
const destKeys = () => page.evaluate(() => [...document.querySelectorAll('cg-board square.move-dest')].filter(el => el.getClientRects().length).map((e) => { const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? `${Math.round(+m[1])},${Math.round(+m[2])}` : null; }).filter(Boolean));
/** Wait for the destination dots to belong to the piece we just tapped. A leftover selection from an earlier check
 *  (chessground only clears a selection on a second tap of the same square when dragging is disabled) otherwise reads
 *  as "this piece has destinations" and the destination tap lands on a square with nothing selected. */
/** Clear a selection an earlier check left on the board. chessground only clears on a second tap of the same square when
 *  dragging is disabled, so tapping the same piece again does nothing; a tap on an empty square that is nobody's
 *  destination only clears. Without this, a board that is already showing the dots we are about to wait for reads as
 *  "no change" and the move helper reports noSelection. */
async function clearSelection() {
  const showing = await page.evaluate(() => !![...document.querySelectorAll('cg-board square.selected')].find(el => el.getClientRects().length) || !![...document.querySelectorAll('cg-board square.move-dest')].find(el => el.getClientRects().length));
  if (!showing) return;
  const g = await geom();
  // d5: no first move can reach it, so this tap can only clear and never play a move.
  await page.touchscreen.tap(g.x + 3 * g.s + g.s / 2, g.y + 3 * g.s + g.s / 2);
  for (let i = 0; i < 10; i++) {
    if (!(await page.evaluate(() => !![...document.querySelectorAll('cg-board square.selected')].find(el => el.getClientRects().length)))) return;
    await sleep(100);
  }
}
const selectedKey = () => page.evaluate(() => { const e = [...document.querySelectorAll('cg-board square.selected')].find(el => el.getClientRects().length); if (!e) return ''; const m = e.style.transform.match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/); return m ? `${Math.round(+m[1])},${Math.round(+m[2])}` : ''; });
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
  await clearSelection();
  let g = await geom();
  for (let n = 0; n < 10; n++) {
    await sleep(200);
    const next = await geom();
    if (next.x === g.x && next.y === g.y && next.s === g.s && n >= 2) break;
    g = next;
  }
  const pt = (k) => { let f = 'abcdefgh'.indexOf(k[0]), r = +k[1] - 1; if (!white) { f = 7 - f; r = 7 - r; } // key is the square's top-left offset, the same form occSquares reads off a piece's transform, so "did the piece
    // land on that square" is a string comparison of like with like; x/y are the tap point in the middle of the square.
    return { key: `${Math.round(f * g.s)},${Math.round((7 - r) * g.s)}`, x: g.x + f * g.s + g.s / 2, y: g.y + (7 - r) * g.s + g.s / 2 }; };
  let a = pt(from), b = pt(to);
  const before = await turnStatus();
  const stale = await destKeys();
  await page.touchscreen.tap(a.x, a.y);
  let dests = await waitDestsChanged(stale, a.key);
  if (!dests.length) {
    await clearSelection();
    g = await geom();
    a = pt(from);
    await page.touchscreen.tap(a.x, a.y);
    dests = await waitDestsChanged([], a.key);
  }
  g = await geom();
  b = pt(to);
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
async function openGameSettings() {
  await page.evaluate(() => {
    const details = document.querySelector('[aria-label="Colour"]')?.closest('details');
    if (details && !details.open) details.querySelector('summary')?.click();
  });
}
async function startGame(colorLabel = 'White') { step(`starting a game as ${colorLabel} from the Play setup screen`); await openGameSettings();
  // A prior run may have saved tournament touch-move. The random player probes multiple
  // pieces, so explicitly use standard controls here. The touch crawl exercises the toggle.
  await page.evaluate(() => {
    const touch = [...document.querySelectorAll('main label')].find(e=>e.textContent.trim()==='Touch-move')?.querySelector('input');
    if (touch?.checked) touch.click();
  });
  await click(colorLabel); await click('Play', 'hero'); return !!(await waitBoard(30000)); }

sh('adb logcat -c');
sh('adb shell am start -n org.grandmasterforge.app/.MainActivity');
check('app attaches over DevTools', await attach());
await sleep(4000);
try { const dg = await page.evaluate(async () => { const o = {}; for (const f of ['packs/puzzles.manifest.json', 'packs/puzzles.ndjson.bin']) { try { const r = await fetch('/' + f, { cache: 'no-store' }); const b = await r.arrayBuffer(); o[f] = r.status + ' ' + r.headers.get('content-type') + ' ' + b.byteLength + ' bytes'; } catch (e) { o[f] = 'ERR ' + e.message; } } o.ua = navigator.userAgent; return o; }); report.notes.push('pack fetch diag ' + JSON.stringify(dg)); console.log('DIAG', JSON.stringify(dg)); } catch (e) { console.log('DIAG failed', e.message); }
const qaAccountReady = await waitText(/QA player/i, 30000);
let t = await txt(); await shot('01-home'); console.log(t.slice(0, 300));
// The in-app update gate is a blocking dialog. It must not be up while we test: the build now carries the version under
// test, so this check catches a regression that would silently cover every screen.
check('debug account fixture opened the app', qaAccountReady, t.slice(0, 160));
check('no blocking update dialog on the first screen', await page.evaluate(() => !document.querySelector('[role="alertdialog"][aria-labelledby="update-title"]')), t.slice(0, 160));
check('Today and Play are reachable', /Today/.test(t) && /Play/.test(t));
check('no old name on screen', !/Grandmaster|Forge/i.test(t));
// Opponent strength control (bug 3): pick a rating, see it on screen, and play a move at that strength.
await navTab('Play');
// First render can still be loading the account and game settings on a cold emulator.
for (let i = 0; i < 100 && !await onSetupScreen(); i++) await sleep(150);
check('Play shows Chess Boy before setup', await onSetupScreen() && /Chess Boy/.test(await txt()), (await txt()).slice(0, 140));
// Beginners see a preset first. Reopen the rating controls after every completed game.
const pickManual = async () => {
  if (await click('Other computer settings')) await sleep(400);
  if (!await page.evaluate(() => !!document.querySelector('#opponent-elo'))) {
    if (!await click('Pick a rating')) return false;
    await sleep(400);
  }
  return page.evaluate(() => !!document.querySelector('#opponent-elo'));
};
const pickedRating = await pickManual();
const setStrength = async (v) => {
  if (!(await onSetupScreen())) { check(`rating stage is still on the setup screen before setting ${v}`, false, (await txt()).slice(0, 140)); return txt(); }
  if (!await pickManual()) { check('manual rating opens', false); return txt(); }
  await page.evaluate((v) => { const el = document.querySelector('#opponent-elo'); if (!el) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; }, v); await sleep(800); return txt(); };
await click('Back to practice bots');
await sleep(400);
await page.evaluate(() => [...document.querySelectorAll('button strong')].find(e => /Milo.*600/.test(e.textContent))?.closest('button')?.click());
await sleep(400);
check('Milo is selectable at 600', await page.evaluate(() => [...document.querySelectorAll('button[aria-checked=true] strong')].some(e => /Milo.*600/.test(e.textContent))));
const st1320 = await setStrength(1320); await shot('19-strength-1320');
check('rating control takes 1320 and the screen says so', pickedRating && /about 1320/.test(st1320) && /Opponent rating:[\s|]*1320/.test(st1320), (st1320.match(/Opponent strength: about \d+|Opponent rating: \d+/g) || []).join(' / ') || st1320.slice(0, 140));
const st3000 = await setStrength(3000); await shot('19b-strength-3000');
check('rating control takes 3000 and the screen says so', /about 3000/.test(st3000) && /Opponent rating:[\s|]*3000/.test(st3000), (st3000.match(/Opponent strength: about \d+|Opponent rating: \d+/g) || []).join(' / ') || st3000.slice(0, 140));
// Play one move against the 1320 opponent and keep the board after its reply, so the two strengths can be compared.
// QA_SKIP_600_GAME=1 skips this block: a targeted diagnostic run on one API level, where this game start is the step
// that has stalled twice.
// Identical legal opening replies are common even at very different strengths.
async function verifyReply(elo) {
  const until = Date.now() + 30000;
  const sql = 'SELECT engine_strength_cap, (SELECT count(*) FROM game_moves WHERE game_id=games.id) FROM games WHERE status=\'ACTIVE\' ORDER BY rowid DESC LIMIT 1';
  let game;
  do {
    await sleep(200);
    game = execFileSync('adb',['shell','run-as org.grandmasterforge.app sqlite3 -readonly databases/grandmaster_forgeSQLite.db "' + sql + '"'], {encoding:'utf8',timeout:10000}).trim();
  } while (Date.now() < until && (game !== elo + '|2' || !/Your turn/i.test(await turnStatus())));
  check('the ' + elo + ' game stored the requested cap and the engine replied', game === elo + '|2' && /Your turn/i.test(await turnStatus()), game);
}
let occAt1320 = null;
const skip1320 = process.env.QA_SKIP_600_GAME === '1';
if (skip1320) { report.notes.push('1320-strength game skipped (QA_SKIP_600_GAME=1)'); console.log('SKIP 1320-strength game'); }
else {
await setStrength(1320);
if (await startGame('White')) {
  await sleep(2000);
  // The comparison below is only worth making if both boards actually moved, so the 1320 game's move is proved here
  // first. It uses the same fixed-squares helper as the instant-move check: the old "tap whatever piece comes first"
  // path never played a move, which is how a board that had not moved got compared to another that had not moved.
  const m1320 = await timedMove('e2', 'e4');
  const moved1320 = m1320.after.includes(m1320.toKey) && !m1320.after.includes(m1320.fromKey);
  report.notes.push('1320 game first move e2-e4: ' + JSON.stringify({ moved: moved1320, elapsed: m1320.elapsed, dests: m1320.dests, noSelection: !!m1320.noSelection }));
  check('the 1320-strength game accepts the first move e2-e4', moved1320,
    `moved=${moved1320} elapsed=${m1320.elapsed}ms dests=${m1320.dests} tapFrom=${m1320.tapFrom.x},${m1320.tapFrom.y} tapTo=${m1320.tapTo.x},${m1320.tapTo.y} status=${JSON.stringify(m1320.st)}`);
  await verifyReply(1320);
  occAt1320 = await occSquares(); await shot('19c-reply-1320');
  report.notes.push('1320 opponent replied to 1.e4: ' + JSON.stringify(occAt1320));
  await click('Resign'); await sleep(500); await click('Yes, resign'); await sleep(2000); await click('Done'); await sleep(1500);
} else { check('a game at 1320 starts', false, 'Play did not start at 1320'); }
await setStrength(3000);
}
// Game 1 runs first on purpose: the long crawl below can starve a slow CI emulator, and a full game is the key proof.
// Game 1: play legal moves as White against the engine at 3000 until a result.
check('game 1 starts from the Play setup screen', await onSetupScreen(), (await txt()).slice(0, 120));
check('game 1 starts', await startGame('White')); await shot('04-game-start');
const clocksVisible = () => page.evaluate(() => {
  const clock = document.querySelector('.clocks')?.getBoundingClientRect();
  const main = document.querySelector('main')?.getBoundingClientRect();
  return !!(clock && main && clock.height > 0 && clock.top >= main.top - 1 && clock.bottom <= main.bottom + 1);
});
check('both clocks are visible after starting from setup', await clocksVisible());
// API 34 and 35 play a long game, not a slow one: run 48552142383 played 407 moves in 265s with the app responsive
// (0.65s a move) and simply ran out of a 4-minute loop. They get 8 minutes; API 36 finished the same check in 160 moves
// and 139s, so it keeps 4. If a game cannot finish in 8 minutes on 34 or 35, that is an app finding, not a budget one.
const apiLevel = Number(sh('adb shell getprop ro.build.version.sdk').trim()) || 0;
const GAME1_BUDGET_MIN = apiLevel === 34 || apiLevel === 35 ? 8 : 4;
report.notes.push(`API ${apiLevel}: game 1 budget ${GAME1_BUDGET_MIN} min`);
const t0 = Date.now(); let moves = 0, ended = false;
let hangs = 0;
while (Date.now() - t0 < GAME1_BUDGET_MIN * 60 * 1000 && hangs < 2) {
  try {
    if (await page.evaluate(() => !!document.querySelector('[aria-label="Game result"]'))) { ended = true; break; }
    // My turn is a board fact, not a sentence: one of my pieces must offer legal destinations.
    if (!/Your turn/i.test(await turnStatus())) { await sleep(400); continue; }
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
      if (!landed(m)) break;
      moves++; report.notes.push('instant move at 3000: ' + JSON.stringify({ elapsed: m?.elapsed ?? null, status: m?.st ?? null, piecesOnBoard: m?.pieces ?? null }));
      await verifyReply(3000);
      check('both clocks remain visible after the opening reply', await clocksVisible());
      const occAt3000 = await occSquares(); await shot('05b-reply-3000');
      report.notes.push('3000 opponent replied to 1.e4: ' + JSON.stringify(occAt3000));
      continue;
    }
    if (await playLegalMove()) {
      moves++;
      if (moves === 8) await shot('05-midgame');
      if (moves % 10 === 0) console.log('Confirmed player moves', moves);
    }
  } catch (e) {
    hangs++; console.log('GAME-LOOP ERROR', String(e.message).slice(0, 200), 'moves', moves);
    await shot(`05-hang-${hangs}`); console.log(sh('adb shell top -b -n 1 -m 8').slice(0, 900)); console.log(sh("adb shell dumpsys activity processes | grep -i -E 'anr|not responding' | head -5")); console.log('PAGEERRS', JSON.stringify(errs.slice(-8)));
    check('page stays responsive during game', false, 'CDP stalled ' + (e.message || '').slice(0, 60));
  }
}
report.notes.push(`game1 moves=${moves} ended=${ended}`); await shot('06-game1-end'); const r1 = await txt(); console.log('G1', r1.slice(0, 300));
check('game 1 reaches a result', ended, `moves=${moves}`);
if (ended) { check('result card is up with a way back', (await resultCard()) && /Review/.test(r1), r1.slice(0, 160)); await click('Done'); await sleep(1500); check('Done returns to Play setup', await onSetupScreen()); }
else { await click('Resign'); await sleep(400); await click('Yes, resign'); await sleep(1500); await click('Done'); await sleep(1000); }

for (const tab of ['Today', 'Train', 'Progress', 'Play']) { const opened = await navTab(tab); const x = await txt(); await shot(`02-tab-${tab}`); check(`tab ${tab} renders`, opened && x.length > 40 && !/Grandmaster|Forge/i.test(x), x.slice(0, 80)); }
// Settings / About (reached from Progress)
await navTab('Progress');
const settingsOpened = await page.evaluate(() => {
  const button = document.querySelector('button[aria-label="Settings"]');
  if (!button) return false;
  button.click();
  return true;
});
await sleep(1000); await shot('03-Settings');
check('Settings opens', settingsOpened && await page.evaluate(() => !!document.querySelector('section[aria-label="Settings"]')));
const aboutOpened = await click('About Chess Boy');
await sleep(1000); await shot('03-About');
check('About opens with the Chess Boy name', aboutOpened && await page.evaluate(() =>
  [...document.querySelectorAll('section[aria-label="About"] h2')].some((title) => title.textContent.trim() === 'Chess Boy')));

// Observe Android's VIEW handoff and a deliberately invalid callback. This is not an account login.
// Never write OAuth URLs, codes or challenge material to the QA report.
try {
  await navTab('Progress');
  const settings = await page.evaluate(() => {
    const gear = document.querySelector('button[aria-label="Settings"]');
    gear?.click();
    return !!gear;
  });
  const ready = settings && await waitText(/Sign in with Lichess/i);
  await shot('20a-lichess-settings');
  const tapped = ready && await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Sign in with Lichess');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  });
  await sleep(3000);
  const resumed = () => sh('adb shell dumpsys activity activities').split('\n').filter(l => /topResumedActivity|mResumedActivity/.test(l)).join(' ');
  const foreground = resumed();
  const logs = [sh('adb logcat -d -b all -s ActivityTaskManager:I'), sh('adb shell dumpsys activity activities'), sh('adb shell dumpsys activity recents')];
  const intent = logs.flatMap(t => t.split('\n')).find(l =>
    /act=android\.intent\.action\.VIEW/.test(l) && /dat=https:\/\/lichess\.org\//i.test(l) &&
    /cmp=(com\.android\.chrome|org\.chromium\.webview_shell)\//.test(l));
  const browser = /(?:com\.android\.chrome|org\.chromium\.webview_shell)\//.test(foreground);
  check('Lichess sends a VIEW intent to an external browser', tapped && !!intent && browser,
    'tapped=' + tapped + ' VIEW=' + !!intent + ' browser in foreground=' + browser);
  // Unknown state is deliberately ignored by nativeBootstrap, with no error toast.
  // Verify the exact intent route, app focus and an unchanged signed-out status after remounting Settings.
  const launch = sh('adb shell am start -W -a android.intent.action.VIEW -d "org.grandmasterforge.app://oauth/callback?code=qa-probe\\&state=qa-probe"');
  await sleep(2000);
  const routed = /Status: ok/.test(launch) && /org\.grandmasterforge\.app\//.test(resumed());
  page.close();
  const attached = await attach();
  const refreshed = attached && await navTab('Progress') && await page.evaluate(() => {
    const gear = document.querySelector('button[aria-label="Settings"]');
    gear?.click();
    return !!gear;
  });
  const signedOut = refreshed && await waitText(/Sign in with Lichess/i) && !/Signed in as|Import games now/i.test(await txt());
  check('Unsolicited OAuth callback returns to Chess Boy without signing in', routed && signedOut,
    'routed=' + routed + ' still signed out=' + signedOut);
  await shot('22-lichess-back');
} catch (e) {
  check('Lichess browser and callback verification completed', false, e.name);
}
await navTab('Play');

// Train must never be blank: all five areas listed, and each one opens real content (the bug Ahil hit on his phone).
await navTab('Train'); await sleep(800);
{ const tt = await txt(); await shot('10-train-list');
  for (const a of ['Openings', 'Middlegames', 'Puzzles', 'Endgames', 'Special games']) check(`Train lists ${a}`, tt.includes(a), tt.slice(0, 100)); }
for (const a of ['Openings', 'Middlegames', 'Puzzles', 'Endgames', 'Special games']) {
  await navTab('Train'); await sleep(500);
  const entered = await page.evaluate((a) => { const b = [...document.querySelectorAll('.big-card')].find(x => x.querySelector('strong')?.textContent === a); if (b) b.click(); return !!b; }, a); await sleep(2500);
  const at = await txt(); await shot(`11-train-${a.replace(/\W+/g, '_')}`);
  check(`Train > ${a} opens real content`, entered && at.length > 80 && await page.evaluate(() => !document.querySelector('main section[aria-label="Train"]')) && !/Loading…\s*\|?\s*(Play|$)/.test(at) && !/could not|undefined|NaN|\[object/i.test(at), at.slice(0, 140));
}
await navTab('Train'); await sleep(500);
// Settings must be one tap away from every main screen, and the header must not hide under the status bar.
for (const tab of ['Play', 'Today', 'Train', 'Progress']) {
  await navTab(tab); await sleep(600);
  const opened = await page.evaluate(() => { const g = document.querySelector('button[aria-label="Settings"]'); if (g) { g.click(); return true; } return false; }); await sleep(900);
  const st = await txt(); await shot(`12-settings-from-${tab}`);
  check(`Settings reachable from ${tab}`, opened && /Settings/.test(st) && /Lichess|Delete all/i.test(st), st.slice(0, 100));
  const topPx = await page.evaluate(() => Math.round((document.querySelector('.screen-head') || document.body).getBoundingClientRect().top));
  report.notes.push(`header top on ${tab} settings: ${topPx}px (page viewport, after native inset)`);
  await navTab(tab); await sleep(300);
}
await navTab('Progress'); await waitText(/Puzzle rating/i, 30000); { const pt = await txt(); await shot('13-progress-stats');
  const prof = await page.evaluate(() => {
    const page = document.querySelector('section[aria-label="Progress"]');
    return !!page && [...page.querySelectorAll('.stat')].some((stat) => /Puzzle rating/i.test(stat.textContent || ''));
  });
  check('Progress renders its puzzle rating', prof, pt.slice(0, 100));
}
await navTab('Play'); await sleep(500);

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
await navTab('Train'); await sleep(800); await shot('15-train');
// The shell, tabs and headings mount before native SQLite has delivered the records.
const waitDeviceState = async (predicate, arg, timeout = 25000) => {
  const until = Date.now() + timeout;
  do {
    if (await page.evaluate(predicate, arg)) return true;
    await sleep(250);
  } while (Date.now() < until);
  return false;
};
const enterOpeningSets = async () => {
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll('.big-card')].find(x => x.querySelector('strong')?.textContent === 'Openings');
    b?.click();
    return !!b;
  });
  if (!clicked || !await waitDeviceState(() => document.querySelector('button.arsenal-row') ||
    [...document.querySelectorAll('main summary')].some(x => x.textContent.trim() === 'Your own opening sets') ? true : false)) return false;
  if (await openDetails('Your own opening sets') && !await click('Open my sets')) return false;
  return waitDeviceState(() => !!document.querySelector('main button.arsenal-row:not(:disabled)'));
};
const openedOpenings = await enterOpeningSets();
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
  const board = row && await waitBoard(15000);
  await shot('16b-drill-open');
  check('Tapping a set opens a populated opening board', row?.tag === 'button' && board?.pieces > 0);
  if (!board) throw Error('Missing opening board');
  // Match the actual lesson position, not just its SAN (e.g. Nf3 occurs in many lines).
  const { Chess } = await import('chessops/chess');
  const { parseSan } = await import('chessops/san');
  const { makeSquare } = await import('chessops/util');
  const readLesson = () => page.evaluate(() => {
    const board = document.querySelector('main cg-board');
    if (!board) return null;
    const black = !!board.closest('.orientation-black');
    const bounds = board.getBoundingClientRect();
    const pieces = [...board.querySelectorAll('piece:not(.ghost)')].map(el => {
      const r = el.getBoundingClientRect();
      const x = Math.round(8 * (r.left - bounds.left) / bounds.width);
      const y = Math.round(8 * (r.top - bounds.top) / bounds.height);
      const square = 'abcdefgh'[black ? 7-x : x] + String(black ? 1+y : 8-y);
      const role = ['pawn','knight','bishop','rook','queen','king'].find(c => el.classList.contains(c));
      return square + (el.classList.contains('white') ? 'white' : 'black') + role;
    });
    return { side: black ? 'black' : 'white', key: pieces.sort().join(' ') };
  });
  const lesson = await readLesson();
  if (!lesson?.key) throw Error('Missing opening position');
  let taughtSan;
  if (/Learn this move/.test(await txt())) {
    // A first exposure is read-only. On repeat runs this can be several moves into a line.
    const before = await occSquares();
    const revealed = await click('Show move') && await waitText(/Your first look has no score/);
    await sleep(600);
    const moved = JSON.stringify(before) !== JSON.stringify(await occSquares());
    const san = await page.evaluate(() => [...document.querySelectorAll('main p strong')].find(e => /^Play /.test(e.parentElement.textContent))?.textContent);
    check('Opening demonstration moves a piece and names the move without scoring', revealed && moved && !!san);
    if (!san || !await click('Continue')) throw Error('Opening reveal has no continuation');
    taughtSan = san;
    const advanced = await waitDeviceState(() =>
      !document.querySelector('main')?.innerText.includes('Your first look has no score') &&
      (/Session complete/.test(document.querySelector('main')?.innerText ?? '') ||
        !!document.querySelector('.drill cg-board') ||
        [...document.querySelectorAll('main button')].some(b => b.textContent === 'Show move')));
    check('Opening learning advances after Continue', advanced);
    if (!advanced) throw Error('Opening lesson did not advance');
  }
  if (!await navTab('Train') || !await enterOpeningSets()) throw Error('Could not reopen the taught set');
  {
    const opened = await page.evaluate(() => {
      const summary = document.querySelector('main button.arsenal-row')?.parentElement?.querySelector('details > summary');
      if (summary && !summary.parentElement.open) summary.click();
      return !!summary && summary.parentElement.open;
    });
    const available = opened && await waitDeviceState(() =>
      !!document.querySelector('details[open] button[aria-label^="Practise line "]:not(:disabled)'));
    if (!available) throw Error('No opening lines loaded');
    let match;
    let scanned = 0;
    while (!match) {
      const lines = await page.evaluate(() => [...document.querySelectorAll('details[open] button[aria-label^="Practise line "]:not(:disabled)')]
        .map(el => el.getAttribute('aria-label')));
      if (lines.length <= scanned) break;
      for (const label of lines.slice(scanned)) {
        const pos = Chess.default();
        const path = [];
        for (const san of label.trim().split(/\s+/).slice(2)) {
          const move = parseSan(pos, san);
          if (!move) break;
          if (pos.turn === lesson.side) {
            const key = [...pos.board].map(([sq,p]) => makeSquare(sq) + p.color + p.role).sort().join(' ');
            path.push({ san, key });
            if (key === lesson.key && (!taughtSan || san === taughtSan)) {
              match = { label, path };
              break;
            }
          }
          pos.play(move);
        }
        if (match) break;
      }
      scanned = lines.length;
      if (!match && !await click('More lines')) break;
    }
    if (!match) throw Error('No loaded line matches lesson position and move ' + (taughtSan ?? 'due for recall'));
    const recalled = await page.evaluate(label => {
      const line = [...document.querySelectorAll('details[open] button[aria-label^="Practise line "]')]
        .find(el => !el.disabled && el.getAttribute('aria-label') === label);
      line?.click();
      return !!line;
    }, match.label);
    if (!recalled) throw Error('Cannot open matching line');
    for (const [index, card] of match.path.entries()) {
      const target = index === match.path.length - 1;
      if (!await waitDeviceState(() => !!document.querySelector('main .drill cg-board piece') &&
        !document.querySelector('.drill .feedback') && /surprise lines/i.test(document.querySelector('.drill').textContent)))
        throw Error('Opening line did not enter live recall at step ' + (index+1));
      await page.evaluate(() => document.querySelector('.drill cg-board')?.scrollIntoView({ block: 'center' }));
      await sleep(450);
      if ((await readLesson())?.key !== card.key) throw Error('Unexpected recall board at step ' + (index+1));
      if (target) await shot('16c-drill-board');
      if (!await openDetails('Type a move')) throw Error('Missing move input');
      const moved = await page.evaluate(san => {
        const input = document.querySelector('.drill input[aria-label="Move in algebraic notation"]');
        if (!input || input.disabled) return false;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, san);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }, card.san) && await waitDeviceState(() => !!document.querySelector('.drill .keypad button[type=submit]:not(:disabled)')) && await click('Submit move');
      const answered = moved && await waitDeviceState(() => !!document.querySelector('.drill .feedback.ok > [role=status] + div button'));
      if (!answered) throw Error('Missing correct grade at step ' + (index+1));
      if (!target && !await click('Next')) throw Error('Opening recall did not advance');
    }
    await shot('16d-drill-after');
    check('A live opening drill grades the submitted move', match.path.length > 0 &&
      await page.evaluate(() => !!document.querySelector('.drill .feedback.ok > [role=status] + div button')),
      match.path.length + ' correct recall moves');
  }
} catch (e) { check('Opening demonstration and recall completed', false, e.message.slice(0, 150)); await shot('16b-drill-error'); }
await navTab('Train');
const openedPuzzles = await page.evaluate(() => {
  const button = [...document.querySelectorAll('.big-card')].find(b => b.querySelector('strong')?.textContent === 'Puzzles');
  button?.click();
  return !!button;
});
const readyPuzzles = openedPuzzles && await waitDeviceState(() =>
  !!document.querySelector('main .choice-list button.big-card:not(:disabled)') &&
  /Choose puzzle filters/i.test(document.querySelector('main').innerText));
await shot('17-puzzles');
const pt = await txt();
check('Puzzles opens with selectable themes and no pack error', readyPuzzles &&
  !/No puzzles (in this build|available|ready)|could not be prepared|missing from the app/i.test(pt) &&
  await page.evaluate(() => !!document.querySelector('main .choice-list button.big-card:not(:disabled)')), pt.slice(0, 160));
const advanced = await openDetails('More practice') && await click('Repeat rounds and other drills');
const warmupOpened = advanced && await waitDeviceState(() => !!document.querySelector('select[aria-label="Tactics sections"], button[role=tab]')) && await page.evaluate(() => {
  const compact = document.querySelector('select[aria-label="Tactics sections"]');
  if (compact?.offsetParent && [...compact.options].some((option) => option.value === 'warmup')) {
    compact.value = 'warmup';
    compact.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  const tab = [...document.querySelectorAll('button[role="tab"]')].find((button) => button.textContent.trim() === 'Warm-up');
  if (!tab) return false;
  tab.click();
  return true;
});
check('Warm-up opens through the puzzle controls', warmupOpened && await waitText(/15-minute warm-up/i));
await shot('18-warmup');
const warmBoard = await click('Start warm-up') && await waitBoard(15000);
await shot('18b-warmup-board');
const warmText = await txt();
check('Warm-up starts a timed, rated puzzle without an empty-bank warning', warmBoard?.pieces > 0 &&
  !/No puzzles (in this build|available|ready)|could not be prepared|missing from the app/i.test(warmText) &&
  await page.evaluate(() => !!document.querySelector('[role="timer"]') && /Puzzle \d+/.test(document.querySelector('.puzzle-meta')?.textContent ?? '')), warmText.slice(0, 230));
await navTab('Play');

// --- Screen crawl: open every tappable thing on Today / Train / Progress (and the screens they lead to), record what shows ---
const BAD = /undefined|NaN|\[object|\bnull\b|TypeError|stack|exception|failed to|could not|not available|missing from/i;
const SKIP = /^(Start|Play|Begin|Resume|Resign|Yes|Delete|Erase|Reset|Restore|Sign out|Log out|Disconnect|Clear|Remove|Share|Export|Back up|Backup|Install|Update)/i;
async function crawl(prefix, tabs = ['Today', 'Train', 'Progress', 'Play'], depth = 2, seen = new Set()) {
  for (const tab of tabs) {
    await navTab(tab); await sleep(900);
    const labels = await page.evaluate(() => [...document.querySelectorAll('main button, main summary, main [role=tab], main [role=radio]')].map((b) => b.textContent.trim().replace(/\s+/g, ' ')).filter(Boolean));
    for (const label of [...new Set(labels)].slice(0, 30)) {
      if (SKIP.test(label) || label.length > 60) continue;
      const key = `${tab}>${label}`; if (seen.has(key)) continue; seen.add(key);
      await navTab(tab); await sleep(500);
      const clicked = await page.evaluate((l) => { const b = [...document.querySelectorAll('main button, main summary, main [role=tab], main [role=radio]')].find((x) => x.textContent.trim().replace(/\s+/g, ' ') === l); if (b) { b.click(); return true; } return false; }, label);
      if (!clicked) continue; console.log('CRAWL', key); await sleep(1100);
      const x = await txt(); const safe = key.replace(/[^a-z0-9]+/gi, '_').slice(0, 50); await shot(`crawl-${prefix}-${safe}`);
      const bad = x.match(BAD); const hasBoard = (await boardInfo()).present;
      report.notes.push(`crawl ${prefix} ${key}: ${x.slice(0, 140)}${bad ? '  <<< ' + bad[0] : ''}`);
      if (/undefined|NaN|\[object|TypeError/i.test(x)) check(`crawl ${key} shows no raw error text`, false, x.slice(0, 160));
      if (bad && !/undefined|NaN|\[object|TypeError/i.test(x)) report.notes.push(`REVIEW: ${key} mentions "${bad[0]}"`);
      if (hasBoard && await page.evaluate(() => !document.querySelector('nav.bottom-nav'))) { await click('Resign'); await sleep(300); await click('Yes, resign'); await sleep(1500); await click('Done'); await sleep(800); }
      if (depth > 1) { // one level deeper: the sub-screen's own buttons
        const sub = await page.evaluate(() => [...document.querySelectorAll('main button, main [role=tab]')].map((b) => b.textContent.trim().replace(/\s+/g, ' ')).filter(Boolean));
        for (const sl of [...new Set(sub)].slice(0, 12)) {
          if (SKIP.test(sl) || sl.length > 40 || /^(Today|Train|Progress|Play)$/.test(sl)) continue;
          const k2 = `${key}>${sl}`; if (seen.has(k2)) continue; seen.add(k2);
          const ok = await page.evaluate((l) => { const b = [...document.querySelectorAll('main button, main [role=tab]')].find((x) => x.textContent.trim().replace(/\s+/g, ' ') === l); if (b) { b.click(); return true; } return false; }, sl);
          if (!ok) continue; await sleep(900); const y = await txt(); const b2 = y.match(BAD);
          report.notes.push(`crawl ${prefix} ${k2}: ${y.slice(0, 120)}${b2 ? '  <<< ' + b2[0] : ''}`);
          if (/undefined|NaN|\[object|TypeError/i.test(y)) check(`crawl ${k2} shows no raw error text`, false, y.slice(0, 160));
          if ((await boardInfo()).present && await page.evaluate(() => !document.querySelector('nav.bottom-nav'))) { await click('Resign'); await sleep(300); await click('Yes, resign'); await sleep(1500); await click('Done'); await sleep(800); }
          await navTab(tab); await sleep(400);
          { const fg = sh('adb shell dumpsys window').split('\n').filter(x => x.includes('mCurrentFocus')).join(' '); if (!/grandmasterforge/.test(fg)) { report.notes.push(`crawl ${k2}: left the app to ${fg.trim().slice(0, 100)}`); sh('adb shell am start -n org.grandmasterforge.app/.MainActivity'); await sleep(1500); } }
          await page.evaluate((l) => { const b = [...document.querySelectorAll('main button, main summary, main [role=tab], main [role=radio]')].find((x) => x.textContent.trim().replace(/\s+/g, ' ') === l); b?.click(); }, label); await sleep(700);
        }
      }
    }
  }
}
// The separate touch crawl tests nested controls. Avoid starting an unrelated game
// (e.g. calibration) during this pass before restart and clock assertions.
await crawl('fixture', ['Today', 'Train', 'Progress'], 1); await navTab('Play');
try {
  sh('adb shell svc wifi disable'); sh('adb shell svc data disable'); sh('adb shell settings put global airplane_mode_on 1');
  const reconnect = await waitText(/Connect to keep playing/i);
  const hiddenNav = await page.evaluate(() => !document.querySelector('nav.bottom-nav'));
  check('offline account shows the reconnect screen and hides gameplay', reconnect && hiddenNav, (await txt()).slice(0, 120));
  await shot('19-offline-end');
} finally {
  sh('adb shell settings put global airplane_mode_on 0'); sh('adb shell svc wifi enable'); sh('adb shell svc data enable');
}
const playReady = () => waitDeviceState(() => !document.querySelector('cg-board') && !!document.querySelector('button.btn-hero:not(:disabled)'), null, 30000);
const restored = await waitDeviceState(() => !!document.querySelector('nav.bottom-nav') && /QA player/i.test(document.body.innerText), null, 30000);
check('gameplay is reachable again after reconnect', restored && await navTab('Play') && await playReady(), (await txt()).slice(0, 120));

// The disposable debug database supplies independent evidence of exactly which game was restored.
// Never record the game ID, FEN, player identity or move history in the diagnostic report.
const lastGame = () => {
  const sql = 'SELECT id,status,player_color,current_fen,clock_running_since IS NOT NULL,time_control_initial_sec,time_control_increment_sec,' +
    'result,termination_reason,white_clock_ms,(SELECT count(*) FROM game_moves WHERE game_id=games.id),' +
    '(SELECT uci FROM game_moves WHERE game_id=games.id ORDER BY ply LIMIT 1) FROM games ORDER BY rowid DESC LIMIT 1';
  const row = execFileSync('adb', ['shell', 'run-as org.grandmasterforge.app sqlite3 -readonly databases/grandmaster_forgeSQLite.db "' + sql + '"'],
    { encoding: 'utf8', timeout: 10000 }).trim().split('|');
  if (row.length !== 12) throw Error('Could not verify the latest game in the debug database');
  const [id,status,color,fen,running,initial,increment,result,reason,whiteMs,plies,firstMove] = row;
  return { id,status,color,fen,running: running === '1',initial: Number(initial),increment: Number(increment),
    result,reason,whiteMs: Number(whiteMs),plies: Number(plies),firstMove };
};
const readyForMove = () => waitDeviceState(() =>
  /Your turn/i.test(document.querySelector('[data-testid=turn-status]')?.textContent ?? '') &&
  !!document.querySelector('cg-board piece') && !document.querySelector('.pause-overlay'), null, 30000);
const waitForResultCard = () => waitDeviceState(() => !!document.querySelector('[aria-label="Game result"]'));

// React may change the board before the native transaction and reply are committed.
async function confirmedReply(game) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    await sleep(350);
    const row = lastGame();
    if (row.id !== game.id || row.status !== 'ACTIVE') return false;
    if (row.plies === game.plies + 2) return readyForMove();
  }
  return false;
}
async function playBlackMove() {
  const game = lastGame();
  const { Chess } = await import('chessops/chess');
  const { parseFen } = await import('chessops/fen');
  const { makeSquare } = await import('chessops/util');
  const pos = Chess.fromSetup(parseFen(game.fen).unwrap()).unwrap();
  if (pos.turn !== 'black') return false;
  // This fixture needs four Black turns and a live game for resignation.
  // Avoid ending the game or allowing an immediate mate after the restart.
  for (const [from, dests] of pos.allDests()) {
    for (const to of dests) {
      if (pos.board.king.has(from) && pos.board.rook.has(to)) continue;
      const next = pos.clone();
      next.play({ from, to });
      if (next.isEnd()) continue;
      let terminalReply = false;
      for (const [origin, targets] of next.allDests()) {
        for (const target of targets) {
          const reply = next.clone();
          reply.play({ from: origin, to: target });
          if (reply.isEnd()) { terminalReply = true; break; }
        }
        if (terminalReply) break;
      }
      if (terminalReply) continue;
      await sleep(500);
      await sendMove(makeSquare(from), makeSquare(to), false);
      return confirmedReply(game);
    }
  }
  return false;
}

// Game 2: avoid a teaching pause in the middle of the restart test. Black moves after each engine reply.
await setStrength(1320);
const blackStarted = await playReady() && await startGame('Black') && await readyForMove();
const startedGame = lastGame();
check('game 2 starts (Black)', blackStarted && startedGame.status === 'ACTIVE' && startedGame.color === 'BLACK' && startedGame.plies === 1);
await shot('07-g2-start');
for (let i = 0; blackStarted && i < 3; i++) {
  const moved = await playBlackMove();
  const state = lastGame();
  const valid = moved && state.id === startedGame.id && state.status === 'ACTIVE' && state.plies === 3 + i * 2;
  check('Black move ' + (i + 1) + ' and engine reply persisted', valid, 'plies=' + state.plies);
  if (!valid) break;
}
const beforeKill = lastGame();
sh('adb shell input keyevent KEYCODE_HOME');
await sleep(2000);
sh('adb shell am force-stop org.grandmasterforge.app');
await sleep(1500);
check('game process stopped', !sh('adb shell pidof org.grandmasterforge.app').trim());
sh('adb shell am start -n org.grandmasterforge.app/.MainActivity');
page.close();
check('re-attach after force-stop', await attach());
const pausedBoard = await waitDeviceState(() => !!document.querySelector('button[aria-label="Paused — tap to resume"]') &&
  !!document.querySelector('cg-board piece'), null, 45000);
const recovered = lastGame();
await shot('08-after-restart');
check('same Black game, board position and all seven plies survive the restart paused',
  pausedBoard && beforeKill.id === startedGame.id && recovered.id === beforeKill.id && recovered.status === 'ACTIVE' &&
  recovered.color === 'BLACK' && !recovered.running && recovered.plies === 7 && recovered.plies === beforeKill.plies &&
  recovered.fen === beforeKill.fen, 'plies=' + recovered.plies + ' paused=' + pausedBoard);
const resume = pausedBoard && await page.evaluate(() => {
  const paused = document.querySelector('button[aria-label="Paused — tap to resume"]');
  paused?.click();
  return !!paused;
});
const resumed = resume && await readyForMove();
const runningGame = lastGame();
await shot('09-resumed');
check('same board and clock resume with Black to move', resumed && runningGame.id === beforeKill.id &&
  runningGame.running && runningGame.fen === beforeKill.fen && runningGame.plies === beforeKill.plies);
const playedAfterResume = resumed && await playBlackMove();
const afterMove = lastGame();
check('Black and the engine continue the restored game', playedAfterResume && afterMove.id === beforeKill.id &&
  afterMove.plies === beforeKill.plies + 2 && afterMove.fen !== beforeKill.fen, 'plies=' + afterMove.plies);
await shot('10-moved-after-restart');
await click('Resign'); await sleep(500); await shot('11-resign-confirm');
const resigned = await click('Yes, resign') && await waitForResultCard();
await shot('12-resigned');
const finalBlack = lastGame();
check('resign shows a result card', resigned && finalBlack.id === startedGame.id && finalBlack.reason === 'RESIGNATION' && finalBlack.result === '1-0');
await click('Done');
await navTab('Play');
check('Play setup is ready for the clock test', await playReady());

// Game 3: flag fall on a 1-minute clock
await setStrength(1320);
await openGameSettings(); await click('Custom');
await waitDeviceState(() => [...document.querySelectorAll('main label')].some(l => l.textContent.trim() === 'Increment (s)' && l.querySelector('input')));
const customClock = await page.evaluate(async () => {
  const set = async (label, v) => {
    const field = [...document.querySelectorAll('main label')].find(x => x.textContent.trim() === label)?.querySelector('input[type=number]');
    if (!field) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, v);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 100));
    return field.value === v;
  };
  return await set('Minutes', '1') && await set('Increment (s)', '0');
});
check('1+0 custom clock fields accepted', customClock);
const whiteStarted = await playReady() && await startGame('White') && await readyForMove();
const timed = lastGame();
check('game 3 stores a 1+0 clock for White', whiteStarted && timed.id !== startedGame.id && timed.status === 'ACTIVE' &&
  timed.color === 'WHITE' && timed.initial === 60 && timed.increment === 0 && timed.plies === 0);
if (whiteStarted) { await sleep(500); await sendMove('e2', 'e4'); }
const replied = whiteStarted && await confirmedReply(timed);
const afterReply = lastGame();
check('1+0 game records e4 and the engine reply', replied && afterReply.id === timed.id &&
  afterReply.firstMove === 'e2e4' && afterReply.plies === 2 && afterReply.running);
await shot('13-g3-start');
const ok3 = await waitDeviceState(() => !!document.querySelector('[aria-label="Game result"]'), null, 130000);
await shot('14-g3-flag');
const expired = lastGame();
check('flag fall ends the same game with zero White time and the correct result', ok3 &&
  expired.id === timed.id && expired.status === 'COMPLETED' && expired.result === '0-1' &&
  expired.reason === 'TIME_FORFEIT' && expired.whiteMs === 0 && expired.plies === 2 &&
  await page.evaluate(() => /You ran out of time/i.test(document.querySelector('[aria-label="Game result"]')?.textContent ?? '')),
  'reason=' + expired.reason + ' result=' + expired.result + ' White ms=' + expired.whiteMs);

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
