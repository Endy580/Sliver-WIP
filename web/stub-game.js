// SLIVER — stub game module (owned by dev B, UI/meta).
// Fakes the window.SliverGame contract so the UI can be built and tested without dev A's game.js.
// It is a tiny but real dodge loop (geometry-based hits, autopilot when idle) so events look plausible.
// Pass numbering matches game.js: first pass = 1, return pass = 2.
// Registers as window.SliverStubGame always, and as window.SliverGame only if the real module is absent.
(function () {
  'use strict';
  const AW = 2400, AH = 1350;            // arena in game units (matches ABI player start 1200,675)
  const PR = 65;                          // player radius (CHAMP_RADIUS)
  const ELCOL = { fire: '#ff7a1e', electric: '#c48cff', ice: '#7fdcff', none: '#e9eefc' };
  const RETURNING = new Set(['boomer_blades']);

  let canvas = null, ctx = null, raf = 0, lastT = 0;
  const listeners = {};
  let S = null, opts = null, running = false, paused = false;

  function mulberry(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function emit(ev) {
    for (const k of [ev.type, '*']) for (const cb of (listeners[k] || [])) { try { cb(ev); } catch (e) { console.error(e); } }
  }
  function shots() {
    const all = (typeof SKILLSHOTS !== 'undefined' ? SKILLSHOTS : []).slice();
    if (!all.some(s => s.id === 'boomer_blades')) all.push({ id: 'boomer_blades', name: 'Boomer Blades', kind: 'line', speed: 1500, width: 120, range: 1100, cast: 0.25, element: 'none', returns: true });
    if (opts && opts.mode === 'drill' && opts.drillIds && opts.drillIds.length) {
      const f = all.filter(s => opts.drillIds.includes(s.id));
      if (f.length) return f;
    }
    return all;
  }

  function newState() {
    return {
      t: 0, score: 0, streak: 0, lives: 3, flashCdLeft: 0, invuln: 0,
      px: AW / 2, py: AH / 2, tx: null, ty: null, vx: 0, vy: 0, mx: AW / 2, my: AH / 2, human: 0,
      shots: [], casters: [], nextCast: 1.0, per: {}, tickAcc: 0, rng: mulberry((opts && opts.seed) || 1234), fx: [],
    };
  }
  function per(id) { return S.per[id] || (S.per[id] = { fired: 0, dodged: 0, hit: 0, near: 0, gapSum: 0 }); }
  function mult() { return 1 + Math.min(S.streak, 40) * 0.025; }
  function base(ev) { return Object.assign({ score: Math.round(S.score), streak: S.streak, lives: S.lives, time: S.t, flashCd: Math.max(0, S.flashCdLeft) }, ev); }

  function cast() {
    const R = S.rng, list = shots(), sh = list[Math.floor(R() * list.length)];
    const side = Math.floor(R() * 4);
    const cx = side === 0 ? 80 : side === 1 ? AW - 80 : 200 + R() * (AW - 400);
    const cy = side < 2 ? 150 + R() * (AH - 300) : side === 2 ? 80 : AH - 80;
    const diff = opts.difficulty == null ? 0.5 : opts.difficulty;
    const err = (1 - diff) * 260 * (R() - 0.5);
    const lead = 0.25 + R() * 0.5;
    let ax = S.px + S.vx * lead + err, ay = S.py + S.vy * lead + err * 0.6;
    const p = { sh, id: sh.id, el: sh.element || 'none', cx, cy, ax, ay, wind: sh.cast || 0.25, age: 0, pass: 1, minGap: 1e9, done: false };
    const k = sh.kind || 'line';
    p.kind = k;
    if (k === 'circle') { p.r = sh.radius || 250; p.delay = (sh.delay || 0.5); }
    else if (k === 'beam') { p.w = sh.width || 200; p.delay = 0.35; }
    else {
      const d = Math.hypot(ax - cx, ay - cy) || 1;
      p.dx = (ax - cx) / d; p.dy = (ay - cy) / d;
      p.spd = Math.min(sh.speed || 1500, 2600); p.w = sh.width || 120;
      p.range = k === 'global' ? 3400 : (sh.range || 1100);
      p.returns = !!(sh.returns || RETURNING.has(sh.id));
    }
    per(p.id).fired++;
    S.shots.push(p);
    S.casters.push({ x: cx, y: cy, life: p.wind + 0.4, col: ELCOL[p.el] || '#fff' });
  }

  function resolve(p, hit) {
    // autopilot is a fake player: it 'saves' most would-be hits so stubbed runs last long enough to test
    if (hit && S.human <= 0 && S.rng() < 0.85) { hit = false; p.minGap = 10 + S.rng() * 40; }
    if (hit) {
      per(p.id).hit++;
      S.streak = 0;
      if (opts.mode === 'survival') S.lives--;
      S.invuln = 1.0;
      S.fx.push({ x: S.px, y: S.py, t: 0, col: '#ff2b3a' });
      emit(base({ type: 'hit', abilityId: p.id, element: p.el, pass: p.pass, gap: 0 }));
      if (S.lives <= 0) end();
      return;
    }
    const gap = Math.max(0, p.minGap);
    per(p.id).dodged++; per(p.id).gapSum += gap;
    S.streak++;
    S.score += Math.round((8 + 4 * (p.sh.tier || 2)) * mult());
    emit(base({ type: 'dodge', abilityId: p.id, element: p.el, pass: p.pass, gap }));
    if (gap < 60) {
      per(p.id).near++; S.score += 5;
      emit(base({ type: 'near', abilityId: p.id, element: p.el, pass: p.pass, gap }));
    }
  }

  function segDist(px, py, ax, ay, bx, by) {
    const vx = bx - ax, vy = by - ay, l = vx * vx + vy * vy || 1;
    let u = ((px - ax) * vx + (py - ay) * vy) / l; u = Math.max(0, Math.min(1, u));
    return Math.hypot(px - ax - u * vx, py - ay - u * vy);
  }

  function step(dt) {
    S.t += dt;
    const diff = opts.difficulty == null ? 0.5 : opts.difficulty;
    S.flashCdLeft = Math.max(0, S.flashCdLeft - dt);
    S.invuln = Math.max(0, S.invuln - dt);
    // movement: human target, else autopilot that sidesteps the nearest threat (imperfect)
    S.human = Math.max(0, S.human - dt);
    if (S.human <= 0) autopilot(dt);
    const ms = 335;
    let vx = 0, vy = 0;
    if (S.tx != null) {
      const dx = S.tx - S.px, dy = S.ty - S.py, d = Math.hypot(dx, dy);
      if (d > 4) { vx = dx / d * ms; vy = dy / d * ms; } else { S.tx = S.ty = null; }
    }
    S.vx = vx; S.vy = vy;
    S.px = Math.max(PR, Math.min(AW - PR, S.px + vx * dt));
    S.py = Math.max(PR, Math.min(AH - PR, S.py + vy * dt));
    // spawn
    const ramp = opts.mode === 'survival' ? Math.min(1, S.t / 120) : 0.4;
    S.nextCast -= dt;
    if (S.nextCast <= 0) { cast(); S.nextCast = (1.25 - 0.7 * ramp - 0.3 * diff) * (0.7 + S.rng() * 0.6); }
    // projectiles
    for (const p of S.shots) {
      if (p.done) continue;
      p.age += dt;
      if (p.age < p.wind) continue;
      const a = p.age - p.wind;
      if (p.kind === 'circle' || p.kind === 'beam') {
        if (a >= p.delay) {
          const gap = p.kind === 'circle' ? Math.hypot(S.px - p.ax, S.py - p.ay) - p.r - PR
            : segDist(S.px, S.py, p.cx, p.cy, p.cx + (p.ax - p.cx) * 4, p.cy + (p.ay - p.cy) * 4) - p.w / 2 - PR;
          p.minGap = gap; p.done = true; p.flash = 0.25;
          if (S.invuln <= 0) resolve(p, gap < 0);
        }
        continue;
      }
      const dist = p.pass === 1 ? a * p.spd : p.range - (a - p.range / p.spd) * p.spd;
      p.x = p.cx + p.dx * dist; p.y = p.cy + p.dy * dist;
      const gap = Math.hypot(S.px - p.x, S.py - p.y) - p.w / 2 - PR;
      if (gap < p.minGap) p.minGap = gap;
      if (gap < 0 && S.invuln <= 0 && !p.hitThisPass) { p.hitThisPass = true; resolve(p, true); if (!p.returns) { p.done = true; continue; } }
      const out = p.x < -200 || p.y < -200 || p.x > AW + 200 || p.y > AH + 200;
      if (p.pass === 1 && (dist >= p.range || out)) {
        if (!p.hitThisPass && S.invuln <= 0) resolve(p, false);
        if (p.returns) { p.pass = 2; p.minGap = 1e9; p.hitThisPass = false; } else p.done = true;
      } else if (p.pass === 2 && dist <= 0) {
        if (!p.hitThisPass && S.invuln <= 0) resolve(p, false);
        p.done = true;
      }
    }
    for (const p of S.shots) if (p.flash) p.flash -= dt;
    S.shots = S.shots.filter(p => !p.done || p.flash > 0);
    for (const c of S.casters) c.life -= dt;
    S.casters = S.casters.filter(c => c.life > 0);
    for (const f of S.fx) f.t += dt;
    S.fx = S.fx.filter(f => f.t < 0.6);
    S.tickAcc += dt;
    if (S.tickAcc >= 0.1) { S.tickAcc = 0; emit(base({ type: 'tick' })); }
  }

  function autopilot() {
    let best = null, bd = 1e9;
    for (const p of S.shots) {
      if (p.done) continue;
      const tx = p.kind === 'circle' ? p.ax : (p.x != null ? p.x : p.cx), ty = p.kind === 'circle' ? p.ay : (p.y != null ? p.y : p.cy);
      const d = Math.hypot(tx - S.px, ty - S.py);
      if (d < bd) { bd = d; best = p; }
    }
    if (!best || S.tx != null) { if (!best && S.tx == null && S.rng() < 0.01) { S.tx = AW * (0.3 + S.rng() * 0.4); S.ty = AH * (0.3 + S.rng() * 0.4); } return; }
    if (S.dodging > 0) { S.dodging -= 1 / 60; return; }
    if (S.rng() < 0.12) { S.dodging = 0.5; return; }     // sometimes it freezes: produces hits
    let nx, ny;
    if (best.kind === 'circle') { nx = S.px - best.ax; ny = S.py - best.ay; }
    else { const dx = best.dx || (best.ax - best.cx), dy = best.dy || (best.ay - best.cy); nx = -dy; ny = dx; if ((S.px - best.cx) * nx + (S.py - best.cy) * ny < 0) { nx = -nx; ny = -ny; } }
    const n = Math.hypot(nx, ny) || 1;
    S.dodging = 0.35; S.tx = Math.max(PR, Math.min(AW - PR, S.px + nx / n * 260)); S.ty = Math.max(PR, Math.min(AH - PR, S.py + ny / n * 260));
  }

  // ---------- render ----------
  function draw() {
    if (!ctx) return;
    const W = canvas.width, H = canvas.height, k = Math.min(W / AW, H / AH), ox = (W - AW * k) / 2, oy = (H - AH * k) / 2;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#0b1222'); g.addColorStop(1, '#070a12');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.setTransform(k, 0, 0, k, ox, oy);
    // lane
    ctx.fillStyle = '#121a2c'; ctx.beginPath(); ctx.moveTo(0, AH * 0.25); ctx.lineTo(AW, AH * 0.12); ctx.lineTo(AW, AH * 0.88); ctx.lineTo(0, AH * 0.75); ctx.fill();
    ctx.strokeStyle = 'rgba(120,150,220,.07)'; ctx.lineWidth = 2;
    for (let x = 0; x <= AW; x += 150) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, AH); ctx.stroke(); }
    for (let y = 0; y <= AH; y += 150) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(AW, y); ctx.stroke(); }
    if (!S) return;
    const ind = (opts && opts.settings && opts.settings.indicator) || 'off';
    // casters (hooded Harvesters)
    for (const c of S.casters) {
      ctx.save(); ctx.translate(c.x, c.y); ctx.globalAlpha = Math.min(1, c.life * 3);
      ctx.fillStyle = '#1a1f33'; ctx.strokeStyle = '#000'; ctx.lineWidth = 8;
      ctx.beginPath(); ctx.moveTo(0, -70); ctx.quadraticCurveTo(55, -40, 48, 50); ctx.lineTo(-48, 50); ctx.quadraticCurveTo(-55, -40, 0, -70); ctx.fill(); ctx.stroke();
      ctx.fillStyle = c.col; ctx.shadowColor = c.col; ctx.shadowBlur = 20;
      ctx.beginPath(); ctx.arc(-12, -18, 6, 0, 7); ctx.arc(12, -18, 6, 0, 7); ctx.fill();
      ctx.restore();
    }
    for (const p of S.shots) {
      const col = ELCOL[p.el] || '#fff';
      const winding = p.age < p.wind;
      if ((ind === 'always' || (ind === 'windup' && winding)) && !p.done && p.kind !== 'circle') {
        ctx.save(); ctx.globalAlpha = 0.18; ctx.fillStyle = col;
        const ang = Math.atan2(p.ay - p.cy, p.ax - p.cx); ctx.translate(p.cx, p.cy); ctx.rotate(ang);
        ctx.fillRect(0, -(p.w || 120) / 2, p.kind === 'beam' ? 3400 : p.range || 1100, p.w || 120); ctx.restore();
      }
      if (p.kind === 'circle') {
        ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = 6; ctx.globalAlpha = p.done ? Math.max(0, p.flash * 4) : 0.8;
        ctx.beginPath(); ctx.arc(p.ax, p.ay, p.r, 0, 7); ctx.stroke();
        if (!p.done && !winding) { ctx.globalAlpha = 0.25; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(p.ax, p.ay, p.r * Math.min(1, (p.age - p.wind) / p.delay), 0, 7); ctx.fill(); }
        if (p.done) { ctx.fillStyle = col; ctx.globalAlpha = Math.max(0, p.flash * 2); ctx.beginPath(); ctx.arc(p.ax, p.ay, p.r, 0, 7); ctx.fill(); }
        ctx.restore();
      } else if (p.kind === 'beam') {
        if (p.done) { ctx.save(); ctx.globalAlpha = Math.max(0, p.flash * 4); ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 40;
          const ang = Math.atan2(p.ay - p.cy, p.ax - p.cx); ctx.translate(p.cx, p.cy); ctx.rotate(ang); ctx.fillRect(0, -p.w / 2, 3400, p.w); ctx.restore(); }
      } else if (!winding && p.x != null && !p.done) {
        ctx.save(); ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 30;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.w / 2, 0, 7); ctx.fill();
        ctx.globalAlpha = 0.35; ctx.lineWidth = p.w * 0.6; ctx.strokeStyle = col; ctx.lineCap = 'round';
        const sgn = p.pass > 1 ? -1 : 1;
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x - p.dx * 160 * sgn, p.y - p.dy * 160 * sgn); ctx.stroke(); ctx.restore();
      }
    }
    // player
    const blink = S.invuln > 0 && Math.floor(S.t * 12) % 2 === 0;
    if (!blink) {
      const art = window.SliverUIArt;
      if (art) art.drawCreature(ctx, (opts && opts.creature) || 'rustclaw', S.t, S.px, S.py + 40, 1.7, { moving: S.vx || S.vy, hp: true });
      else { ctx.fillStyle = '#8be34a'; ctx.beginPath(); ctx.arc(S.px, S.py, PR, 0, 7); ctx.fill(); }
    }
    for (const f of S.fx) { ctx.save(); ctx.globalAlpha = 1 - f.t / 0.6; ctx.strokeStyle = f.col; ctx.lineWidth = 10; ctx.beginPath(); ctx.arc(f.x, f.y, 60 + f.t * 300, 0, 7); ctx.stroke(); ctx.restore(); }
  }

  function loop(now) {
    raf = requestAnimationFrame(loop);
    const dt = Math.min(0.05, (now - lastT) / 1000); lastT = now;
    if (running && !paused) {
      const scale = window.SLIVER_STUB_SPEED || 1, sub = Math.ceil(scale * 2);
      for (let i = 0; i < sub && running; i++) step(dt * scale / sub);
    }
    draw();
  }

  function end() {
    if (!running) return;
    running = false;
    emit({ type: 'runEnd', score: Math.round(S.score), time: S.t, perAbility: JSON.parse(JSON.stringify(S.per)), lives: S.lives, streak: S.streak });
  }

  function toArena(e) {
    const r = canvas.getBoundingClientRect(), W = r.width, H = r.height, k = Math.min(W / AW, H / AH);
    return [(e.clientX - r.left - (W - AW * k) / 2) / k, (e.clientY - r.top - (H - AH * k) / 2) / k];
  }
  function onMouse(e) { if (!S) return; const [x, y] = toArena(e); S.mx = x; S.my = y; if (e.type !== 'mousemove' && e.button === 2) { S.tx = x; S.ty = y; S.human = 3; e.preventDefault(); } }
  function onKey(e) {
    if (!running || paused || !S) return;
    const st = (opts && opts.settings) || {};
    const fk = st.flashKey || ['KeyD', 'KeyF'];
    if (fk.includes(e.code) && S.flashCdLeft <= 0) {
      const dx = S.mx - S.px, dy = S.my - S.py, d = Math.hypot(dx, dy) || 1, m = Math.min(d, 400);
      S.px += dx / d * m; S.py += dy / d * m; S.tx = S.ty = null; S.human = 3;
      S.flashCdLeft = st.flashCd || 300;
      emit(base({ type: 'flash' }));
    } else if (e.code === (st.stopKey || 'KeyS')) { S.tx = S.ty = null; S.human = 3; }
  }

  const api = {
    stub: true,
    init(cv) {
      canvas = cv; ctx = cv.getContext('2d');
      cv.addEventListener('mousedown', onMouse); cv.addEventListener('mousemove', onMouse);
      cv.addEventListener('contextmenu', e => e.preventDefault());
      addEventListener('keydown', onKey);
      if (!raf) { lastT = performance.now(); raf = requestAnimationFrame(loop); }
      return Promise.resolve();
    },
    start(o) { opts = Object.assign({ mode: 'survival', difficulty: 0.5, settings: {} }, o || {}); S = newState(); running = true; paused = false; emit(base({ type: 'tick' })); },
    pause() { paused = true; },
    resume() { paused = false; lastT = performance.now(); },
    stop() { end(); },
    on(type, cb) { (listeners[type] || (listeners[type] = [])).push(cb); return () => { listeners[type] = listeners[type].filter(f => f !== cb); }; },
    // test-only helper: force events without waiting
    _emit(ev) { emit(Object.assign(S ? base({}) : {}, ev)); },
  };
  window.SliverStubGame = api;
  if (!window.SliverGame) window.SliverGame = api;
})();

