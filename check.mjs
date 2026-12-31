// Self-check: bot matches in every mode finish sensibly, stay on the map and replay identically;
// a client that replays from a snapshot (as online play does) lands on the same state.
import {readFileSync} from 'node:fs';
import assert from 'node:assert';
import {hostNet, guestNet} from './net.js';
const bytes = readFileSync('shooter.wasm'), N = 4076 + 97 * 97, IN = 144;

async function sim(seed, ticks, mode, size) {
  const {instance: {exports: w}} = await WebAssembly.instantiate(bytes, {});
  const sp = w.blood_alloc(N * 4, 16) >>> 0, ip = w.blood_alloc(IN * 4, 16) >>> 0;
  w.init(sp, N, seed, ticks, mode, size);
  return {
    view: () => new Float32Array(w.memory.buffer, sp, N),
    step: (humans = 0, inputs) => { const v = new Float32Array(w.memory.buffer, ip, IN); v.fill(0); if (inputs) v.set(inputs); w.step(sp, N, ip, IN, humans); },
  };
}
function onMap(s, t) {
  for (let i = 0; i < 12; i++) {
    const u = 32 + i * 32;
    assert(s[u + 1] > -2.5 && s[u + 1] < 12 && Math.abs(s[u]) <= 46 && Math.abs(s[u + 2]) <= 46, `soldier ${i} off the map at ${t}`);
  }
}
for (const [mode, name] of ['deathmatch', 'zone', 'royale', 'free for all'].entries()) {
  const a = await sim(7, 14400, mode, 6), b = await sim(7, 14400, mode, 6);
  let kills = 0, won = -1, held = 0;
  const t0 = performance.now();
  for (let t = 0; t < 12000; t++) {
    a.step(); b.step();
    const s = a.view();
    onMap(s, t);
    kills = Math.max(kills, [...Array(12)].reduce((n, _, i) => n + s[52 + i * 32], 0));
    if (s[14] > 0) held++;
    if (mode === 2 && s[6] > 0) { won = s[22]; break; }
  }
  assert.deepStrictEqual(a.view(), b.view());
  assert(a.view().every(Number.isFinite));
  assert(kills > 3, `${name}: nobody fights`);
  if (mode === 1) assert(held > 4000, 'bots ignore the zone');
  if (mode === 2) assert(won >= 0 && a.view()[0] > 3600 && a.view()[0] < 11000, 'royale needs a winner, neither at once nor never');
  console.log(name, 'kills', kills, 'score', a.view()[3], '-', a.view()[4], mode === 2 ? `winner ${won}` : '', 'us/tick', ((performance.now() - t0) * 500 / a.view()[0]).toFixed(0));
}
// Two humans with scripted inputs; a late joiner copies the state and replays the same inputs.
const host = await sim(3, 0, 0, 4), guest = await sim(99, 0, 0, 1);
const script = t => { const i = new Float32Array(IN); i.set([0, 1, t / 90, 0, t % 20 < 2, 0, 1, t % 70 === 0, 0, 0, t === 50, 0], 0); i.set([1, 0, 3, 0, 1, 0, 0, 0, 1, 0, 0, 0], 72); return i; };
for (let t = 0; t < 300; t++) host.step(1 | 1 << 6, script(t));
guest.view().set(host.view());
for (let t = 300; t < 900; t++) { host.step(1 | 1 << 6, script(t)); guest.step(1 | 1 << 6, script(t)); }
assert.deepStrictEqual(host.view(), guest.view());
assert(Math.hypot(host.view()[32], host.view()[34] - 40) > 3, 'human input should move soldier 0');
console.log('snapshot replay matches');

// Online play over a laggy, jittery link: guests end up on the host's exact state.
{
  const sims = [await sim(5, 0, 0, 4), await sim(5, 0, 0, 4), await sim(5, 0, 0, 4)];
  const face = s => ({state: () => s.view(), step: (i, h) => s.step(h, i)});
  const wire = [], at = [];
  let now = 0;
  // Big messages (snapshots) are sent in pieces, so later small ones can overtake them.
  const later = (key, run, slow = 0) => { at[key] = Math.max(at[key] ?? 0, now + 4 + (now * 7 % 5)); wire.push({due: at[key] + slow, run}); };
  const host = hostNet(face(sims[0]), (peer, m) => later('to' + peer, () => guests[peer].receive(m.slice()), m[0] === 3 ? 20 : 0));
  const guests = [1, 2].reduce((o, n) => (o[n] = guestNet(face(sims[n]), m => later('from' + n, () => toHost(m, n))), o), {});
  host.join(1, 6); host.join(2, 1);
  let toHost = (m, n) => host.receive(n, m.slice());
  const history = [];
  for (now = 0; now < 900; now++) {
    for (let i = 0; i < wire.length; i++) if (wire[i].due <= now) { wire[i].run(); wire.splice(i--, 1); }
    const own = new Float32Array(12); own.set([0, now < 700 ? 1 : 0, now / 200, 0, now % 90 === 0, 0, 1, now % 120 === 0]);
    host.step(own); history.push(sims[0].view().slice());
    for (const n of [1, 2]) guests[n].step(own);
  }
  for (const n of [1, 2]) {
    assert(guests[n].tick > 850, 'guest keeps up');
    assert.deepStrictEqual(guests[n].confirmed, history[guests[n].tick - 1], `guest ${n} drifted from the host`);
    const u = 32 + guests[n].my * 32, seen = sims[n].view(), real = sims[0].view();
    assert(Math.hypot(seen[u] - real[u], seen[u + 2] - real[u + 2]) < 1, 'prediction stays near the host');
  }
  host.receive(1, new Float32Array([1, 9, NaN, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  host.step(new Float32Array(12)); assert(sims[0].view().every(Number.isFinite));
  console.log('two laggy guests stay in step with the host');

  // The host leaves: guest 1 carries on from its last confirmed tick, guest 2 follows it.
  wire.length = 0; at.length = 0;
  const took = guests[1].tick;
  sims[1].view().set(guests[1].confirmed);
  const next = hostNet(face(sims[1]), (peer, m) => later('to' + peer, () => guests[peer].receive(m.slice())), took);
  next.my = guests[1].my;
  guests[2].receive(new Float32Array([2, guests[2].tick + 3, 1, 0])); // a stale tick from the old host
  guests[2].newHost();
  // Guest 2 still sends to the player it now calls host.
  toHost = m => next.receive(2, m.slice());
  next.join(2, guests[2].my);
  const after = [];
  for (now = 900; now < 1200; now++) {
    for (let i = 0; i < wire.length; i++) if (wire[i].due <= now) { wire[i].run(); wire.splice(i--, 1); }
    const own = new Float32Array(12); own.set([0, 1, now / 200]);
    next.step(own); after.push(sims[1].view().slice()); guests[2].step(own);
  }
  assert(guests[2].tick > took + 250, 'guest follows the new host');
  assert.deepStrictEqual(guests[2].confirmed, after[guests[2].tick - took - 1], 'guest drifted from the new host');
  console.log('a guest takes over when the host leaves');
}
