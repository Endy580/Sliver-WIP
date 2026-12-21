// Unit tests for the aim AI (build/ai.wasm). usage: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const load = async () => (await WebAssembly.instantiate(fs.readFileSync(new URL('../build/ai.wasm', import.meta.url)), {})).instance.exports;
const F = {sx: 0, sy: 1, px: 2, py: 3, speed: 4, speed_max: 6, cast: 7, range: 9, difficulty: 10, kind: 11, force_mode: 12,
  no_error: 13, ring_r: 14, min_dist: 22, champ_r: 23, move_speed: 24, react: 25, halfw: 26, arena_w: 28, arena_h: 29};
function aim(m, fields) {
  const f = new Float32Array(m.memory.buffer, m.ai_req(), 30), u = new Uint32Array(m.memory.buffer, m.ai_req(), 30);
  f.fill(0);
  for (const [k, v] of Object.entries(fields)) (['kind', 'force_mode', 'no_error'].includes(k) ? u : f)[F[k]] = v;
  m.ai_aim();
  const r = new Float32Array(m.memory.buffer, m.ai_res(), 22), ru = new Uint32Array(m.memory.buffer, m.ai_res(), 22);
  return { dirx: r[0], diry: r[1], tx: r[2], ty: r[3], tImpact: r[6], mode: ru[8], tooClose: ru[18], dist: r[19] };
}
const line = { sx: 400, sy: 675, px: 1200, py: 675, speed: 1200, speed_max: 1200, cast: 0.25, range: 1300, difficulty: 0.5, kind: 0, halfw: 70 };

test('a line shot with no error and no player movement aims straight at the player', async () => {
  const m = await load(); m.ai_seed(1);
  const r = aim(m, { ...line, no_error: 1, force_mode: 1 });
  assert.ok(Math.abs(r.dirx - 1) < 1e-6 && Math.abs(r.diry) < 1e-6, JSON.stringify(r));
});

test('the direction is always a unit vector', async () => {
  const m = await load(); m.ai_seed(9);
  for (let i = 0; i < 500; i++) {
    const r = aim(m, { ...line, sx: Math.random() * 2400, sy: Math.random() * 1350, difficulty: Math.random() });
    assert.ok(Math.abs(Math.hypot(r.dirx, r.diry) - 1) < 1e-4, JSON.stringify(r));
  }
});

test('same seed, same aim', async () => {
  const a = await load(), b = await load(); a.ai_seed(42); b.ai_seed(42);
  for (let i = 0; i < 50; i++) assert.deepEqual(aim(a, line), aim(b, line));
});

test('casters inside min_dist are flagged', async () => {
  const m = await load(); m.ai_seed(1);
  assert.equal(aim(m, { ...line, sx: 1000, min_dist: 550 }).tooClose, 1);
  assert.equal(aim(m, { ...line, sx: 400, min_dist: 550 }).tooClose, 0);
});

test('a circle target stays within range of the caster', async () => {
  const m = await load(); m.ai_seed(3);
  for (let i = 0; i < 200; i++) {
    const r = aim(m, { sx: 600, sy: 675, px: 1800, py: 300, range: 900, cast: 0.25, kind: 2, ring_r: 200, difficulty: 1 });
    assert.ok(Math.hypot(r.tx - 600, r.ty - 675) <= 900 + 1e-2, JSON.stringify(r));
  }
});

test('NaN or infinite inputs return instead of hanging', async () => {
  const m = await load(); m.ai_seed(1);
  for (const bad of [NaN, Infinity, -Infinity]) {
    const t0 = Date.now();
    const r = aim(m, { ...line, kind: 2, ring_r: 200, react: bad, difficulty: bad });
    assert.ok(Date.now() - t0 < 1000);
    assert.ok(Number.isFinite(r.tx) && Number.isFinite(r.ty), JSON.stringify(r));
  }
});
