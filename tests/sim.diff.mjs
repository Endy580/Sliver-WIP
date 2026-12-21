// Differential test: drives the reference sim.wasm (extracted from the shipped game) and the rebuilt one with the
// same random commands and compares every observable value bit for bit after every call.
// usage: node tests/sim.diff.mjs <reference.wasm> <candidate.wasm> [scenarios=2000] [seed=1]
import fs from 'node:fs';
const [ref, cand] = await Promise.all(process.argv.slice(2, 4).map(async p => (await WebAssembly.instantiate(fs.readFileSync(p), {})).instance.exports));
const N = +(process.argv[4] || 2000);
let seed = +(process.argv[5] || 1) >>> 0 || 1;
const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; };
const pick = a => a[Math.floor(rnd() * a.length)];
const F = new Float32Array(1), U = new Uint32Array(F.buffer);
const f32 = x => (F[0] = x, F[0]);
const odd = () => pick([0, -0, -1, 1e-7, 1e9, NaN, Infinity, -Infinity, 0.5, 1, 1.5, 2, 3]);
const num = (lo, hi, oddP = 0.03) => rnd() < oddP ? odd() : f32(lo + (hi - lo) * rnd());

function snapshot(m) {
  const b = m.memory.buffer, s = {};
  const n = m.sim_proj_count();
  s.count = n;
  s.proj = new Uint32Array(b, m.sim_proj_ptr(), n * 16).slice();
  s.ex = m.sim_proj_ex_ptr ? new Uint32Array(b, m.sim_proj_ex_ptr(), n * 8).slice() : null;
  s.player = new Uint32Array(b, m.sim_player_ptr(), 16).slice();
  const ec = m.sim_events_count(), shown = Math.min(ec, 256);
  s.evCount = ec; s.dropped = m.sim_events_dropped();
  s.events = new Uint32Array(b, m.sim_events_ptr(), shown * 4).slice();
  s.aux = new Uint32Array(b, m.sim_events_aux_ptr(), shown).slice();
  s.seed = m.sim_seed();
  return s;
}
const isNaNBits = u => (u & 0x7f800000) === 0x7f800000 && (u & 0x7fffff) !== 0;
function diff(a, b, where) {
  for (const k of Object.keys(a)) {
    const x = a[k], y = b[k];
    if (x && x.length !== undefined) {
      if (x.length !== y.length) return `${where}: ${k} length ${x.length} vs ${y.length}`;
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i] && !(isNaNBits(x[i]) && isNaNBits(y[i]))) {
        F[0] = 0; U[0] = x[i]; const fx = F[0]; U[0] = y[i]; const fy = F[0];
        return `${where}: ${k}[${i}] ${x[i]} (${fx}) vs ${y[i]} (${fy})`;
      }
    } else if (x !== y) return `${where}: ${k} ${x} vs ${y}`;
  }
  return null;
}
const calls = [];
function both(name, ...args) {
  calls.push(name + '(' + args.map(a => Object.is(a, -0) ? '-0' : a).join(',') + ')');
  const r1 = ref[name](...args), r2 = cand[name](...args);
  if (r1 !== r2) throw new Error(`${name} returned ${r1} vs ${r2}`);
  const d = diff(snapshot(ref), snapshot(cand), name);
  if (d) throw new Error(d);
}
const W = 2400, H = 1350;
let steps = 0, spawns = 0, events = 0;
const kindsSeen = new Map(), evSeen = new Map();
function tally() {
  const n = Math.min(ref.sim_events_count(), 256), E = new Uint32Array(ref.memory.buffer, ref.sim_events_ptr(), n * 4), A = new Uint32Array(ref.memory.buffer, ref.sim_events_aux_ptr(), n);
  events += n;
  for (let i = 0; i < n; i++) { const k = `t${E[i * 4]}/k${A[i] >> 8}${A[i] & 255 ? '.' + (A[i] & 255) : ''}`; evSeen.set(k, (evSeen.get(k) || 0) + 1); }
}
try {
  for (let sc = 0; sc < N; sc++) {
    calls.length = 0;
    both('sim_init', Math.floor(rnd() * 2 ** 32) >>> 0);
    if (rnd() < 0.5) both('sim_config', num(20, 90), num(250, 450), num(300, 450), num(0, 20), num(0, 60), num(0, 1.2));
    both('sim_reset');
    if (rnd() < 0.7) both('sim_set_player', num(-100, W + 100), num(-100, H + 100));
    const ops = 40 + Math.floor(rnd() * 400);
    for (let o = 0; o < ops; o++) {
      const r = rnd();
      if (r < 0.16) {
        const kind = rnd() < 0.02 ? Math.floor(rnd() * 10) : Math.floor(rnd() * 7);
        const px = ref.sim_player_ptr(), P = new Float32Array(ref.memory.buffer, px, 2);
        const near = rnd() < 0.6;
        const x = near ? num(P[0] - 900, P[0] + 900) : num(-1500, W + 1500), y = near ? num(P[1] - 600, P[1] + 600) : num(-1000, H + 1000);
        const a = rnd() * Math.PI * 2, aim = rnd() < 0.6;
        const dx = aim ? f32(P[0] - x) : num(-1, 1), dy = aim ? f32(P[1] - y) : num(-1, 1);
        const speed = num(0, 3000), accel = rnd() < 0.3 ? num(-500, 2000) : 0, smax = rnd() < 0.5 ? num(0, 3000) : speed;
        const args = [kind, Math.floor(rnd() * 40), x, y, dx, dy, speed, accel, smax, num(5, 300), num(0, 2500), num(-0.2, 2.5)];
        const ex = [num(-50, 400), num(-1, 600), num(-100, 2500), num(-50, 400)];
        if (rnd() < 0.5 && kind <= 2) both('sim_spawn', ...args); else both('sim_spawn_ex', ...args, ...ex);
        spawns++; kindsSeen.set(kind, (kindsSeen.get(kind) || 0) + 1);
      } else if (r < 0.30) both('sim_cmd_move', num(-200, W + 200), num(-200, H + 200));
      else if (r < 0.32) both('sim_cmd_stop');
      else if (r < 0.35) both('sim_cmd_flash', num(-200, W + 200), num(-200, H + 200));
      else if (r < 0.36) both('sim_set_player', num(-100, W + 100), num(-100, H + 100));
      else if (r < 0.40) { tally(); both('sim_events_clear'); }
      else { const k = rnd() < 0.9 ? 1 / 120 : rnd() < 0.5 ? num(-0.1, 0.5, 0.2) : 1 / 60; const reps = rnd() < 0.2 ? 30 : 1; for (let q = 0; q < reps; q++) { both('sim_step', k); steps++; } }
    }
  }
  console.log(`OK: ${N} scenarios, ${steps} steps, ${spawns} spawns (by kind ${[...kindsSeen].sort((a, b) => a[0] - b[0]).map(([k, v]) => k + ':' + v).join(' ')}), ${events}+ events, all identical`);
  console.log('event coverage (type/kind):', [...evSeen].sort().map(([k, v]) => k + '=' + v).join(' '));
} catch (e) {
  console.log('MISMATCH', e.message);
  console.log('last calls:\n  ' + calls.slice(-12).join('\n  '));
  process.exit(1);
}
