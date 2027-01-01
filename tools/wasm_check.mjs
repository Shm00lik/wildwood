// The golden tests run natively; players run shooter.wasm. This plays the same scripted matches as
// sim_golden_tests.blood in the wasm and compares the hashes. From the game folder, after building:
//   node tools/wasm_check.mjs
import {readFileSync} from 'node:fs';

const golden = [...readFileSync('sim_golden_tests.blood', 'utf8').matchAll(/sim_play\((\d)\) == (\d+)/g)];
const module = new WebAssembly.Module(readFileSync('shooter.wasm'));
const f = Math.fround, N = 4076 + 97 * 97, PI = f(3.14159265);
// The simulation reaches no host function; a call to one would be a source of difference, so it throws.
const imports = {};
for (const {module: m, name} of WebAssembly.Module.imports(module))
  (imports[m] ??= {})[name] = () => { throw Error(`the simulation called the host: ${m}.${name}`); };

function play(mode) {
  const w = new WebAssembly.Instance(module, imports).exports;
  const sp = w.blood_alloc(N * 4, 16) >>> 0, ip = w.blood_alloc(576, 16) >>> 0;
  const state = () => new Uint32Array(w.memory.buffer, sp, N);
  w.init(sp, N, 12345, 4000, mode, 6);
  const input = new Float32Array(144), mask = (1n << 64n) - 1n;
  let h = 1469598103934665603n;
  const hash = () => { for (const bits of state()) h = ((h + BigInt(bits)) * 1099511628211n) & mask; };
  // The same buttons as sim_play: index, period, ticks held.
  const buttons = [[4, 30, 3], [5, 611, 2], [6, 300, 180], [7, 97, 2], [8, 250, 60], [9, 433, 2], [10, 317, 2], [11, 500, 100]];
  for (let t = 0; t < 5000; t++) {
    for (const i of [0, 2, 4, 6, 8, 10]) {
      const k = i * 12, c = t + i * 37;
      input[k] = c % 400 < 100 ? 1 : c % 400 < 150 ? -1 : 0;
      input[k + 1] = 1;
      input[k + 2] = f(f((c % 900) / 140) + (i < 6 ? 0 : PI));
      input[k + 3] = f(f((c % 200) / 1000) - f(0.1));
      for (const [b, period, down] of buttons) input[k + b] = c % period < down ? 1 : 0;
    }
    new Float32Array(w.memory.buffer, ip, 144).set(input);
    w.step(sp, N, ip, 144, 1365);
    if (t % 100 === 0) hash();
  }
  hash();
  return h;
}

if (golden.length !== 4) throw Error(`found ${golden.length} golden matches, expected 4`);
let bad = 0;
for (const [, mode, want] of golden) {
  const got = play(Number(mode));
  console.log(`mode ${mode}: ${got === BigInt(want) ? 'same as native' : `DIFFERS: wasm ${got}, native ${want}`}`);
  bad += got !== BigInt(want);
}
process.exit(bad ? 1 : 0);
