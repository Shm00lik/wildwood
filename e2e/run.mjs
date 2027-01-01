// End-to-end tests of the built game in real Edge and Chrome:  node e2e/run.mjs
// Needs internet (scenery comes from CDNs) and, for the build check, blood.cmd in a parent folder.
// E2E_BROWSER=edge|chrome|both (both), E2E_SOAK_MIN=minutes (3), E2E_OUT=screenshot folder.
// One part only:  node --test-name-pattern=audio e2e/run.mjs
import {after, before, describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {OUT, ROOT, launch, serve, sleep, until} from './browser.mjs';

const which = process.env.E2E_BROWSER ?? 'both';
const NAMES = which === 'both' ? ['edge', 'chrome'] : [which];
const SOAK_MIN = +(process.env.E2E_SOAK_MIN ?? 3);
const MODES = ['Team Deathmatch', 'Moving Zone', 'Battle Royale', 'Free For All'];

const upward = name => {
  for (let dir = ROOT; ; dir = dirname(dir)) {
    if (existsSync(join(dir, name))) return join(dir, name);
    if (dirname(dir) === dir) return null;
  }
};

describe('build', () => {
  it('index.html is what a fresh build of these sources makes', () => {
    const blood = upward('blood.cmd');
    assert.ok(blood, 'blood.cmd not found above the game folder');
    const dir = mkdtempSync(join(tmpdir(), 'wildwood-build-'));
    for (const d of ['tools', 'assets']) mkdirSync(join(dir, d));
    const files = [...readdirSync(ROOT).filter(f => f.endsWith('.blood') || ['package.lock', 'template.html', 'net.js'].includes(f)),
      'tools/build.blood', 'tools/package.blood', 'assets/soldier.glb'];
    for (const f of files) copyFileSync(join(ROOT, f), join(dir, f));
    const env = {...process.env, BLOOD_WASM_LD: process.env.BLOOD_WASM_LD ?? upward('.tools/llvm/bin/wasm-ld.exe') ?? ''};
    for (const args of [['build', '.', '--target', 'wasm32-unknown-unknown', '--emit', 'cdylib', '-o', 'shooter.wasm'], ['run', 'tools/build.blood']]) {
      const r = spawnSync('cmd.exe', ['/c', blood, ...args], {cwd: dir, env, encoding: 'utf8', input: '', timeout: 250000});
      assert.equal(r.status, 0, `blood ${args[0]} failed:\n${r.stdout}${r.stderr}`);
    }
    const same = readFileSync(join(dir, 'index.html')).equals(readFileSync(join(ROOT, 'index.html')));
    rmSync(dir, {recursive: true, force: true});
    assert.ok(same, 'index.html is stale: rebuild it (see README)');
  });
});

// Runs in the page before the game. Headless browsers have no pointer lock or controller, so those two are
// stood in for; keys, mouse buttons and mouse movement are real input events.
function pageHelpers() {
  let locked = null;
  Object.defineProperty(Document.prototype, 'pointerLockElement', {get: () => locked});
  const changed = () => queueMicrotask(() => document.dispatchEvent(new Event('pointerlockchange')));
  Element.prototype.requestPointerLock = function () { locked = this; changed(); return Promise.resolve(); };
  Document.prototype.exitPointerLock = () => { if (locked) { locked = null; changed(); } };

  let pad = null;
  navigator.getGamepads = () => [pad];

  // A copy of everything that reaches the speakers, and a note of every one-off sound.
  let tap = null, audio = null;
  const sounds = [], connect = AudioNode.prototype.connect, start = AudioBufferSourceNode.prototype.start;
  AudioNode.prototype.connect = function (to, ...rest) {
    if (to instanceof AudioDestinationNode) {
      audio = to.context;
      tap ??= Object.assign(audio.createAnalyser(), {fftSize: 2048});
      connect.call(this, tap);
    }
    return connect.call(this, to, ...rest);
  };
  AudioBufferSourceNode.prototype.start = function (...a) { if (!this.loop) sounds.push({at: performance.now(), length: a[2]}); return start.apply(this, a); };

  const U = i => 32 + i * 32;
  const T = window.__t = {
    sounds,
    get audioState() { return audio?.state; },
    pad(on) { pad = on ? {axes: [0, 0, 0, 0], buttons: Array.from({length: 17}, () => ({pressed: false}))} : null; },
    button(i, down) { pad.buttons[i].pressed = down; },
    stick(i, value) { pad.axes[i] = value; },
    // Loudness at the speakers over `ms`: the highest sample and the average power.
    async listen(ms) {
      const buf = new Float32Array(2048);
      let peak = 0, sum = 0, n = 0;
      for (const end = performance.now() + ms; performance.now() < end;) {
        await new Promise(r => setTimeout(r, 20));
        if (!tap) continue;
        tap.getFloatTimeDomainData(buf);
        for (const v of buf) { peak = Math.max(peak, Math.abs(v)); sum += v * v; n++; }
      }
      return {peak, rms: Math.sqrt(sum / (n || 1))};
    },
    me: () => U(game.info().my),
    unit(k) { return game.state()[T.me() + k]; },
    // No bots, no trunks, no way to die: nothing moves or makes a sound unless the test does it.
    quiet() {
      const calm = () => {
        const s = game.state(), my = game.info().my;
        for (let i = 0; i < 12; i++) if (i !== my) { s[U(i) + 5] = 0; s[U(i) + 12] = 1e9; }
        s[5] = 0; s[U(my) + 5] = 100;
      };
      calm(); clearInterval(T.calm); T.calm = setInterval(calm, 100);
    },
    // Back to the main menu through the game's own buttons.
    menu() {
      clearInterval(T.calm); window.frozen = false;
      T.pad(false);
      if (!game.info().playing) return;
      if (!game.info().paused) dispatchEvent(new KeyboardEvent('keydown', {code: 'Escape'}));
      dispatchEvent(new KeyboardEvent('keyup', {code: 'Escape'}));
      document.getElementById('quit').click();
    },
    // What the canvas shows right now: how varied it is. Blank or black frames score near zero.
    pixels() {
      game.draw();
      const c = document.createElement('canvas'); c.width = 96; c.height = 54;
      const g = c.getContext('2d', {willReadFrequently: true}); g.drawImage(game.R.domElement, 0, 0, 96, 54);
      const d = g.getImageData(0, 0, 96, 54).data, colours = new Set(), lum = [];
      for (let i = 0; i < d.length; i += 4) { colours.add(d[i] >> 3 << 10 | d[i + 1] >> 3 << 5 | d[i + 2] >> 3); lum.push(0.3 * d[i] + 0.6 * d[i + 1] + 0.1 * d[i + 2]); }
      const mean = lum.reduce((a, b) => a + b) / lum.length;
      return {colours: colours.size, spread: Math.sqrt(lum.reduce((a, b) => a + (b - mean) ** 2, 0) / lum.length), mean};
    },
    advance(ticks, every = 0) {
      for (let i = 1; i <= ticks; i++) { game.tick(); if (every && i % every === 0) game.draw(); }
    },
    // Anything that can never be true of a healthy match.
    wrong() {
      const s = game.state(), bad = [];
      for (let i = 0; i < 4076; i++) if (!Number.isFinite(s[i])) { bad.push(`s[${i}] = ${s[i]}`); break; }
      for (let i = 0; i < 12; i++) {
        const u = U(i);
        if (i % 6 >= s[19]) continue;
        if (s[u + 5] < 0 || s[u + 5] > 100) bad.push(`soldier ${i} health ${s[u + 5]}`);
        if (Math.abs(s[u]) > 46.001 || Math.abs(s[u + 2]) > 46.001) bad.push(`soldier ${i} off the map at ${s[u]}, ${s[u + 2]}`);
        if (s[u + 8] < 0 || s[u + 8] > 5 || s[u + 9] < 0 || s[u + 9] > 12 || s[u + 24] < 0 || s[u + 24] > 2) bad.push(`soldier ${i} ammo ${s[u + 8]}/${s[u + 9]}/${s[u + 24]}`);
      }
      return bad;
    },
    // Plays one whole match as fast as the machine goes, drawing now and then, through the rematch after it.
    match(mode, size, time, watch) {
      window.frozen = true;
      Object.assign(game.rules, {mode, size, time});
      game.start(watch);
      const limit = time && mode !== 2 ? time * 3600 : mode === 2 ? 20000 : 54000, bad = [];
      let ticks = 0, score = [0, 0], kills = 0;
      const text = id => document.getElementById(id).textContent;
      while (ticks < limit + 5 && !(game.state()[6] > 0) && !bad.length) {
        game.tick(); ticks++;
        const s = game.state();
        if (ticks % 120 === 0) {
          bad.push(...T.wrong());
          if (s[3] < score[0] || s[4] < score[1]) bad.push(`a score went down at tick ${ticks}`);
          score = [s[3], s[4]];
        }
        if (ticks % 900 === 0) game.draw();
      }
      const s = game.state();
      for (let i = 0; i < 12; i++) kills += s[U(i) + 21];
      const over = s[6] > 0;
      game.draw(); game.draw();
      const end = {over, ticks, kills, blue: s[3], red: s[4], alive: s[21], winner: s[22], banner: text('banner'), top: text('top'),
        board: !document.getElementById('board').hidden, rows: document.getElementById('board').rows.length,
        scores: [...Array(12).keys()].filter(i => i % 6 < size).map(i => [i, s[U(i) + 20], s[U(i) + 21]])};
      if (over) {
        T.advance(490);
        const n = game.state();
        game.draw();
        end.rematch = {over: n[6], tick: n[0], blue: n[3], red: n[4], size: n[19], mode: n[15], limit: n[2], banner: text('banner'),
          kills: [...Array(12).keys()].reduce((a, i) => a + n[U(i) + 20] + n[U(i) + 21], 0)};
        bad.push(...T.wrong());
      }
      end.bad = bad;
      return end;
    },
  };
}

// The banner a finished match must show, from its final scores.
function result(mode, m) {
  if (mode < 2) return m.blue > m.red ? 'BLUE WINS' : m.red > m.blue ? 'RED WINS' : 'DRAW';
  if (mode === 2 && m.winner < 0) return 'DRAW';
  const winner = mode === 2 ? m.winner : [...m.scores].sort((a, b) => b[1] - a[1] || a[2] - b[2])[0][0];
  return `PLAYER ${winner + 1} WINS`;
}

// The only known console error; 'the console is clean' below keeps it visible.
const real = errors => errors.filter(e => !e.includes('/favicon.ico'));

let port = 9301, server;
before(async () => { server = await serve(8781); });
after(() => server.close());

for (const name of NAMES) describe(name, () => {
  let b;
  const debugPort = port++;
  const ev = x => b.eval(x);
  const text = id => b.call(i => document.getElementById(i).textContent, id);
  const shown = id => b.call(i => { const e = document.getElementById(i); return !!e.offsetParent || getComputedStyle(e).position === 'fixed' && getComputedStyle(e).display !== 'none'; }, id);
  const info = () => ev('game.info()');
  const unit = k => ev(`__t.unit(${k})`);
  const reload = async (url = server.url) => { await b.goto(url); await b.ready(); };
  const menu = async () => {
    await ev('__t.menu()');
    if (await ev('location.search')) await reload();
    await until(() => shown('play'), 'the main menu', 10000);
  };
  const play = async () => { await menu(); await b.click('#play'); await until(async () => (await info()).playing, 'a match', 5000); };
  const label = async (id, want) => assert.equal(await text(id), want);
  // A test that also fails if the page logged an error while it ran.
  const test = (title, fn, options) => it(title, {timeout: 900000, ...options}, async t => {
    const seen = b.errors.length;
    await fn(t);
    assert.deepEqual(real(b.errors.slice(seen)), [], 'console errors');
  });

  before(async () => {
    b = await launch(name, debugPort, {init: `(${pageHelpers})()`});
    await reload();
    await ev('localStorage.clear()');
    await reload();
  }, {timeout: 400000});
  after(() => b?.close());

  describe('loading', () => {
    test('the menu comes up on the graphics card and draws the forest behind it', async t => {
      assert.ok(await shown('play'));
      await label('load', 'Pick a mode');
      t.diagnostic(await ev(`(() => { const g = game.R.getContext(), e = g.getExtension('WEBGL_debug_renderer_info'); return e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown renderer'; })()`));
      const p = await ev('__t.pixels()');
      assert.ok(p.colours > 60 && p.spread > 12, `the scene looks blank: ${JSON.stringify(p)}`);
      await b.screenshot('menu');
    });
    test('the link preview picture exists and is the size the page says', async () => {
      const meta = await ev(`Object.fromEntries([...document.querySelectorAll('meta[property^="og:"]')].map(m => [m.getAttribute('property'), m.content]))`);
      const jpg = readFileSync(join(ROOT, new URL(meta['og:image']).pathname.replace('/wildwood/', '')));
      let at = 2;
      while (jpg[at + 1] < 0xc0 || jpg[at + 1] > 0xc2) at += 2 + jpg.readUInt16BE(at + 2);
      assert.deepEqual([jpg.readUInt16BE(at + 7), jpg.readUInt16BE(at + 5)], [+meta['og:image:width'], +meta['og:image:height']]);
      assert.ok(jpg.length < 300_000, `WhatsApp skips large previews: ${jpg.length} bytes`);
    });
    it('the console is clean, favicon included', {todo: 'template.html has no icon link, so every visit asks for /favicon.ico and gets a 404'}, () => {
      assert.deepEqual(b.errors.filter(e => e.includes('favicon')), []);
    });
  });

  describe('menu buttons', () => {
    test('mode, size and time step through every choice and wrap', async () => {
      await menu();
      for (const [i, mode] of MODES.entries()) {
        await label('mode', `Mode: ${mode}`);
        assert.equal(await ev('game.rules.mode'), i);
        await label('size', i < 2 ? 'Teams: 4 v 4' : 'Soldiers: 8');
        if (i === 2) await label('time', 'Last one standing');
        else await label('time', 'Time: 4 min');
        await b.click('#mode');
      }
      await label('mode', 'Mode: Team Deathmatch');
      for (const size of [5, 6, 2, 3, 4]) { await b.click('#size'); await label('size', `Teams: ${size} v ${size}`); }
      for (const time of ['8 min', '12 min', 'endless', '4 min']) { await b.click('#time'); await label('time', `Time: ${time}`); }
    });
    test('the chosen rules reach the match', async () => {
      await menu();
      for (const id of ['mode', 'size', 'time']) await b.click(`#${id}`);
      await b.click('#play');
      assert.deepEqual(await ev('[game.state()[15], game.state()[19], game.state()[2]]'), [1, 5, 8 * 3600]);
      await ev('__t.menu(); Object.assign(game.rules, {mode: 0, size: 4, time: 4})');
    });
    test('graphics cycles Auto, High, Medium, Low, takes effect and survives a reload', async () => {
      await menu();
      await label('quality', 'Graphics: Auto');
      const look = () => ev('[game.R.getPixelRatio(), game.composer.passes[1].enabled, game.composer.passes[2].enabled]');
      for (const [level, want] of [['High', [1, true, true]], ['Medium', [1, false, true]], ['Low', [0.75, false, false]]]) {
        await b.click('#quality'); await label('quality', `Graphics: ${level}`);
        assert.deepEqual(await look(), want, level);
        const p = await ev('__t.pixels()');
        assert.ok(p.colours > 60 && p.spread > 12, `${level} looks blank: ${JSON.stringify(p)}`);
      }
      await reload();
      await label('quality', 'Graphics: Low');
      assert.deepEqual(await look(), [0.75, false, false]);
      await b.click('#quality'); await label('quality', 'Graphics: Auto');
    });
    test('a nonsense saved graphics level does not break the menu', async () => {
      await ev(`localStorage.setItem('wildwood-graphics', 'Ultra')`);
      await reload();
      assert.ok(await shown('play'));
      await b.click('#quality');
      await label('quality', 'Graphics: Auto');
    });
    test('a short room code is refused with a message', async () => {
      await menu();
      await b.click('#code');
      for (const k of ['KeyA', 'KeyB']) await b.press(k);
      await b.click('#joinb');
      await label('load', 'A room code has 5 letters or numbers');
      assert.equal(await ev('location.search'), '');
      await reload();
    });
    test('the menu works from the keyboard alone', async () => {
      await menu();
      for (let i = 0; i < 20 && await ev('document.activeElement.id') !== 'mode'; i++) await b.press('Tab');
      assert.equal(await ev('document.activeElement.id'), 'mode');
      await b.press('Enter');
      await label('mode', 'Mode: Moving Zone');
      await ev('game.rules.mode = 0');
      await reload();
    });
    test('Play starts your own match, Watch bots starts one without you', async () => {
      await play();
      assert.equal((await info()).paused, false);
      assert.equal(await ev('document.getElementById("menu").style.display'), 'none');
      assert.ok(await shown('hp') && await shown('ammo') && await shown('map'));
      await menu();
      await b.click('#watch');
      await until(async () => (await info()).playing, 'the watched match', 5000);
      await sleep(500);
      assert.ok(!await shown('hp') && !await shown('ammo') && !await shown('cross'), 'a spectator has no health or ammo');
      assert.match(await text('top'), /BLUE \d+ .*RED \d+/);
      await b.press('Escape');
      assert.ok((await info()).paused);
      const tick = await ev('game.state()[0]');
      await sleep(400);
      assert.ok(await ev('game.state()[0]') > tick, 'the watched match goes on behind the menu');
      await b.click('#resume');
      assert.equal((await info()).paused, false);
      await b.press('Escape'); await b.click('#quit');
      assert.equal((await info()).playing, false);
    });
  });

  describe('lobby buttons (needs internet)', () => {
    test('Host shows a room, Copy, Switch team, Start, Resume and Quit all work', async () => {
      await menu();
      await b.send('Browser.grantPermissions', {permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']});
      await b.click('#hostb');
      await until(() => ev('!!window.game && /room=/.test(location.search) && !document.getElementById("lobby").hidden').catch(() => false), 'the lobby', 120000);
      await until(async () => await text('load') === 'Share the code or the link, then start', 'the room to open', 60000);
      const code = await text('roomcode');
      assert.match(code, /^[A-Z2-9]{5}$/);
      assert.equal(await ev('location.search'), `?room=${code}`, 'reloading must not make a second host');
      for (const id of ['mode', 'size', 'time', 'copy', 'team', 'go', 'leave']) assert.ok(await shown(id), id);
      await b.click('#copy');
      await until(async () => await text('load') === 'Link copied', 'the copy confirmation', 5000);
      const before = await text('roster');
      await b.click('#team');
      assert.notEqual(await text('roster'), before, 'switching team moves you in the list');
      await b.click('#go');
      await until(async () => (await info()).playing, 'the hosted match', 5000);
      assert.equal(await ev('game.state()[32 + game.info().my * 32 + 6]'), 1, 'on the team you switched to');
      await b.press('Escape');
      assert.ok((await info()).paused);
      const tick = await ev('game.state()[0]');
      await sleep(400);
      assert.ok(await ev('game.state()[0]') > tick, 'an online match never pauses');
      await b.click('#resume');
      assert.equal((await info()).paused, false);
      await b.press('Escape'); await b.click('#quit');
      await until(() => ev('!!window.game && !location.search && !document.getElementById("home").hidden').catch(() => false), 'home again', 120000);
    });
    test('joining a room nobody hosts says so, and Leave goes home', async () => {
      await menu();
      await b.click('#code');
      for (const k of ['KeyQ', 'KeyZ', 'KeyX', 'KeyJ', 'KeyV']) await b.press(k);
      await b.press('Enter');
      await until(() => ev('!!window.game && location.search === "?room=QZXJV"').catch(() => false), 'the room page', 120000);
      await until(async () => await text('load') === 'No host found with that code yet. Still looking...', 'the give-up message', 60000, 500);
      for (const id of ['play', 'go', 'mode']) assert.ok(!await shown(id), `a guest must not see ${id}`);
      await b.click('#leave');
      await until(() => ev('!!window.game && !location.search').catch(() => false), 'home again', 120000);
    });
  });

  describe('keyboard and mouse', () => {
    before(async () => { await play(); await ev('__t.quiet()'); });
    const settle = () => sleep(250);
    const held = async (code, probe, ms = 350) => { await b.key(code, true); await sleep(ms); const got = await probe(); await b.key(code, false); await settle(); return got; };
    const at = () => ev('[__t.unit(0), __t.unit(2), __t.unit(3)]');
    // How far W/A/S/D took you, along where you face and to its right.
    const moved = async code => {
      await ev('(() => { const s = game.state(), u = __t.me(); s[u] = 0; s[u + 2] = 20; })()');
      await sleep(150);
      const [x0, z0, yaw] = await at();
      await b.hold(code, 400); await settle();
      const [x, z] = await at(), dx = x - x0, dz = z - z0;
      return {ahead: -dx * Math.sin(yaw) - dz * Math.cos(yaw), right: dx * Math.cos(yaw) - dz * Math.sin(yaw)};
    };
    test('W, S, A and D move the way they say', async () => {
      const w = await moved('KeyW'), s = await moved('KeyS'), a = await moved('KeyA'), d = await moved('KeyD');
      assert.ok(w.ahead > 0.5 && s.ahead < -0.5 && a.right < -0.5 && d.right > 0.5, JSON.stringify({w, s, a, d}));
    });
    test('Shift sprints, C crouches, C while sprinting slides, Space jumps', async () => {
      const walk = await held('KeyW', () => unit(19));
      await b.key('ShiftLeft', true);
      const run = await held('KeyW', () => unit(19));
      assert.ok(run > walk * 1.2, `sprint ${run} vs walk ${walk}`);
      await b.key('KeyW', true); await sleep(300);
      assert.equal(await held('KeyC', () => unit(18), 100), 2, 'slide');
      await b.key('KeyW', false); await b.key('ShiftLeft', false); await sleep(900);
      assert.equal(await held('KeyC', () => unit(18)), 1, 'crouch');
      assert.equal(await unit(18), 0, 'stands up again');
      const ground = await unit(1);
      await b.key('Space', true); await sleep(200);
      const up = await unit(1);
      await b.key('Space', false); await sleep(700);
      assert.ok(up > ground + 0.5, `jumped ${up - ground}`);
    });
    test('the mouse and the arrow keys turn, and aiming slows the mouse', async () => {
      const yaw = () => unit(3), drag = async () => {
        await b.mouse('mouseMoved', 600, 400); await sleep(100);
        const from = await yaw();
        await b.mouse('mouseMoved', 700, 400); await sleep(200);
        return from - await yaw();
      };
      const free = await drag();
      assert.ok(Math.abs(free - 0.22) < 0.01, `100 px turned ${free} rad`);
      await b.mouse('mousePressed', 700, 400, 'right', 2); await sleep(300);
      assert.ok(await ev('game.cam.fov') < 60, 'aiming zooms');
      const aimed = await drag();
      await b.mouse('mouseReleased', 700, 400, 'right'); await sleep(500);
      assert.ok(Math.abs(aimed - 0.09) < 0.01, `100 px turned ${aimed} rad while aiming`);
      assert.ok(await ev('game.cam.fov') > 70, 'letting go zooms out');
      const left = await yaw();
      await b.hold('ArrowLeft', 200); await settle();
      assert.ok(await yaw() > left + 0.1);
      await b.mouse('mouseMoved', 700, 900); await b.mouse('mouseMoved', 700, 4000); await sleep(200);
      assert.ok(Math.abs(await unit(4)) <= 1.41, 'you cannot look past straight down');
      await b.mouse('mouseMoved', 700, 3340); await sleep(200);
    });
    test('the left button and Enter shoot, R reloads', async () => {
      await sleep(1000);
      const ammo = await unit(8);
      await b.mouse('mousePressed', 640, 360, 'left', 1); await sleep(150); await b.mouse('mouseReleased', 640, 360, 'left');
      await sleep(1100);
      assert.equal(await unit(8), ammo - 1, 'one click, one round');
      await b.hold('Enter', 150); await sleep(1100);
      assert.equal(await unit(8), ammo - 2);
      await b.press('KeyR'); await sleep(50);
      await b.hold('KeyR', 100); await sleep(100);
      await label('ammo', 'RELOADING  ·  G 2');
      await until(async () => await unit(8) === 5, 'the reload', 5000);
    });
    test('Q swaps to the pistol and back, G throws a grenade', async () => {
      await b.hold('KeyQ', 100); await settle();
      assert.equal(await unit(7), 1);
      assert.match(await text('ammo'), /^PISTOL 12 \/ 12/);
      await b.hold('KeyQ', 100); await settle();
      assert.equal(await unit(7), 0);
      await b.hold('KeyG', 100); await settle();
      assert.equal(await unit(24), 1);
      assert.match(await text('ammo'), /G 1$/);
    });
    test('Tab holds up the scores', async () => {
      await b.key('Tab', true); await sleep(250);
      assert.ok(await shown('board'));
      assert.equal(await ev('document.getElementById("board").rows.length'), 9, 'a header and eight soldiers');
      await b.key('Tab', false); await sleep(250);
      assert.ok(!await shown('board'));
    });
    test('losing the window lets go of everything; right click opens no menu', async () => {
      await b.key('KeyW', true); await sleep(200);
      await ev('dispatchEvent(new Event("blur"))'); await sleep(300);
      assert.ok(await unit(19) < 0.01, 'still walking after the window lost focus'); // 0.0006 is the rules' rounding
      await b.key('KeyW', false);
      await ev('addEventListener("contextmenu", e => window.__context = e.defaultPrevented, {once: true})');
      await b.mouse('mousePressed', 640, 360, 'right', 2); await b.mouse('mouseReleased', 640, 360, 'right');
      assert.equal(await ev('window.__context'), true);
    });
    test('Esc pauses and freezes the match; Resume carries on', async () => {
      await b.press('Escape'); await sleep(100);
      assert.ok((await info()).paused);
      assert.ok(await shown('resume') && await shown('quit'));
      await label('load', 'Paused');
      const frozen = await ev('game.state()[0]');
      await b.key('KeyW', true); await sleep(500); await b.key('KeyW', false);
      assert.equal(await ev('game.state()[0]'), frozen);
      await b.screenshot('paused');
      await b.click('#resume'); await sleep(300);
      assert.ok(await ev('game.state()[0]') > frozen);
    });
    test('losing the mouse capture also pauses, and clicking the view takes it back', async () => {
      await ev('document.exitPointerLock()'); await sleep(100);
      assert.ok((await info()).paused);
      await b.click('#resume'); await sleep(100);
      assert.equal(await ev('!!document.pointerLockElement && !game.info().paused'), true);
    });
    test('Quit and Play again gives a brand new match', async () => {
      await ev('game.state()[3] = 7');
      await ev('__t.menu()');
      assert.equal((await info()).playing, false);
      await b.click('#play'); await sleep(300);
      const s = await ev('[game.state()[0] < 120, game.state()[3], game.state()[4], __t.unit(5), __t.unit(8), __t.unit(20), __t.unit(21), __t.unit(24)]');
      assert.deepEqual(s, [true, 0, 0, 100, 5, 0, 0, 2]);
      assert.equal(await text('feed'), '');
      await menu();
    });
  });

  describe('controller (stubbed navigator.getGamepads)', () => {
    const tapPad = async i => { await ev(`__t.button(${i}, true)`); await sleep(120); await ev(`__t.button(${i}, false)`); await sleep(120); };
    const holdPad = async (i, probe, ms = 350) => { await ev(`__t.button(${i}, true)`); await sleep(ms); const got = await probe(); await ev(`__t.button(${i}, false)`); await sleep(200); return got; };
    const focused = () => ev('document.activeElement.id');
    const walkTo = async id => { for (let i = 0; i < 15 && await focused() !== id; i++) await tapPad(13); assert.equal(await focused(), id); };
    test('d-pad and A work the menus; A alone starts a match', async () => {
      await menu(); await ev('__t.pad(true)');
      await tapPad(13); assert.equal(await focused(), 'mode');
      await tapPad(15); assert.equal(await focused(), 'size');
      await tapPad(12); assert.equal(await focused(), 'mode');
      await tapPad(14); assert.equal(await focused(), 'quality', 'wraps round the end');
      await walkTo('mode');
      await tapPad(0); await label('mode', 'Mode: Moving Zone');
      await ev('game.rules.mode = 0');
      await reload(); await ev('__t.pad(true)');
      await tapPad(0);
      assert.ok((await info()).playing);
    });
    test('sticks move and turn, with a dead zone', async () => {
      if (!(await info()).playing) { await play(); await ev('__t.pad(true)'); }
      await ev('__t.quiet()'); await sleep(200);
      const yaw = await unit(3);
      await ev('__t.stick(2, 0.1); __t.stick(1, -0.1)'); await sleep(300);
      assert.ok(await unit(3) === yaw && await unit(19) < 0.01, 'stick drift moves nothing');
      await ev('__t.stick(2, 1)'); await sleep(300);
      await ev('__t.stick(2, 0); __t.stick(1, -1)'); await sleep(300);
      assert.ok(await unit(3) < yaw - 0.2, 'right stick turns right');
      assert.ok(await unit(19) > 2, 'left stick walks');
      const walk = await unit(19);
      const run = await holdPad(10, () => unit(19));
      assert.ok(run > walk * 1.2, 'LS sprints');
      await ev('__t.stick(1, 0); __t.stick(3, -1)'); await sleep(200);
      await ev('__t.stick(3, 0)');
      assert.ok(await unit(4) > 0.1, 'right stick looks up');
    });
    test('every play button does its job', async () => {
      await sleep(800);
      const ground = await unit(1), up = await holdPad(0, () => unit(1), 200);
      assert.ok(up > ground + 0.5, 'A jumps');
      await sleep(700);
      assert.equal(await holdPad(1, () => unit(18)), 1, 'B crouches');
      assert.ok(await holdPad(6, () => ev('game.cam.fov < 60')), 'LT aims');
      const ammo = await unit(8);
      await holdPad(7, async () => {}, 150); await sleep(1100);
      assert.equal(await unit(8), ammo - 1, 'RT shoots');
      await holdPad(2, async () => {}, 150);
      assert.ok(await unit(11) > 0, 'X reloads');
      await until(async () => await unit(8) === 5, 'the reload', 5000);
      await tapPad(3); assert.equal(await unit(7), 1, 'Y swaps');
      await tapPad(3); assert.equal(await unit(7), 0);
      await tapPad(5); assert.equal(await unit(24), 1, 'RB throws');
      assert.ok(await holdPad(8, () => shown('board')), 'View shows the scores');
    });
    test('the Menu button pauses; A resumes; Quit is reachable; unplugging is harmless', async () => {
      await tapPad(9);
      assert.ok((await info()).paused);
      await tapPad(9);
      assert.equal((await info()).paused, false);
      await tapPad(9); await tapPad(0);
      assert.equal((await info()).paused, false, 'A with nothing focused resumes');
      await ev('__t.pad(false)'); await sleep(300);
      assert.ok((await info()).playing);
      await ev('__t.pad(true)');
      await tapPad(9); await walkTo('quit'); await tapPad(0);
      assert.equal((await info()).playing, false);
      await ev('__t.pad(false); clearInterval(__t.calm)');
    });
  });

  describe('whole matches', () => {
    const run = (mode, size, time, watch) => b.call((...a) => __t.match(...a), mode, size, time, watch);
    const check = (m, mode, size, time, watch) => {
      const what = `${MODES[mode]}, ${size} a side, ${time || 'endless'}`;
      assert.deepEqual(m.bad, [], what);
      if (mode !== 2 && !time) {
        assert.equal(m.over, false, `${what}: an endless match ended`);
        assert.match(m.top, /ENDLESS/);
        return;
      }
      assert.ok(m.over, `${what}: still running after ${m.ticks} ticks`);
      if (mode !== 2) assert.equal(m.ticks, time * 3600, `${what}: ended at the wrong moment`);
      if (mode === 2) assert.ok(m.alive <= 1, what);
      let want = result(mode, m);
      if (!watch) want = want.replace('PLAYER 1 WINS', 'YOU WIN');
      assert.equal(m.banner, want, `${what}: ${JSON.stringify(m.scores)}`);
      assert.ok(m.board && m.rows === 1 + size * 2, `${what}: final scores not up (${m.rows} rows)`);
      assert.deepEqual([m.rematch.over, m.rematch.blue, m.rematch.red, m.rematch.kills, m.rematch.size, m.rematch.mode], [0, 0, 0, 0, size, mode], `${what}: rematch`);
      assert.ok(m.rematch.tick < 30 && m.rematch.limit === (mode === 2 ? 0 : time * 3600), `${what}: rematch clock ${JSON.stringify(m.rematch)}`);
      assert.doesNotMatch(m.rematch.banner, /WIN|DRAW/, `${what}: old result still up`);
    };
    after(() => ev('Object.assign(game.rules, {mode: 0, size: 4, time: 4}); __t.menu()'));
    for (const [mode, title] of MODES.entries()) {
      test(`${title}: every team size${mode === 2 ? '' : ' and time limit'} to the end and into the rematch`, async t => {
        await menu();
        let kills = 0, played = 0;
        for (const size of [2, 3, 4, 5, 6]) {
          for (const time of mode === 2 ? [4] : [4, 8, 12, 0]) {
            const m = await run(mode, size, time, true);
            check(m, mode, size, time, true);
            kills += m.kills; played++;
          }
        }
        t.diagnostic(`${played} matches, ${kills} deaths`);
        assert.ok(kills > played * 3, 'the bots hardly fight');
      });
      test(`${title}: with you in it, standing still`, async () => {
        await menu();
        check(await run(mode, 4, 4, false), mode, 4, 4, false);
      });
    }
    test('your own death says when you are back, or that you are out', async () => {
      for (const [mode, want] of [[0, /^BACK IN [1-5]$/], [2, /^YOU ARE OUT$/]]) {
        await menu();
        await ev(`window.frozen = true; game.rules.mode = ${mode}; game.start(); __t.advance(2); game.state()[37] = 0; game.state()[44] = 240; game.draw()`);
        assert.match(await text('banner'), want);
        await b.screenshot(`dead-mode${mode}`);
      }
      await ev('game.rules.mode = 0');
    });
  });

  describe('screens', () => {
    const SIZES = [[1920, 1080], [1366, 768], [1280, 720], [800, 600], [2560, 1080], [3440, 1440], [1024, 1366], [390, 844], [844, 390]];
    after(() => b.send('Emulation.clearDeviceMetricsOverride'));
    // Every control can be brought on screen and is on top where you would click it.
    const unreachable = () => b.call(() => [...document.querySelectorAll('#menu button, #menu input, #menu a')].filter(e => e.offsetParent).filter(e => {
      e.scrollIntoView({block: 'nearest'});
      const r = e.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return r.left < 0 || r.top < 0 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5 || hit !== e && !e.contains(hit);
    }).map(e => e.id || e.textContent));
    for (const [w, h] of SIZES) {
      test(`${w}x${h}: menu reachable, view fills the window, scene drawn`, async () => {
        await menu();
        await b.size(w, h); await sleep(200);
        assert.deepEqual(await unreachable(), [], 'menu controls off screen');
        await ev('document.getElementById("menu").scrollTop = 0');
        await b.screenshot(`${w}x${h}-menu`);
        await b.click('#play');
        await ev('window.frozen = true; __t.advance(600, 20)');
        const p = await ev('__t.pixels()');
        assert.ok(p.colours > 40 && p.spread > 8, `the scene looks blank: ${JSON.stringify(p)}`);
        const view = await ev('[game.R.domElement.clientWidth, game.R.domElement.clientHeight, game.cam.aspect]');
        assert.deepEqual(view.slice(0, 2), [w, h]);
        assert.ok(Math.abs(view[2] - w / h) < 0.01, 'the picture is stretched');
        await ev('game.state()[37] = 100; game.draw()');
        await b.screenshot(`${w}x${h}-game`);
        await ev('dispatchEvent(new KeyboardEvent("keydown", {code: "Escape"}))');
        assert.deepEqual(await unreachable(), [], 'pause menu off screen');
        await ev('__t.menu()');
      });
      test(`${w}x${h}: health, ammo, map, score line and scores do not cover each other`, async () => {
        await menu();
        await b.size(w, h);
        await b.click('#play');
        await ev('window.frozen = true; __t.advance(30); dispatchEvent(new KeyboardEvent("keydown", {code: "Tab"})); game.draw(); game.draw()');
        const clashes = await b.call(() => {
          // The text's own box: the full-width lines only cover what their letters cover.
          const box = id => { const e = document.getElementById(id); if (id === 'map' || id === 'board') return e.getBoundingClientRect(); const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect(); };
          const boxes = ['top', 'hp', 'ammo', 'map', 'board'].map(id => [id, box(id)]);
          const out = boxes.filter(([, r]) => r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5).map(([id]) => `${id} off screen`);
          boxes.forEach(([a, r], i) => boxes.slice(i + 1).forEach(([c, q]) => { if (r.left < q.right && q.left < r.right && r.top < q.bottom && q.top < r.bottom) out.push(`${a} over ${c}`); }));
          return out;
        });
        await b.screenshot(`${w}x${h}-scores`);
        await ev('dispatchEvent(new KeyboardEvent("keyup", {code: "Tab"})); __t.menu()');
        assert.deepEqual(clashes, []);
      }, w < 800 || h < 500 ? {todo: 'a screen this small is a phone, and the game has no touch controls'} : {});
    }
  });

  describe('audio', () => {
    test('ambience, your shots, your grenade and the rain are all audible', async t => {
      await reload();
      await play();   // a real click, which is what lets a browser make sound
      await ev('__t.quiet()');
      await until(() => ev('__t.audioState === "running"'), 'sound to be allowed', 5000);
      await sleep(3000);
      const calm = await ev('__t.listen(1500)');
      assert.ok(calm.rms > 0.002, `no ambience: ${JSON.stringify(calm)}`);
      const loudest = async act => {
        const heard = ev('__t.listen(700)');
        await act();
        return (await heard).peak;
      };
      const shot = await loudest(() => b.hold('Enter', 150));
      assert.ok(shot > Math.max(calm.peak * 2, 0.08), `rifle shot ${shot} against ambience ${calm.peak}`);
      await sleep(1500);
      await b.hold('KeyQ', 100); await sleep(800);
      const pistol = await loudest(() => b.hold('Enter', 150));
      assert.ok(pistol > calm.peak * 2, `pistol shot ${pistol}`);
      await sleep(1000);
      const before = await ev('__t.sounds.length');
      await b.hold('KeyG', 100);
      await until(() => ev(`__t.sounds.slice(${before}).some(s => s.length === 0.9)`), 'the explosion sound', 8000, 10);
      const boom = await ev('__t.listen(500)');
      assert.ok(boom.peak > calm.peak * 2, `explosion ${boom.peak}`);
      await sleep(1500);
      await ev('game.state()[0] = 2500');
      await sleep(1500);
      const storm = await ev('__t.listen(1500)');
      assert.ok(storm.rms > calm.rms * 1.3, `rain ${storm.rms} against calm ${calm.rms}`);
      const n = x => x.toFixed(3);
      t.diagnostic(`peaks: ambience ${n(calm.peak)}, rifle ${n(shot)}, pistol ${n(pistol)}, grenade ${n(boom.peak)}; rms calm ${n(calm.rms)}, storm ${n(storm.rms)}`);
      await menu();
    });
  });

  describe('speed', () => {
    after(() => b.send('Emulation.clearDeviceMetricsOverride'));
    test('frame time on each graphics level at 1920x1080', async t => {
      await reload();
      await b.size(1920, 1080);
      const medians = [];
      for (const level of ['High', 'Medium', 'Low']) {
        await menu();
        await b.click('#quality');
        await label('quality', `Graphics: ${level}`);
        await ev('window.frozen = true; game.rules.size = 6; game.start(true); __t.advance(1500, 60)');
        const f = await b.call(() => {
          const gl = game.R.getContext(), px = new Uint8Array(4), times = [];
          for (let i = 0; i < 150; i++) {
            const at = performance.now();
            game.tick(); game.draw(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); // waits for the card
            times.push(performance.now() - at);
          }
          times.sort((a, b) => a - b);
          return {median: times[75], p95: times[142], calls: game.R.info.render.calls};
        });
        await ev('window.frozen = false');
        const live = await b.call(() => new Promise(done => {
          let n = 0, from = 0;
          requestAnimationFrame(function frame(now) { from ||= now; if (now - from < 2000) { n++; requestAnimationFrame(frame); } else done(n / (now - from) * 1000); });
        }));
        t.diagnostic(`${level}: median ${f.median.toFixed(1)} ms, 95th ${f.p95.toFixed(1)} ms, ${live.toFixed(0)} frames a second live`);
        assert.ok(f.p95 < 50, `${level} is too slow: ${JSON.stringify(f)}`);
        medians.push(f.median);
        await ev('game.rules.size = 4; __t.menu()');
      }
      assert.ok(medians[2] <= medians[0] * 1.1, `Low is no faster than High: ${medians}`);
      await b.click('#quality');
      await label('quality', 'Graphics: Auto');
    });
  });

  describe('soak', () => {
    test(`${SOAK_MIN} minutes of matches, menus and resizes leak nothing`, async t => {
      await reload();
      const sample = async () => {
        await b.send('HeapProfiler.collectGarbage');
        const s = await ev(`({heap: performance.memory.usedJSHeapSize / 1e6, wasm: game.state().buffer.byteLength / 1e6,
          geometries: game.R.info.memory.geometries, textures: game.R.info.memory.textures, programs: game.R.info.programs.length})`);
        return {...s, nodes: (await b.send('Memory.getDOMCounters')).nodes};
      };
      const end = Date.now() + SOAK_MIN * 60000, samples = [];
      for (let round = 0; Date.now() < end || samples.length < 8; round++) {
        await menu();
        await b.size(...[[1280, 720], [800, 600], [1920, 1080]][round % 3]);
        await b.click('#quality');
        // One round is a whole match, then some live play on the game's own clocks.
        const m = await b.call((...a) => __t.match(...a), round % 4, 2 + round % 5, 4, round % 2 === 0);
        assert.deepEqual(m.bad, [], `round ${round}`);
        await ev('window.frozen = false');
        await b.key('KeyW', true); await b.hold('Enter', 200); await b.press('KeyG');
        await sleep(2500);
        await b.key('KeyW', false);
        assert.deepEqual(await ev('__t.wrong()'), [], `round ${round}, live`);
        await ev('__t.menu()');
        // Compare like with like: after each full turn of the four graphics settings.
        if (round % 4 === 3) samples.push(await sample());
      }
      await b.send('Emulation.clearDeviceMetricsOverride');
      await reload();
      const line = s => `heap ${s.heap.toFixed(0)} MB, wasm ${s.wasm.toFixed(1)} MB, ${s.geometries} geometries, ${s.textures} textures, ${s.programs} programs, ${s.nodes} DOM nodes`;
      // Things upload to the card the first time they are seen, so the counts climb to a plateau.
      // A leak is still climbing in the second half.
      const early = samples[samples.length >> 1], late = samples.at(-1);
      t.diagnostic(`${samples.length * 4} rounds. halfway: ${line(early)}`);
      t.diagnostic(`late: ${line(late)}`);
      const grew = (k, by) => assert.ok(late[k] <= early[k] + by, `${k} grew from ${early[k]} to ${late[k]}: ${samples.map(s => +s[k].toFixed(1))}`);
      grew('heap', 25); grew('wasm', 0); grew('geometries', 2); grew('textures', 2); grew('programs', 2); grew('nodes', 300);
    });
  });
});

process.on('exit', () => console.log(`screenshots in ${OUT}`));
