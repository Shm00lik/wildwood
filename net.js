// Online play: the host decides which inputs every tick used; every browser runs the same
// deterministic Blood step. Guests replay their not-yet-confirmed inputs on top (prediction).
// sim = {state() -> Float32Array view, step(inputs: Float32Array(144), humanMask)}
export const SLOTS = 12, W = 12;
const INPUT = 1, TICK = 2, SNAPSHOT = 3;

// tick: where to carry on from, when a guest takes over from a host that left.
export function hostNet(sim, send, tick = 0) {
  const inputs = new Float32Array(SLOTS * W), peers = new Map();
  let host = 0;
  const mask = () => [...peers.values()].reduce((m, p) => m | 1 << p.slot, 1 << host);
  const snapshot = (peer, slot) => { const s = sim.state(), m = new Float32Array(4 + s.length); m.set([SNAPSHOT, tick, slot, mask()]); m.set(s, 4); send(peer, m); };
  return {
    get my() { return host; },
    set my(slot) { inputs.fill(0, host * W, host * W + W); host = slot; },
    join(peer, slot) { peers.set(peer, {slot, queue: [], ack: 0, stale: 0}); inputs.fill(0, slot * W, slot * W + W); snapshot(peer, slot); },
    leave(peer) { peers.delete(peer); },
    receive(peer, m) {
      const p = peers.get(peer);
      // Data from another machine: anything malformed or non-finite would poison the simulation.
      if (!p || m.length !== W + 2 || m[0] !== INPUT || !m.every(Number.isFinite)) return;
      p.queue.push(m.slice(1));
    },
    step(own) {
      for (const p of peers.values()) {
        // Drop a backlog, but keep any button that was pressed in it.
        while (p.queue.length > 6) { const old = p.queue.shift(), next = p.queue[0]; for (let i = 4; i < W; i++) next[i + 1] = Math.max(next[i + 1], old[i + 1]); }
        const next = p.queue.shift(), at = p.slot * W;
        if (next) { inputs.set(next.subarray(1), at); p.ack = next[0]; p.stale = 0; }
        else if (++p.stale > 30) { inputs.fill(0, at, at + 2); inputs.fill(0, at + 4, at + W); }
      }
      inputs.set(own, host * W);
      const humans = mask();
      sim.step(inputs, humans); tick++;
      const slots = [{slot: host, ack: 0}, ...peers.values()], m = new Float32Array(4 + slots.length * (W + 2));
      m.set([TICK, tick, humans, slots.length]);
      slots.forEach((p, i) => { const at = 4 + i * (W + 2); m[at] = p.slot; m[at + 1] = p.ack; m.set(inputs.subarray(p.slot * W, p.slot * W + W), at + 2); });
      for (const peer of peers.keys()) send(peer, m);
    },
  };
}

export function guestNet(sim, send) {
  const held = new Float32Array(SLOTS * W), ticks = new Map();
  let confirmed = null, tick = 0, seq = 0, ack = 0, humans = 0, pending = [];
  return {
    my: 0,
    get ready() { return !!confirmed; },
    get tick() { return tick; },
    get confirmed() { return confirmed; },
    // A new host counts from where we are: anything still queued from the old one would be wrong.
    newHost() { ticks.clear(); ack = 0; },
    receive(m) {
      if (m[0] === SNAPSHOT) { [, tick, this.my, humans] = m; confirmed = m.slice(4); held.fill(0); for (const k of ticks.keys()) if (k <= tick) ticks.delete(k); sim.state().set(confirmed); }
      else if (m[0] === TICK) ticks.set(m[1], m);
    },
    step(own) {
      const mine = new Float32Array(W + 2); mine[0] = INPUT; mine[1] = ++seq; mine.set(own, 2);
      send(mine);
      if (!confirmed) return;
      pending.push(mine);
      sim.state().set(confirmed);
      for (let m; (m = ticks.get(tick + 1)); ) {
        ticks.delete(++tick); humans = m[2];
        for (let i = 0; i < m[3]; i++) { const at = 4 + i * (W + 2), slot = m[at]; held.set(m.subarray(at + 2, at + 2 + W), slot * W); if (slot === this.my) ack = m[at + 1]; }
        sim.step(held, humans);
      }
      confirmed.set(sim.state());
      // shortcut: at most one second of prediction; past that the connection is too slow to hide.
      pending = pending.filter(p => p[1] > ack).slice(-60);
      for (const p of pending) { held.set(p.subarray(2), this.my * W); sim.step(held, humans); }
    },
  };
}
