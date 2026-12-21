// Differential test: the shipped ai.wasm vs the rebuilt one, same random observations and aim requests, every
// AimRes word and the RNG state compared bit for bit after every call.
// usage: node tests/ai.diff.mjs <reference.wasm> <candidate.wasm> [aims=200000] [seed=1]
import fs from 'node:fs';
const [ref, cand] = await Promise.all(process.argv.slice(2, 4).map(async p => (await WebAssembly.instantiate(fs.readFileSync(p), {})).instance.exports));
const N = +(process.argv[4] || 200000);
let seed = +(process.argv[5] || 1) >>> 0 || 1;
const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; };
const pick = a => a[Math.floor(rnd() * a.length)];
const F = new Float32Array(1);
const f32 = x => (F[0] = x, F[0]);
// NaN, Infinity and huge values are left out: the shipped ai.wasm loops forever (or for minutes) on some of them,
// so the game must never pass them. Both builds behave the same there.
const odd = () => pick([0, -0, -1, 1e-7, 5000, 0.5, 1, 2]);
const num = (lo, hi, oddP = 0.01) => rnd() < oddP ? odd() : f32(lo + (hi - lo) * rnd());
const views = m => ({ qf: new Float32Array(m.memory.buffer, m.ai_req(), 30), qu: new Uint32Array(m.memory.buffer, m.ai_req(), 30), r: new Uint32Array(m.memory.buffer, m.ai_res(), 22) });
const A = views(ref), B = views(cand);
for (const k of ['ai_req_min_dist_off', 'ai_res_t_window_off', 'ai_res_escape_need_off']) if (ref[k]() !== cand[k]()) throw new Error(k);
const isNaNBits = u => (u & 0x7f800000) === 0x7f800000 && (u & 0x7fffff) !== 0;
let aims = 0, obs = 0;
const kinds = new Map();
const log = [];
function check(where) {
  if (ref.ai_rng_state() !== cand.ai_rng_state()) throw new Error(`${where}: rng ${ref.ai_rng_state()} vs ${cand.ai_rng_state()}`);
  for (let i = 0; i < 22; i++) if (A.r[i] !== B.r[i] && !(isNaNBits(A.r[i]) && isNaNBits(B.r[i]))) {
    const fa = new Float32Array(A.r.buffer, A.r.byteOffset + i * 4, 1)[0], fb = new Float32Array(B.r.buffer, B.r.byteOffset + i * 4, 1)[0];
    throw new Error(`${where}: res[${i}] ${A.r[i]} (${fa}) vs ${B.r[i]} (${fb})`);
  }
}
try {
  let vx = 0, vy = 0;
  for (let n = 0; n < N; n++) {
    if (n % 500 === 0 || rnd() < 0.002) { const s = rnd() < 0.05 ? 0 : Math.floor(rnd() * 2 ** 32) >>> 0; ref.ai_seed(s); cand.ai_seed(s); log.push('seed ' + s); }
    if (rnd() < 0.01) { const a = num(-400, 400), b = num(-400, 400); ref.ai_set_velocity(a, b); cand.ai_set_velocity(a, b); }
    const steps = Math.floor(rnd() * 40);
    for (let s = 0; s < steps; s++) {
      if (rnd() < 0.05) { const a = rnd() * 6.283; const sp = rnd() < 0.3 ? 0 : 335; vx = f32(Math.cos(a) * sp); vy = f32(Math.sin(a) * sp); }
      const dt = rnd() < 0.95 ? f32(1 / 120) : num(-0.01, 0.1, 0.05), d = num(-0.2, 1.2, 0.02);
      ref.ai_observe(vx, vy, dt, d); cand.ai_observe(vx, vy, dt, d); obs++;
    }
    // a request
    const kind = rnd() < 0.03 ? Math.floor(rnd() * 12) : Math.floor(rnd() * 7);
    const q = new Float32Array(30), u = new Uint32Array(q.buffer);
    const W = 2400, H = 1350;
    q[2] = num(0, W); q[3] = num(0, H);
    q[0] = rnd() < 0.7 ? num(q[2] - 1500, q[2] + 1500) : num(-800, W + 800); q[1] = rnd() < 0.7 ? num(q[3] - 900, q[3] + 900) : num(-800, H + 800);
    if (rnd() < 0.02) { q[0] = q[2]; q[1] = q[3]; }
    const mis = rnd() < 0.85;
    q[4] = mis ? num(0, 3000) : 0; q[5] = rnd() < 0.3 ? num(-200, 2500) : 0; q[6] = rnd() < 0.5 ? num(0, 3000) : q[4];
    q[7] = num(0, 1.2); q[8] = rnd() < 0.5 ? num(0, 2) : 0; q[9] = rnd() < 0.05 ? 0 : num(100, 2600); q[10] = num(-0.2, 1.2, 0.03);
    u[11] = kind; u[12] = rnd() < 0.7 ? 0 : Math.floor(rnd() * 6); u[13] = rnd() < 0.15 ? 1 : 0;
    q[14] = rnd() < 0.15 ? 0 : num(20, 500);
    if (rnd() < 0.15) { u[15] = Math.floor(rnd() * 8); q[16] = num(-5, 90); }
    if (rnd() < 0.1) { q[17] = num(0, 3); q[18] = num(0, 1500); }
    if (rnd() < 0.1) q[19] = num(0, 600);
    if (rnd() < 0.1) { q[20] = num(0, 1000); q[21] = num(0, 3000); }
    q[22] = rnd() < 0.8 ? 550 : num(0, 900); q[23] = rnd() < 0.9 ? 52 : num(0, 100); q[24] = rnd() < 0.9 ? 335 : num(0, 500);
    q[25] = rnd() < 0.7 ? 0 : num(0, 0.6); q[26] = num(0, 150); q[27] = rnd() < 0.5 ? 0 : num(0, 120);
    q[28] = rnd() < 0.9 ? W : num(0, 3000); q[29] = rnd() < 0.9 ? H : num(0, 2000);
    A.qf.set(q); B.qf.set(q);
    ref.ai_aim(); cand.ai_aim(); aims++; kinds.set(kind, (kinds.get(kind) || 0) + 1);
    check(`aim #${aims} kind ${kind}`);
  }
  console.log(`OK: ${aims} aims (by kind ${[...kinds].sort((a, b) => a[0] - b[0]).map(([k, v]) => k + ':' + v).join(' ')}), ${obs} observations, all identical`);
} catch (e) {
  console.log('MISMATCH', e.message);
  console.log('req', JSON.stringify(Array.from(A.qf)), JSON.stringify(Array.from(A.qu.slice(11, 16))));
  process.exit(1);
}
