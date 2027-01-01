// Drives headless Edge or Chrome over the DevTools protocol. Node only, no dependencies.
//   const server = await serve(8781);
//   const b = await launch('edge', 9301, {init: 'window.x = 1'});
//   await b.goto(server.url); await b.eval('document.title'); await b.click('#play'); await b.key('KeyW', true);
//   b.errors   // console errors, uncaught exceptions and failed requests so far
//   await b.close(); server.close();
import {spawn} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';

export {sleep};
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const OUT = process.env.E2E_OUT ?? join(tmpdir(), 'wildwood-e2e');
export const BROWSERS = {
  edge: process.env.E2E_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  chrome: process.env.E2E_CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
};

export async function until(check, what, ms = 30000, every = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(every);
  }
}

// serve.mjs on 127.0.0.1:port.
export async function serve(port, root = ROOT) {
  const child = spawn(process.execPath, ['serve.mjs', String(port)], {cwd: root, stdio: 'ignore'});
  const url = `http://127.0.0.1:${port}/`;
  await until(() => child.exitCode === null && fetch(url).then(r => r.ok, () => false), `the server on ${port} (is the port taken?)`, 10000);
  return {url, close: () => child.kill()};
}

const NAMED = {Escape: 27, Enter: 13, Tab: 9, Space: 32, ShiftLeft: 16, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40};
function keyEvent(code, down) {
  const vk = NAMED[code] ?? code.charCodeAt(code.length - 1);
  const key = code.startsWith('Key') ? code.slice(3).toLowerCase() : code.startsWith('Digit') ? code.slice(5)
    : code === 'Space' ? ' ' : code === 'ShiftLeft' ? 'Shift' : code;
  const text = down ? (code === 'Enter' ? '\r' : key.length === 1 ? key : undefined) : undefined;
  return {type: down ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp', code, key, text, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk};
}

// `init` is a script run before the page's own on every load.
export async function launch(browser, port, {init, width = 1280, height = 720, args = []} = {}) {
  const profile = mkdtempSync(join(tmpdir(), `wildwood-${browser}-`));
  const child = spawn(BROWSERS[browser], ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--use-angle=d3d11', '--enable-unsafe-swiftshader', '--mute-audio', '--no-first-run', '--no-default-browser-check',
    '--enable-precise-memory-info', `--window-size=${width},${height}`, ...args, 'about:blank'], {stdio: 'ignore'});
  const target = await until(() => fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json()).then(l => l.find(t => t.type === 'page'), () => null), `${browser} on ${port}`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('cannot attach to the browser')); });
  let id = 0;
  const waiting = new Map(), errors = [], warnings = [], requests = new Map();
  ws.onmessage = ({data}) => {
    const m = JSON.parse(data);
    if (m.id) {
      const w = waiting.get(m.id); waiting.delete(m.id);
      if (m.error) w?.no(new Error(m.error.message)); else w?.ok(m.result);
      return;
    }
    const p = m.params;
    const text = args => args.map(a => a.value ?? a.description ?? a.type).join(' ');
    if (m.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'assert')) errors.push(`console: ${text(p.args)}`);
    if (m.method === 'Runtime.consoleAPICalled' && p.type === 'warning') warnings.push(text(p.args));
    if (m.method === 'Runtime.exceptionThrown') errors.push(`uncaught: ${p.exceptionDetails.exception?.description ?? p.exceptionDetails.text}`);
    if (m.method === 'Log.entryAdded' && p.entry.level === 'error') errors.push(`log: ${p.entry.text} ${p.entry.url ?? ''}`);
    if (m.method === 'Inspector.targetCrashed') errors.push('the tab crashed');
    if (m.method === 'Network.requestWillBeSent') requests.set(p.requestId, p.request.url);
    // A reload or a texture the page replaced cancels requests; that is not a failure.
    if (m.method === 'Network.loadingFailed' && !p.canceled) errors.push(`network: ${p.errorText} ${requests.get(p.requestId)}`);
  };
  const send = (method, params = {}) => new Promise((ok, no) => { waiting.set(++id, {ok, no}); ws.send(JSON.stringify({id, method, params})); });
  for (const d of ['Page', 'Runtime', 'Log', 'Network', 'Inspector']) await send(`${d}.enable`);
  if (init) await send('Page.addScriptToEvaluateOnNewDocument', {source: init});

  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture: false});
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  // Calls a function in the page with JSON arguments.
  const call = (fn, ...values) => evaluate(`(${fn})(...${JSON.stringify(values)})`);
  const mouse = (type, x, y, button = 'none', buttons = 0) => send('Input.dispatchMouseEvent', {type, x, y, button, buttons, clickCount: type === 'mouseMoved' ? 0 : 1});
  const centre = selector => call(s => {
    const e = document.querySelector(s); if (!e || !e.offsetParent && getComputedStyle(e).position !== 'fixed') return null;
    e.scrollIntoView({block: 'nearest'});
    const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
    return {x, y, top: document.elementFromPoint(x, y) === e};
  }, selector);

  return {
    name: browser, send, eval: evaluate, call, mouse, errors, warnings,
    // A real, trusted click in the middle of the element, which must be what is on top there.
    async click(selector) {
      const at = await centre(selector);
      if (!at) throw new Error(`cannot click ${selector}: not shown`);
      if (!at.top) throw new Error(`cannot click ${selector}: something covers it`);
      await mouse('mouseMoved', at.x, at.y);
      await mouse('mousePressed', at.x, at.y, 'left', 1);
      await mouse('mouseReleased', at.x, at.y, 'left');
    },
    key: (code, down) => send('Input.dispatchKeyEvent', keyEvent(code, down)),
    async press(code) { await this.key(code, true); await this.key(code, false); },
    async hold(code, ms) { await this.key(code, true); await sleep(ms); await this.key(code, false); },
    async goto(url) {
      await evaluate('window.__old = true').catch(() => {});
      await send('Page.navigate', {url});
      await until(() => evaluate('!window.__old && document.readyState === "complete"').catch(() => false), `${url} to load`, 60000);
    },
    // Waits for the game itself: scenery downloaded, menu up.
    ready: (ms = 240000) => until(() => evaluate('!!window.game && !!game.R').catch(() => false), 'the game to finish loading', ms, 250),
    async size(w, h) {
      await send('Emulation.setDeviceMetricsOverride', {width: w, height: h, deviceScaleFactor: 1, mobile: false});
      await until(() => evaluate(`innerWidth === ${w} && innerHeight === ${h}`), `a ${w}x${h} window`, 5000);
    },
    async screenshot(name) {
      mkdirSync(OUT, {recursive: true});
      const {data} = await send('Page.captureScreenshot', {format: 'jpeg', quality: 80});
      const path = join(OUT, `${browser}-${name}.jpg`);
      writeFileSync(path, Buffer.from(data, 'base64'));
      return path;
    },
    async close() {
      const gone = new Promise(ok => child.exitCode === null ? child.once('exit', ok) : ok());
      send('Browser.close').catch(() => {});
      await Promise.race([gone, sleep(5000)]);
      child.kill();
      ws.close();
      try { rmSync(profile, {recursive: true, force: true, maxRetries: 10, retryDelay: 300}); } catch { /* the browser still holds a file; it is in the temp folder */ }
    },
  };
}
