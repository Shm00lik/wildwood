// Online play in real headless browsers: several instances, real signalling and WebRTC (needs internet).
// Build the game first, then: node e2e/online.mjs [scenario names...]    BROWSER=<path> picks the browser.
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtempSync, readFileSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const PORT = 8782, DEBUG = 9311, root = new URL('..', import.meta.url);
const browser = process.env.BROWSER ?? ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome'].find(existsSync);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The served game is the built one plus test taps: the net object, and a fingerprint of every confirmed tick.
function page() {
  let html = readFileSync(new URL('index.html', root), 'utf8');
  const tap = (at, add) => { assert(html.includes(at), `hook point gone: ${at}`); html = html.replace(at, () => add); };
  tap('window.game = {', 'window.__net = () => net; window.game = {');
  tap('for (const peer of peers.keys()) send(peer, m);', 'window.__rec(m[1], floatsAt(w, sp, N)); for (const peer of peers.keys()) send(peer, m);');
  tap('send(floatsAt(w, out, 14).slice());', 'if (at(1) === 1) window.__rec(at(2), floatsAt(w, g + 16 * 4, N)); send(floatsAt(w, out, 14).slice());');
  return html;
}
const html = page();
const server = createServer((q, r) => r.writeHead(200, {'content-type': 'text/html'}).end(q.url.startsWith('/blank') ? '<!doctype html>' : html));

// Runs in every page before its own scripts.
const PRELUDE = `
  window.__ticks = new Map(); window.__pcs = [];
  window.__rec = (t, f) => { const u = new Uint32Array(f.buffer, f.byteOffset, f.length); let h = 2166136261;
    for (let i = 0; i < u.length; i++) h = Math.imul(h ^ u[i], 16777619) >>> 0; __ticks.set(t, h); };
  // Drawing is not under test and several software-sized windows would starve the match.
  window.requestAnimationFrame = f => setTimeout(() => f(performance.now()), 500);
  // window.__cut drops everything this page sends or hears over its connections, like a network that went away.
  const CH = RTCDataChannel.prototype, send = CH.send, listen = CH.addEventListener, on = Object.getOwnPropertyDescriptor(CH, 'onmessage');
  const gate = f => f && function (e) { if (!window.__cut) return f.call(this, e); };
  CH.send = function (m) { if (!window.__cut) send.call(this, m); };
  CH.addEventListener = function (type, f, o) { return listen.call(this, type, type === 'message' ? gate(f) : f, o); };
  Object.defineProperty(CH, 'onmessage', {...on, set(f) { on.set.call(this, gate(f)); }});
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends PC { constructor(...a) { super(...a); __pcs.push(this); } };
`;

class Browser {
  static all = new Map();
  static async get(name) {
    if (!this.all.has(name)) { const b = new Browser(name, DEBUG + [...Array(9).keys()].find(i => ![...this.all.values()].some(o => o.port === DEBUG + i))); this.all.set(name, b); await b.open(); }
    return this.all.get(name);
  }
  constructor(name, port) { this.name = name; this.port = port; this.errors = []; this.calls = new Map(); this.id = 0; }
  async open() {
    this.dir = mkdtempSync(join(tmpdir(), 'wildwood-online-'));
    this.proc = spawn(browser, ['--headless=new', `--remote-debugging-port=${this.port}`, `--user-data-dir=${this.dir}`, '--window-size=320,200', '--use-angle=d3d11', '--enable-unsafe-swiftshader',
      '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-features=WebRtcHideLocalIpsWithMdns', 'about:blank'], {stdio: 'ignore'});
    let target;
    for (let i = 0; i < 100 && !target; i++) { await sleep(200); target = await fetch(`http://127.0.0.1:${this.port}/json/list`).then(r => r.json()).then(l => l.find(t => t.type === 'page')).catch(() => null); }
    this.ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((ok, no) => { this.ws.onopen = ok; this.ws.onerror = no; });
    this.ws.onmessage = ({data}) => {
      const m = JSON.parse(data);
      if (m.id) { this.calls.get(m.id)?.(m); this.calls.delete(m.id); }
      else if (m.method === 'Runtime.exceptionThrown') this.errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    };
    await this.send('Runtime.enable'); await this.send('Page.enable');
    await this.send('Page.addScriptToEvaluateOnNewDocument', {source: PRELUDE});
  }
  send(method, params = {}) {
    return new Promise((ok, no) => {
      const id = ++this.id;
      this.calls.set(id, m => m.error ? no(new Error(`${this.name} ${method}: ${m.error.message}`)) : ok(m.result));
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (r.exceptionDetails) throw new Error(`${this.name}: ${r.exceptionDetails.exception?.description}`);
    return r.result.value;
  }
  async go(path) {
    this.errors = [];
    await this.send('Page.navigate', {url: `http://127.0.0.1:${PORT}${path}`});
    await this.until(path.startsWith('/blank') ? `location.pathname === '/blank'` : '!!window.game', 'page loaded', 180000);
  }
  async until(expression, what, ms = 60000) {
    const end = Date.now() + ms;
    for (;;) {
      if (await this.eval(expression).catch(() => false)) return;
      if (Date.now() > end) throw new Error(`${this.name}: timed out waiting for ${what}: ${await this.eval(`JSON.stringify([window.game?.info(), document.getElementById('load')?.textContent])`).catch(String)} ${this.errors.slice(0, 3)}`);
      await sleep(250);
    }
  }
  info() { return this.eval('game.info()'); }
  click(id) { return this.eval(`document.getElementById('${id}').click()`); }
  // Holds a random set of keys and turns, so the match has something to disagree about.
  drive() {
    return this.eval(`(() => { const r = Math.random; for (const code of ['KeyW', 'KeyA', 'KeyD', 'Space', 'KeyC', 'KeyR', 'KeyG', 'KeyQ', 'ShiftLeft'])
      dispatchEvent(new KeyboardEvent(r() < 0.3 ? 'keydown' : 'keyup', {code})); dispatchEvent(new MouseEvent(r() < 0.4 ? 'mousedown' : 'mouseup', {button: 0})); game.look(r() * 6.28, r() * 0.4 - 0.2); })()`);
  }
  async close() {
    const done = new Promise(r => this.proc.once('exit', r));
    this.proc.kill(); await done; Browser.all.delete(this.name);
    await sleep(500); try { rmSync(this.dir, {recursive: true, force: true}); } catch {}
  }
}

const code = () => Array.from({length: 5}, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.random() * 32 | 0]).join('');
const seated = (b, seat) => b.until(`game.info().my === ${seat} && /You/.test(document.getElementById('roster').textContent)`, `seat ${seat}`, 90000);
const playing = b => b.until('game.info().playing', 'the match to start', 90000);

async function room(names, {size} = {}) {
  const c = code(), all = [];
  for (const n of names) all.push(await Browser.get(n));
  await all[0].go(`/?room=${c}&host=1`);
  for (let s = 4; size && s !== size; s = s >= 6 ? 2 : s + 1) await all[0].click('size');
  for (let i = 1; i < all.length; i++) {
    await all[i].go(`/?room=${c}`);
    await all[0].until(`game.info().roster.length === ${i}`, `${i} guests`, 90000);
  }
  return {c, all};
}
async function start(all) { await all[0].click('go'); for (const b of all) await playing(b); }

// Every guest's confirmed ticks must be the host's, bit for bit, and reach close to the host's newest.
async function inStep(host, guests, seconds = 6) {
  await host.eval('__ticks.clear()'); for (const g of guests) await g.eval('__ticks.clear()');
  for (let i = 0; i < seconds * 2; i++) { for (const b of [host, ...guests]) await b.drive(); await sleep(500); }
  for (const g of guests) {
    const mine = await g.eval('[...__ticks]'), theirs = new Map(await host.eval('[...__ticks]'));
    const shared = mine.filter(([t]) => theirs.has(t)), wrong = shared.filter(([t, h]) => theirs.get(t) !== h);
    assert(shared.length > seconds * 20, `${g.name}: only ${shared.length} ticks in common with ${host.name} over ${seconds}s`);
    assert.equal(wrong.length, 0, `${g.name}: ${wrong.length}/${shared.length} ticks differ from ${host.name}, first ${wrong[0]?.[0]}`);
    const behind = Math.max(...theirs.keys()) - Math.max(...mine.map(([t]) => t));
    assert(behind < 120, `${g.name} is ${behind} ticks behind`);
  }
}
const hosts = async all => (await Promise.all(all.map(async b => (await b.info()).hosting ? b : null))).filter(Boolean);
const noErrors = all => { for (const b of all) assert.deepEqual(b.errors, [], `${b.name} had page errors`); };

// A peer that is not the game: joins a room through the same library and says whatever a test likes.
async function intruder(c) {
  const x = await Browser.get('x');
  await x.go('/blank');
  await x.eval(`import('https://esm.run/trystero@0.27.1').then(({joinRoom}) => { window.room = joinRoom({appId: 'wildwood-forest-shooter-v1', identity: 'none'}, '${c}');
    window.data = room.makeAction('game'); window.talk = room.makeAction('lobby'); window.peers = new Set(); window.got = [];
    data.onMessage(() => {}); talk.onMessage((m, {peerId}) => got.push([peerId, m])); room.onPeerJoin(({peerId}) => { peers.add(peerId); window.greet?.(peerId); }); })`);
  return x;
}
const ATTACK = `(async () => {
  const f = a => new Uint8Array(new Float32Array(a).buffer), inputs = v => [1, v, ...Array(12).fill(v)];
  const junk = [f([]), f([1]), f(inputs(NaN)), f(inputs(Infinity)), f(inputs(3e38)), f(inputs(-3e38)), f([2, 1e9, 4095, 0]), f([3, 0, 0, 0]), f(Array(20000).fill(1)), f(Array(14).fill(-1)),
    new Uint8Array([1, 2, 3]), 'text', {a: 1}, 7, null, [1, 2]];
  const words = [null, 5, 'beacon', {}, {beacon: 'x'}, {beacon: [1e300, 99, 1]}, {beacon: [Infinity, 1, 1]}, {beacon: [1e9, 1e9, 2]}, {switch: {}}, {resync: 1}, {full: true},
    {rules: {mode: 'x', size: -1, time: 1e99}, running: true, slots: 5, you: 1e9, players: 'nobody'}, {rules: null, you: -1}, {beacon: {}}, {switch: true},
    // Claims a real room could make: only the guests still playing with the host protect it from these.
    {beacon: [1, 9, 2]}, {taken: true}, {follow: true}];
  for (let n = 0; n < 5; n++) { for (const j of junk) await data.send(j).catch(() => {}); for (const m of words) await talk.send(m).catch(() => {}); await new Promise(r => setTimeout(r, 400)); }
  return peers.size;
})()`;

const scenarios = {
  async lobby() {
    const {c, all} = await room(['h', 'a', 'b', 'c']), [h, a, b, d] = all;
    await seated(h, 0); await seated(a, 6); await seated(b, 1); await seated(d, 7);
    await a.click('team'); await seated(a, 2);
    await a.click('team'); await seated(a, 6);
    await h.click('team'); await seated(h, 8);
    await h.click('team'); await seated(h, 0);
    await a.click('leave'); await d.click('leave');
    await h.until('game.info().roster.length === 1', 'two to leave');
    await a.go(`/?room=${c}`); await seated(a, 6);
    noErrors([h, a, b]);
  },
  async match() {
    const {c, all} = await room(['h', 'a', 'b']), [h, a, b] = all;
    await start(all); await inStep(h, [a, b]);
    const late = await Browser.get('c'); await late.go(`/?room=${c}`); await playing(late);
    assert.equal((await late.info()).my, 7);
    await inStep(h, [a, b, late]);
    const seat = (await a.info()).my;
    await a.click('team'); await h.click('team'); await sleep(2000);
    assert.equal((await a.info()).my, seat, 'no team switch mid-match');
    assert.equal((await h.info()).my, 0);
    // A reload is a leave and a join.
    await a.go(`/?room=${c}`); await playing(a);
    await h.until('game.info().roster.length === 3', 'the reloaded guest only once');
    await inStep(h, [a, b, late]);
    noErrors([h, a, b, late]);
  },
  async full() {
    const {c, all} = await room(['h', 'a', 'b', 'c'], {size: 2}), [h, a] = all;
    await start(all);
    const e = await Browser.get('e'); await e.go(`/?room=${c}`);
    await e.until(`/That room is full/.test(document.getElementById('load').textContent)`, 'to be told the room is full', 90000);
    assert.equal((await h.info()).roster.length, 3);
    await a.click('leave'); await playing(e);
    await inStep(h, [e, all[2], all[3]]);
    noErrors([h, e, all[2], all[3]]);
  },
  async hostCloses() {
    const {c, all} = await room(['h', 'a', 'b', 'c']), [h, a, b, d] = all;
    await start(all); await inStep(h, [a, b, d]);
    await h.close();
    // Seat 1 (b) is the lowest left.
    await b.until('game.info().hosting', 'the heir to take over', 90000);
    await sleep(3000);
    await inStep(b, [a, d]);
    assert.equal((await hosts([a, b, d])).length, 1);
    // A newcomer finds the new host.
    const late = await Browser.get('e'); await late.go(`/?room=${c}`); await playing(late);
    await inStep(b, [a, d, late]);
    // And the new host leaving by the button hands on again.
    await b.click('quit');
    await until1([a, d, late], 'a second takeover');
    await sleep(3000);
    const [next] = await hosts([a, d, late]);
    await inStep(next, [a, d, late].filter(x => x !== next));
    noErrors([a, d, late]);
  },
  async hostReloads() {
    const {all} = await room(['h', 'a', 'b']), [h, a, b] = all;
    await start(all); await inStep(h, [a, b]);
    await h.eval('location.reload()');
    await until1([a, b], 'someone to take over');
    await h.until('window.game && game.info().playing && !game.info().hosting', 'the old host to come back as a guest', 180000);
    await sleep(3000);
    const now = await hosts(all);
    assert.equal(now.length, 1);
    await inStep(now[0], all.filter(x => x !== now[0]));
  },
  async hostFreezes() {
    const {all} = await room(['h', 'a', 'b']), [h, a, b] = all;
    await start(all); await inStep(h, [a, b]);
    await h.eval('window.__same = 1');
    // The whole page stops: no ticks, no beacons.
    const frozen = h.eval('(() => { const end = Date.now() + 18000; while (Date.now() < end); })()');
    await until1([a, b], 'a takeover while the host is frozen', 30000);
    await frozen;
    await h.until('window.game && !window.__same && game.info().playing && !game.info().hosting', 'the thawed host to step down and rejoin', 180000);
    await sleep(3000);
    const now = await hosts(all);
    assert.equal(now.length, 1);
    await inStep(now[0], all.filter(x => x !== now[0]));
  },
  async guestFreezes() {
    const {all} = await room(['h', 'a', 'b']), [h, a, b] = all;
    await start(all); await inStep(h, [a, b]);
    await h.eval('window.__same = 1'); await a.eval('window.__same = 1');
    // The heir sleeps past the silence limit. The host was there all along, so it must stay the host.
    await a.eval('(() => { const end = Date.now() + 15000; while (Date.now() < end); })()');
    await sleep(12000);
    assert(await h.eval('window.__same === 1'), 'the host was reloaded by a guest that had slept');
    assert(await a.eval('window.__same === 1'), 'the guest that slept was thrown back to the start');
    assert.deepEqual((await hosts(all)).map(x => x.name), ['h']);
    await inStep(h, [a, b]);
  },
  async dropped() {
    const {all} = await room(['h', 'a', 'b']), [h, a, b] = all;
    await start(all); await inStep(h, [a, b]);
    await h.eval('window.__same = 1');
    // One guest's network goes away for a while: it hears nothing, takes itself for the heir, then returns.
    await b.eval('window.__cut = true');
    await b.until('game.info().hosting', 'the cut off guest to believe the host left', 60000);
    await sleep(3000);
    await b.eval('window.__cut = false');
    // It must end up back with the others as a guest, without taking the room from them.
    await b.until('window.game && game.info().playing && !game.info().hosting && window.__ticks.size > 0', 'the dropped guest to come back', 120000);
    await sleep(3000);
    assert(await h.eval('window.__same === 1'), 'the dropped guest made the host reload');
    assert.deepEqual((await hosts(all)).map(x => x.name), ['h']);
    await inStep(h, [a, b]);
  },
  async twoHosts() {
    const c = code(), h = await Browser.get('h'), a = await Browser.get('a');
    await h.go(`/?room=${c}&host=1`); await a.go(`/?room=${c}&host=1`);
    const end = Date.now() + 120000;
    let now = [];
    // One of the two reloads once they hear each other.
    for (let same = 0; same < 10; same = now.length === 1 ? same + 1 : 0) {
      assert(Date.now() < end, `still ${now.length} hosts`);
      await sleep(1000);
      now = await hosts([h, a]).catch(() => []);
    }
    const other = now[0] === h ? a : h;
    await other.until(`/You/.test(document.getElementById('roster').textContent)`, 'the other to be a guest', 90000);
    await now[0].click('go'); await playing(other);
    await inStep(now[0], [other]);
  },
  async hostilePeer() {
    const {c, all} = await room(['h', 'a']), [h, a] = all;
    await start(all); await h.eval('window.__same = 1');
    const x = await intruder(c);
    await x.until('peers.size >= 2', 'the intruder to meet both', 90000);
    assert(await x.eval(ATTACK) >= 2);
    await sleep(3000);
    assert(await h.eval('window.__same === 1'), 'the intruder reloaded the host');
    assert.deepEqual((await hosts(all)).map(b => b.name), ['h']);
    await inStep(h, [a]);
    const s = await h.eval('game.state().every(Number.isFinite)');
    assert(s, 'the host state holds a non-finite number');
    // The intruder's thrown-away messages may log in the library; the game itself must not throw.
    console.log('  page errors under attack:', JSON.stringify([...new Set([...h.errors, ...a.errors])]).slice(0, 600));
    // Then the host goes: takeover must still work after all that.
    await h.close(); await a.until('game.info().hosting', 'takeover after the attack', 90000);
    await x.close();
  },
  async hostileHost() {
    const c = code(), x = await intruder(c), a = await Browser.get('a');
    await x.eval(`window.greet = peer => {
      talk.send({rules: {mode: 'x', size: 1e99, time: -5}, running: true, slots: 'no', you: 1e9, players: {}}, {target: peer});
      talk.send({rules: {}, running: true, slots: [null, {}], you: 'six', players: [null, 5, [1, 2], [peer, 6]]}, {target: peer});
      const send = m => data.send(new Uint8Array(new Float32Array(m).buffer), {target: peer});
      const N = 4076 + 97 * 97, snap = fill => [3, 0, 6, 65, ...Array(N).fill(fill)];
      send(snap(NaN)); send(snap(1e30)); const bad = snap(0); bad[4 + 5] = 5000; bad[4 + 19] = 1; send(bad);
      send([2, 1, NaN, 0]); send([3, 0, 1e9, 65]);
      talk.send({rules: {}, running: false, slots: [0, 6], you: 6, players: [[peer, 6]]}, {target: peer});
    }`);
    await a.go(`/?room=${c}`);
    await a.until(`/You|Blue/.test(document.getElementById('roster').textContent)`, 'the guest to hear the fake host', 90000);
    await sleep(5000);
    assert.equal((await a.info()).playing, false, 'an impossible snapshot started a match');
    noErrors([a]);
    // The host goes: the guest becomes host with whatever it was told, and can still start a match.
    await x.close(); await a.until('game.info().hosting', 'takeover from the fake host', 90000);
    await a.click('go'); await playing(a); await sleep(3000);
    assert(await a.eval('game.state().every(Number.isFinite) && game.state()[0] > 60'));
    noErrors([a]);
  },
  async long() {
    const minutes = +(process.env.MINUTES ?? 6);
    const {all} = await room(['h', 'a', 'b', 'c']), [h, ...guests] = all;
    // Four-minute matches: the run covers a round ending and the next one starting.
    await start(all);
    for (let i = 0; i < minutes * 2; i++) {
      await inStep(h, guests, 30);
      console.log(`  ${(i + 1) / 2} min in step, host at match tick ${await h.eval('game.state()[0]')}`);
    }
    noErrors(all);
  },
};
async function until1(all, what, ms = 90000) {
  const end = Date.now() + ms;
  while (!(await hosts(all).catch(() => [])).length) { assert(Date.now() < end, `timed out waiting for ${what}`); await sleep(500); }
}

server.listen(PORT, '127.0.0.1');
const wanted = process.argv.slice(2), failed = [];
for (const [name, run] of Object.entries(scenarios)) {
  if (wanted.length && !wanted.includes(name)) continue;
  const began = Date.now();
  try { await run(); console.log(`ok   ${name} (${(Date.now() - began) / 1000 | 0}s)`); }
  catch (e) { failed.push(name); console.log(`FAIL ${name}: ${e.message}`); }
  // Every scenario starts from closed pages, so nothing from the last room lingers.
  for (const b of [...Browser.all.values()]) await b.close();
}
server.close();
console.log(failed.length ? `failed: ${failed.join(' ')}` : 'all passed');
process.exit(failed.length ? 1 : 0);
