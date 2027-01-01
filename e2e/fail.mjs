// What a real player can hit: failed or slow downloads, missing browser features, lost devices.
// Needs index.html built, internet and Edge. Run from anywhere: node e2e/fail.mjs [name filter]
import {spawn} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('..', import.meta.url));
const EDGE = process.env.BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 8783, GAME = `http://127.0.0.1:${PORT}/index.html`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function launch(port, extra = []) {
  const profile = mkdtempSync(join(tmpdir(), 'wildwood-fail-'));
  const child = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--use-angle=d3d11', '--enable-unsafe-swiftshader', '--no-first-run', '--window-size=1280,720', ...extra, 'about:blank'], {stdio: 'ignore'});
  let url;
  for (let i = 0; i < 100 && !url; i++) { await sleep(100); url = await fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.json()).then(j => j.webSocketDebuggerUrl).catch(() => {}); }
  const ws = new WebSocket(url), waiting = new Map(), listeners = new Set();
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let id = 0;
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id) { const [ok, no] = waiting.get(m.id); waiting.delete(m.id); m.error ? no(new Error(m.error.message)) : ok(m.result); } else for (const l of listeners) l(m); };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { waiting.set(++id, [ok, no]); ws.send(JSON.stringify({id, method, params, sessionId})); });
  const close = async () => {
    await send('Browser.close').catch(() => {}); ws.close();
    await new Promise(r => child.exitCode === null ? child.once('exit', r) : r());
    try { rmSync(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}); } catch {}
  };
  return {send, listeners, close};
}

// A tab with the failure set up before the page starts: blocked or hanging URLs, a script run first, a device.
async function open(browser, {query = '', block, hang, before, touch, size} = {}) {
  const {targetId} = await browser.send('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await browser.send('Target.attachToTarget', {targetId, flatten: true});
  const send = (m, p) => browser.send(m, p, sessionId);
  const errors = [], requests = [];
  const listen = m => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
  };
  browser.listeners.add(listen);
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  if (block) await send('Network.setBlockedURLs', {urls: block});
  // Paused requests that are never answered are a server that never replies.
  if (hang) await send('Fetch.enable', {patterns: hang.map(urlPattern => ({urlPattern}))});
  if (before) await send('Page.addScriptToEvaluateOnNewDocument', {source: before});
  if (size || touch) await send('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 2, mobile: !!touch, ...size});
  if (touch) await send('Emulation.setTouchEmulationEnabled', {enabled: true});
  await send('Page.bringToFront');
  await send('Page.navigate', {url: GAME + query});
  const js = async expression => {
    const r = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (expression, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await js(expression).catch(() => false)) return; await sleep(100); }
    throw new Error(`timed out: ${expression}\n  #load: ${await js("document.getElementById('load')?.textContent").catch(e => e.message)}\n  errors: ${errors.join('; ')}`);
  };
  const key = async (name, code, vk, text) => {
    await send('Input.dispatchKeyEvent', {type: text ? 'keyDown' : 'rawKeyDown', key: name, code, windowsVirtualKeyCode: vk, text});
    await send('Input.dispatchKeyEvent', {type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk});
  };
  const close = async () => { browser.listeners.delete(listen); await browser.send('Target.closeTarget', {targetId}); };
  return {send, js, until, key, errors, requests, close};
}

const READY = 'window.ready === true';
const text = id => `document.getElementById('${id}').textContent`;
const shown = id => `document.getElementById('${id}').checkVisibility()`;
const click = id => `document.getElementById('${id}').click()`;
const saysAndOffersReload = async (page, pattern) => {
  await page.until(`window.failed`);
  assert.match(await page.js(text('load')), pattern);
  assert.equal(await page.js(shown('load')), true);
  assert.equal(await page.js(shown('reload')), true);
  assert.equal(await page.js(shown('home')), false, 'no Play button for a game that cannot start');
};
// A gamepad the test can unplug.
const FAKE_PAD = `window.pad = {axes: [0, 0, 0, 0], buttons: Array.from({length: 17}, () => ({pressed: false}))};
  navigator.getGamepads = () => [window.pad];`;

const tests = {
  async 'loads cleanly, with no error or leftover loading state'(b) {
    const p = await open(b); await p.until(READY);
    assert.equal(await p.js(text('load')), 'Pick a mode');
    assert.equal(await p.js(shown('reload')), false);
    assert.equal(await p.js(shown('anyway')), false);
    assert.equal(await p.js(shown('home')), true);
    assert.deepEqual(p.errors, []); await p.close();
  },
  async 'three.js cannot be downloaded'(b) {
    const p = await open(b, {block: ['*cdn.jsdelivr.net/npm/three*']});
    await saysAndOffersReload(p, /could not load.*blocker/); await p.close();
  },
  async 'ez-tree cannot be downloaded'(b) {
    const p = await open(b, {block: ['*ez-tree*']});
    await saysAndOffersReload(p, /could not load/); await p.close();
  },
  async 'art cannot be downloaded'(b) {
    const p = await open(b, {block: ['*dl.polyhaven.org*']});
    await saysAndOffersReload(p, /could not load/); await p.close();
  },
  async 'a download that never answers: progress, then advice and a reload button'(b) {
    const p = await open(b, {hang: ['*.hdr'], before: 'window.slowAfter = 4000'});
    await p.until(`/Still loading/.test(${text('load')})`);
    assert.equal(await p.js(shown('reload')), true);
    assert.equal(await p.js('!!window.failed'), false, 'slow is not failed');
    await p.close();
  },
  async 'loading shows a file count'(b) {
    const p = await open(b, {hang: ['*nettle_plant*']});
    await p.until(`/Loading the forest\\.\\.\\. \\d+ files/.test(${text('load')})`); await p.close();
  },
  async 'WebAssembly refused'(b) {
    const p = await open(b, {before: "WebAssembly.instantiate = () => Promise.reject(new Error('blocked'))"});
    await saysAndOffersReload(p, /WebAssembly/); await p.close();
  },
  async 'WebAssembly missing'(b) {
    const p = await open(b, {before: 'delete globalThis.WebAssembly'});
    await saysAndOffersReload(p, /WebAssembly/); await p.close();
  },
  async 'a crash in the game says so, and the menu does not paint over it'(b) {
    const p = await open(b); await p.until(READY);
    await p.js(click('play'));
    await p.js("setTimeout(() => { throw new WebAssembly.RuntimeError('unreachable'); })");
    await p.until('window.failed');
    await p.js("dispatchEvent(new KeyboardEvent('keydown', {code: 'Escape'}))");
    assert.match(await p.js(text('load')), /crashed/);
    assert.equal(await p.js(shown('reload')), true); await p.close();
  },
  async 'lost WebGL context pauses, explains, and comes back with a picture'(b) {
    const p = await open(b); await p.until(READY);
    await p.js(click('play'));
    await p.js("window.gl = window.game.R.getContext().getExtension('WEBGL_lose_context'); gl.loseContext()");
    await p.until(`/graphics card reset/.test(${text('load')})`);
    assert.equal(await p.js('game.info().paused'), true);
    assert.equal(await p.js(shown('reload')), true);
    await sleep(200); await p.js('gl.restoreContext()');
    await p.until(`${text('load')} === 'Paused'`);
    assert.equal(await p.js(shown('reload')), false);
    await sleep(500);
    const colors = await p.js(`(() => { window.frozen = true; game.draw(); const c = document.createElement('canvas'); c.width = 32; c.height = 18;
      const g = c.getContext('2d'); g.drawImage(document.getElementById('c'), 0, 0, 32, 18);
      const d = g.getImageData(0, 0, 32, 18).data, seen = new Set(); for (let i = 0; i < d.length; i += 4) seen.add(d[i] >> 3 << 10 | d[i + 1] >> 3 << 5 | d[i + 2] >> 3); return seen.size; })()`);
    assert.ok(colors > 20, `the forest is drawn again (${colors} colours)`);
    assert.deepEqual(p.errors, []); await p.close();
  },
  async 'phone: says there are no touch controls before downloading the forest'(b) {
    const p = await open(b, {touch: true});
    await p.until(`!document.getElementById('anyway').hidden`);
    assert.match(await p.js(text('load')), /no touch controls/i);
    assert.equal(p.requests.filter(u => u.includes('polyhaven.org/file')).length, 0);
    assert.equal(await p.js(`(() => { const r = document.getElementById('anyway').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })()`), true);
    await p.js(click('anyway')); await p.until(READY);
    assert.equal(await p.js(shown('anyway')), false); await p.close();
  },
  async 'mouse capture refused: the match runs and says how to aim'(b) {
    const p = await open(b, {before: "Element.prototype.requestPointerLock = () => Promise.reject(new Error('refused'))"});
    await p.until(READY); await p.js(click('play'));
    await p.until(`/CLICK TO AIM/.test(${text('banner')})`);
    assert.deepEqual(p.errors, []); await p.close();
  },
  async 'no pointer lock API at all'(b) {
    const p = await open(b, {before: 'delete Element.prototype.requestPointerLock'});
    await p.until(READY); await p.js(click('play'));
    assert.equal(await p.js('game.info().playing'), true);
    assert.deepEqual(p.errors, []); await p.close();
  },
  async 'mouse capture lost pauses the match'(b) {
    const p = await open(b); await p.until(READY); await p.js(click('play'));
    await p.js("document.dispatchEvent(new Event('pointerlockchange'))");
    // Headless may or may not have granted the lock; without it the event means it was lost.
    await p.js("document.exitPointerLock()");
    await p.until('game.info().paused');
    assert.equal(await p.js(shown('resume')), true); await p.close();
  },
  async 'audio refused: the match still starts'(b) {
    const p = await open(b, {before: "window.AudioContext = class { constructor() { throw new Error('no audio device'); } }"});
    await p.until(READY); await p.js(click('play'));
    assert.equal(await p.js(shown('menu')), false);
    await sleep(500); assert.deepEqual(p.errors, []); await p.close();
  },
  async 'hidden tab pauses an offline match, and time does not jump on return'(b) {
    const p = await open(b); await p.until(READY); await p.js(click('play'));
    await p.js("Object.defineProperty(document, 'hidden', {configurable: true, get: () => true}); document.dispatchEvent(new Event('visibilitychange'))");
    assert.equal(await p.js('game.info().paused'), true);
    const t = await p.js('game.state()[0]'); await sleep(700);
    await p.js("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))");
    assert.equal(await p.js('game.state()[0]'), t);
    await p.js(click('resume')); await sleep(300);
    const after = await p.js('game.state()[0]') - t;
    assert.ok(after > 0 && after < 40, `${after} ticks after 300 ms`); await p.close();
  },
  async 'gamepad unplugged pauses the match and the keyboard carries on'(b) {
    const p = await open(b, {before: FAKE_PAD + "Element.prototype.requestPointerLock = () => Promise.resolve();"});
    await p.until(READY); await p.js(click('play'));
    await p.js("navigator.getGamepads = () => [null]; dispatchEvent(new Event('gamepaddisconnected'))");
    assert.equal(await p.js('game.info().paused'), true);
    await p.js(click('resume')); const t = await p.js('game.state()[0]'); await sleep(300);
    assert.ok(await p.js('game.state()[0]') > t); assert.deepEqual(p.errors, []); await p.close();
  },
  async 'window resize, down to a sliver and back'(b) {
    const p = await open(b, {size: {width: 1280, height: 720, deviceScaleFactor: 1}}); await p.until(READY);
    for (const [width, height] of [[320, 480], [1, 1], [2560, 600], [1280, 720]]) {
      await p.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
      await p.until(`Math.abs(game.cam.aspect - ${width / height}) < 0.001`, 5000);
      await sleep(200);
    }
    assert.equal(await p.js('game.R.domElement.width'), 1280);
    await p.send('Emulation.setDeviceMetricsOverride', {width: 320, height: 480, deviceScaleFactor: 1, mobile: false});
    await sleep(200);
    for (const id of ['mode', 'play', 'joinb', 'quality'])
      assert.equal(await p.js(`(() => { const e = document.getElementById('${id}'); e.scrollIntoView({block: 'nearest'}); const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })()`), true, id);
    assert.deepEqual(p.errors, []); await p.close();
  },
  async 'invalid room code in the link'(b) {
    for (const query of ['?room=AB', '?room=!!!', '?room=AB&host=1']) {
      const p = await open(b, {query}); await p.until(READY);
      assert.match(await p.js(text('load')), /no valid room code/, query);
      assert.equal(await p.js(shown('home')), true, query);
      assert.equal(await p.js(shown('lobby')), false, query);
      assert.equal(p.requests.some(u => u.includes('trystero')), false, query);
      await p.close();
    }
  },
  async 'a short code typed into the menu'(b) {
    const p = await open(b); await p.until(READY);
    await p.js("document.getElementById('code').value = 'ab'"); await p.js(click('joinb'));
    assert.match(await p.js(text('load')), /5 letters/); await p.close();
  },
  async 'online library cannot be downloaded'(b) {
    const p = await open(b, {query: '?room=ABCDE', block: ['*esm.run*']});
    await p.until(`/Online play could not load/.test(${text('load')})`);
    assert.equal(await p.js(shown('leave')), true); await p.close();
  },
  async 'WebRTC switched off'(b) {
    const before = 'delete window.RTCPeerConnection';
    const p = await open(b, {query: '?room=ABCDE', before});
    await p.until(`/WebRTC/.test(${text('load')})`); await p.close();
    const q = await open(b, {before}); await q.until(READY);
    for (const id of ['hostb', 'joinb']) {
      await q.js(click(id)); assert.match(await q.js(text('load')), /WebRTC/, id);
      assert.equal(await q.js('location.search'), '', id);
    }
    await q.close();
  },
  async 'site storage blocked'(b) {
    const p = await open(b, {before: "Object.defineProperty(window, 'localStorage', {get() { throw new DOMException('blocked', 'SecurityError'); }})"});
    await p.until(READY); await p.js(click('quality'));
    assert.equal(await p.js(text('quality')), 'Graphics: High');
    assert.deepEqual(p.errors, []); await p.close();
  },
  async 'keyboard only: focus is visible, stays put, and starts a match'(b) {
    const p = await open(b); await p.until(READY);
    const at = () => p.js('document.activeElement.id');
    const tabTo = async id => { for (let i = 0; i < 20 && await at() !== id; i++) await p.key('Tab', 'Tab', 9); assert.equal(await at(), id); };
    await tabTo('mode');
    assert.equal(await p.js("getComputedStyle(document.activeElement).outlineStyle"), 'solid');
    const first = await p.js(text('mode'));
    await p.key('Enter', 'Enter', 13, '\r');
    assert.notEqual(await p.js(text('mode')), first);
    assert.equal(await at(), 'mode', 'focus is not thrown back to the top after a press');
    await tabTo('play'); await p.key('Enter', 'Enter', 13, '\r');
    assert.equal(await p.js('game.info().playing'), true);
    assert.equal(await at(), '', 'nothing stays focused in the match, so Space cannot press a button');
    await p.key('Escape', 'Escape', 27);
    await tabTo('quit'); await p.key('Enter', 'Enter', 13, '\r');
    assert.equal(await p.js('game.info().playing'), false); await p.close();
  },
  async 'gamepad: cycling a rule keeps the selection on it'(b) {
    const p = await open(b, {before: FAKE_PAD}); await p.until(READY);
    const press = async n => { await p.js(`pad.buttons[${n}] = {pressed: true}`); await sleep(100); await p.js(`pad.buttons[${n}] = {pressed: false}`); await sleep(100); };
    await press(13); await press(0); await press(0);
    assert.equal(await p.js('document.activeElement.id'), 'mode');
    assert.equal(await p.js('game.info().playing'), false); await p.close();
  },
  async 'menu text contrast is at least 4.5:1 even over a white sky'(b) {
    const p = await open(b); await p.until(READY);
    const worst = await p.js(`(() => {
      const rgba = s => { const n = s.match(/[\\d.]+/g).map(Number); return [n[0], n[1], n[2], n[3] ?? 1]; };
      const over = (top, under) => top.slice(0, 3).map((c, i) => c * top[3] + under[i] * (1 - top[3]));
      const lum = c => c.map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
      const menu = document.getElementById('menu'), back = over(rgba(getComputedStyle(menu).backgroundColor), [255, 255, 255]);
      return [...menu.querySelectorAll('*')].filter(e => e.checkVisibility() && [...e.childNodes].some(n => n.nodeType === 3 && n.data.trim())).map(e => {
        const st = getComputedStyle(e), fill = over(rgba(st.backgroundColor), back), ink = rgba(st.color); ink[3] *= +st.opacity;
        const [hi, lo] = [lum(over(ink, fill)), lum(fill)].sort((a, b) => b - a);
        return [(hi + 0.05) / (lo + 0.05), e.id || e.textContent.slice(0, 20)];
      }).sort((a, b) => a[0] - b[0])[0];
    })()`);
    assert.ok(worst[0] >= 4.5, `${worst[1]}: ${worst[0].toFixed(2)}`); await p.close();
  },
  async 'every third-party script is pinned to an exact version'() {
    const page = readFileSync(join(root, 'template.html'), 'utf8');
    const urls = page.match(/https:\/\/(cdn\.jsdelivr\.net|esm\.run|esm\.sh|unpkg\.com|cdnjs)[^'"`\s)]*/g);
    assert.ok(urls.length >= 5);
    for (const u of urls) assert.match(u, /@(\d+\.\d+\.\d+|r\d+)(\/|$)/, u);
    assert.equal(/<script[^>]+src=/.test(page), false);
  },
};
// Launched with 3D switched off, so the page meets a browser that truly has no WebGL.
const noWebgl = {
  async 'WebGL 2 unavailable'(b) {
    const p = await open(b); await saysAndOffersReload(p, /WebGL 2/); await p.close();
  },
};

const server = spawn(process.execPath, ['serve.mjs', String(PORT)], {cwd: root, stdio: 'ignore'});
let failed = 0, ran = 0;
try {
  for (const [group, port, flags] of [[tests, 9321, []], [noWebgl, 9322, ['--disable-3d-apis']]]) {
    const wanted = Object.entries(group).filter(([name]) => name.includes(process.argv[2] ?? ''));
    if (!wanted.length) continue;
    const browser = await launch(port, flags);
    for (const [name, test] of wanted) {
      ran++; const started = Date.now();
      try { await test(browser); console.log(`ok   ${name} (${Date.now() - started} ms)`); }
      catch (e) { failed++; console.log(`FAIL ${name}\n  ${e.message.replaceAll('\n', '\n  ')}`); }
    }
    await browser.close();
  }
} finally { server.kill(); }
console.log(`${ran - failed} passed, ${failed} failed`);
process.exit(failed || !ran ? 1 : 0);
