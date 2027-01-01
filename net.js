// Glue for net.blood: copies messages and seat lists in and out of WebAssembly. The rules live there.
// w = wasm exports; sp, N = the match state; send carries a message to another browser.
const floatsAt = (w, ptr, n) => new Float32Array(w.memory.buffer, ptr, n);
const alloc = (w, bytes) => w.blood_alloc(bytes, 16) >>> 0;

// tick: where to carry on from, when a guest takes over from a host that left.
function hostNet(w, sp, N, send, tick = 0) {
  const peers = new Map(), len = w.net_host_len();
  const h = alloc(w, len * 4), input = alloc(w, 14 * 4), mine = alloc(w, 12 * 4), out = alloc(w, (4 + N) * 4);
  w.net_host_start(h, len, tick);
  return {
    get my() { return floatsAt(w, h, 1)[0]; },
    set my(slot) { w.net_host_seat(h, len, slot); },
    join(peer, slot) {
      this.leave(peer); peers.set(peer, slot);
      const n = w.net_host_join(h, len, sp, N, slot, out, 4 + N);
      send(peer, floatsAt(w, out, n).slice());
    },
    leave(peer) { if (peers.has(peer)) w.net_host_leave(h, len, peers.get(peer)); peers.delete(peer); },
    receive(peer, m) {
      if (!peers.has(peer) || m.length !== 14) return;
      floatsAt(w, input, 14).set(m); w.net_host_receive(h, len, peers.get(peer), input, 14);
    },
    step(own) {
      floatsAt(w, mine, 12).set(own);
      const n = w.net_host_step(h, len, sp, N, mine, 12, out, 4 + N), m = floatsAt(w, out, n).slice();
      for (const peer of peers.keys()) send(peer, m);
    },
  };
}

function guestNet(w, sp, N, send) {
  const len = w.net_guest_len(N);
  const g = alloc(w, len * 4), inbox = alloc(w, (4 + N) * 4), mine = alloc(w, 12 * 4), out = alloc(w, 14 * 4);
  w.net_guest_start(g, len);
  const at = i => floatsAt(w, g, 3)[i];
  return {
    get my() { return at(0); },
    get ready() { return at(1) === 1; },
    get tick() { return at(2); },
    get confirmed() { return floatsAt(w, g + 16 * 4, N); },
    newHost() { w.net_guest_new_host(g, len); },
    receive(m) {
      if (m.length > 4 + N) return;
      floatsAt(w, inbox, m.length).set(m); w.net_guest_receive(g, len, sp, N, inbox, m.length);
    },
    step(own) {
      floatsAt(w, mine, 12).set(own);
      w.net_guest_step(g, len, sp, N, mine, 12, out, 14);
      send(floatsAt(w, out, 14).slice());
    },
  };
}

// Runs fn(ptr, length) on a copy of a seat list (at most one per soldier, whatever a peer claims).
function withSeats(w, list, fn) {
  const n = Math.min(list.length, 12), ptr = alloc(w, 12);
  new Uint8Array(w.memory.buffer, ptr, n).set(list.slice(0, n));
  const result = fn(ptr, n); w.blood_free(ptr, 12); return result;
}

function seatText(w, seats, mine, mode) {
  const out = alloc(w, 256), n = withSeats(w, seats, (p, len) => w.net_roster_text(p, len, mine, mode, out, 256));
  const text = new TextDecoder().decode(new Uint8Array(w.memory.buffer, out, n)); w.blood_free(out, 256); return text;
}
