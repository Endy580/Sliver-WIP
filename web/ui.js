// SLIVER — UI / meta layer (dev B): menus, creature select, achievements, HUD, results, settings, persistence.
// Talks to the game only through window.SliverGame (contract in CHANGELOG / ui notes). Works with the stub.
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const fmt = n => Math.round(n || 0).toLocaleString('en-US');
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const TAU = Math.PI * 2;
  const Q = new URLSearchParams(location.search);
  if (Q.get('speed')) window.SLIVER_STUB_SPEED = +Q.get('speed') || 1;

  // ---------------------------------------------------------------- data
  const SHOTS = (typeof SKILLSHOTS !== 'undefined' ? SKILLSHOTS : []).slice();
  const SHOT = {}; SHOTS.forEach(s => { SHOT[s.id] = s; });
  if (!SHOT.boomer_blades) SHOT.boomer_blades = { id: 'boomer_blades', name: 'Boomer Blades', element: 'none', kind: 'line', returns: true, source: '', tier: 3, speed: 1500, width: 120, range: 1100 };
  const shotName = id => (SHOT[id] && SHOT[id].name) || String(id).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const STARTER_ID = typeof STARTER !== 'undefined' ? STARTER : 'rustclaw';

  const ELEMENTS = {
    electric: { label: 'Electric', col: '#c48cff' },
    fire: { label: 'Fire', col: '#ff7a1e' },
    ice: { label: 'Ice', col: '#7fdcff' },
    physical: { label: 'Physical', col: '#cfd6ea' },
  };
  // legacy data.js used 'none' for what the CSV now calls 'physical' (kept non-enumerable so tabs don't double up)
  Object.defineProperty(ELEMENTS, 'none', { value: ELEMENTS.physical, enumerable: false });
  const normEl = e => { e = String(e || '').toLowerCase(); return e && e !== 'none' && ELEMENTS[e] ? e : 'physical'; };
  const CREATURES = [
    { id: 'rustclaw', name: 'Rust', name2: 'claw', col: '#8be34a', desc: 'Verdigris scrap-metal crab with a coin bolted into its shell. Snips at anything shinier than itself.', gait: 'Sideways skitter' },
    { id: 'voltbug', name: 'Volt', name2: 'bug', col: '#c48cff', desc: 'Armored beetle with two tesla-coil horns. Always charged, always looking for a fight.', gait: '6-leg tripod' },
    { id: 'cinderpup', name: 'Cinder', name2: 'pup', col: '#ff7a1e', desc: 'Magma lizard pup. Obsidian hide, furnace heart, absolutely no respect for your boots.', gait: '4-leg trot' },
    { id: 'frostfang', name: 'Frost', name2: 'fang', col: '#7fdcff', desc: 'Ice ferret with a crystal mohawk. Stole your coin, kept it in its teeth, dares you to chase.', gait: 'Half-bound' },
  ];
  const CRE = {}; CREATURES.forEach(c => { CRE[c.id] = c; });

  // Achievements: data.js is the source of truth. Supports the new `match` ('element:fire' | 'ids:a|b')
  // and the legacy `element` field. Physical is added here only until it lands in data/achievements.csv.
  const ACHS = (typeof ACHIEVEMENTS !== 'undefined' ? ACHIEVEMENTS : []).map(a => Object.assign({}, a));
  if (!ACHS.some(a => a.id === 'physical')) ACHS.push({ id: 'physical', name: 'Physical', match: 'ids:grapple_fist|boomer_blades', count: 10000, badge: 'physical', desc: 'Dodge 10,000 passes of Grapple Fist and Boomer Blades (throw and return both count)' });
  function achMatch(a) {
    let m = a.match;
    if (m && typeof m === 'object') { // compiler may emit {element:'fire'} or {ids:[...]} instead of the CSV string
      if (m.element) return { kind: 'element', element: normEl(m.element), ids: [] };
      return { kind: 'ids', ids: [].concat(m.ids || []).map(String), element: null };
    }
    m = String(m || (a.element ? 'element:' + a.element : (a.ids ? 'ids:' + [].concat(a.ids).join('|') : '')));
    const [kind, rest] = [m.slice(0, m.indexOf(':')).trim(), m.slice(m.indexOf(':') + 1).trim()];
    if (kind === 'element') return { kind, element: normEl(rest), ids: [] };
    return { kind: 'ids', ids: rest.split('|').map(x => x.trim()).filter(Boolean), element: null };
  }
  function achReward(a) {
    const c = a.unlocks && CRE[a.unlocks];
    if (c) return { type: 'creature', id: c.id, label: 'Unlocks ' + c.name + c.name2 };
    return { type: 'badge', id: a.badge || a.unlocks || a.id, label: (a.badge || a.id) === 'physical' ? 'Awards the Physical badge' : 'Awards a badge' };
  }
  function achColor(a) { const m = achMatch(a); return m.kind === 'element' && m.element !== 'physical' ? ELEMENTS[m.element].col : '#ffcc4d'; }
  function achProgress(a) {
    const m = achMatch(a);
    const v = m.kind === 'element' ? (save.dodgesByElement[m.element] || 0) + (m.element === 'physical' ? save.dodgesByElement.none || 0 : 0) : m.ids.reduce((s, id) => s + (save.dodgesById[id] || 0), 0);
    return Math.min(v, a.count);
  }

  // ---------------------------------------------------------------- persistence
  const SAVE_KEY = 'sliver.save';
  const SAVE_V = 1;
  const DEFAULT_SETTINGS = { indicator: 'windup', flashKey: ['KeyD', 'KeyF'], stopKey: 'KeyS', flashCd: 15, volume: 0.7, reducedMotion: (() => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } })(), drillDifficulty: 50, rangeRings: false, leftClickMove: 'auto', padDetected: false, survivalMode: 'normal' };
  // Survival difficulty modes + achievement weighting (CEO). Each dodge adds `mult` points to achievement progress.
  // Drill dodges are weighted by the caster-aim slider. Bests: Normal keeps the legacy 'survival' key.
  const SMODES = [
    { id: 'beginner', name: 'Beginner', mult: 1, desc: '1 caster for a minute, max 2. Slow, readable shots first.' },
    { id: 'normal', name: 'Normal', mult: 1.5, desc: 'The classic ramp: up to 4 casters.' },
    { id: 'pro', name: 'Pro', mult: 2.5, desc: 'Sharper aim, 4 casters by 1:00. From 2:00 it keeps getting harder.' },
  ];
  const SMODE = {}; SMODES.forEach(m => { SMODE[m.id] = m; });
  const smodeOf = id => SMODE[id] ? id : 'normal';
  const survKey = m => smodeOf(m) === 'normal' ? 'survival' : 'survival:' + smodeOf(m);
  const drillMult = aim => aim >= 80 ? 2.5 : aim >= 40 ? 1.5 : 1;
  const fmtMult = m => '×' + m;
  const fmtPts = n => (Math.floor((n || 0) * 10) / 10).toLocaleString('en-US', { maximumFractionDigits: 1 });
  function freshSave() {
    return { v: SAVE_V, dodgesByElement: {}, dodgesById: {}, unlocked: [STARTER_ID], badges: [], achievements: [], bests: {}, settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)), selected: STARTER_ID, totals: { runs: 0, dodges: 0, hits: 0, time: 0 } };
  }
  let storageOk = true;
  // Storage goes through web/cloud.js (window.SliverSave: local cache + optional cloud sync) when it is present.
  const Store = window.SliverSave || null;
  function storeRead() {
    if (Store) { try { localStorage.getItem(SAVE_KEY); } catch (e) { storageOk = false; } return Store.load(); }
    let raw = null;
    try { raw = localStorage.getItem(SAVE_KEY); } catch (e) { storageOk = false; }
    try { return raw ? JSON.parse(raw) : null; } catch (e) { console.warn('SLIVER: save unreadable, starting fresh'); return null; }
  }
  function storeWrite(s) {
    if (Store) return Store.save(s);
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(s)); return true; } catch (e) { return false; }
  }
  function loadSave() { return normalize(storeRead()); }
  function normalize(d) {
    const s = freshSave();
    try {
      if (!d || typeof d !== 'object') return s;
      for (const k of ['settingsAt', 'epoch']) if (Number.isFinite(+d[k])) s[k] = +d[k];
      // v0 -> v1 migrations would go here; unknown future versions are read best-effort.
      for (const k of ['dodgesByElement', 'dodgesById', 'bests', 'totals']) if (d[k] && typeof d[k] === 'object') s[k] = Object.assign(s[k], d[k]);
      for (const k of ['unlocked', 'badges', 'achievements']) if (Array.isArray(d[k])) s[k] = Array.from(new Set(s[k].concat(d[k])));
      if (d.settings && typeof d.settings === 'object') s.settings = Object.assign(s.settings, d.settings);
      if (!Array.isArray(s.settings.flashKey) || s.settings.flashKey.length !== 2) s.settings.flashKey = DEFAULT_SETTINGS.flashKey.slice();
      s.settings.flashCd = clamp(+s.settings.flashCd || 15, 5, 300);
      s.settings.volume = clamp(+s.settings.volume, 0, 1);
      s.settings.survivalMode = smodeOf(s.settings.survivalMode);
      s.settings.drillDifficulty = clamp(Math.round(Number.isFinite(+s.settings.drillDifficulty) ? +s.settings.drillDifficulty : 50), 0, 100);
      if (typeof d.selected === 'string' && s.unlocked.includes(d.selected)) s.selected = d.selected;
    } catch (e) { console.warn('SLIVER: save unreadable, starting fresh'); }
    return s;
  }
  let save = loadSave();
  let saveTimer = 0;
  function persist() {
    clearTimeout(saveTimer); saveTimer = 0;
    storageOk = storeWrite(save);
  }
  function persistSoon() { if (!saveTimer) saveTimer = setTimeout(persist, 1500); }
  // cloud status from web/cloud.js (see onCloud below)
  let cloud = Store ? Store.status() : { status: 'local', user: null, configured: false };
  const CLOUD_LABEL = { local: 'Saved on this device', connecting: 'Connecting…', guest: 'Sign in to sync', syncing: 'Syncing…', synced: 'Synced ✓', offline: 'Offline', error: 'Sync paused · retrying' };
  const cloudUser = () => (cloud && cloud.user) || null;
  addEventListener('pagehide', persist);
  document.addEventListener('visibilitychange', () => { if (document.hidden) { persist(); if (run.active && !run.paused) pauseRun(); } });

  // ---------------------------------------------------------------- audio (tiny synth, original)
  let AC = null;
  // Created on the first click/key (autoplay policies) and resumed on later gestures if the browser suspended it.
  function audio() {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!AC && Ctor) { try { AC = new Ctor(); } catch (e) { AC = null; } }
    if (AC && AC.state === 'suspended' && AC.resume) { try { const p = AC.resume(); if (p && p.catch) p.catch(() => { }); } catch (e) { } }
    return AC;
  }
  function sfx(kind) {
    const a = AC, vol = save.settings.volume;
    if (!a || vol <= 0) return;
    const t = a.currentTime, o = a.createOscillator(), g = a.createGain();
    const P = { dodge: [660, 880, 0.06, 'triangle', 0.08], near: [880, 1320, 0.09, 'square', 0.06], hit: [220, 70, 0.3, 'sawtooth', 0.16],
      flash: [400, 1600, 0.12, 'sine', 0.12], click: [520, 520, 0.03, 'square', 0.04], unlock: [523, 1046, 0.5, 'triangle', 0.14], start: [330, 660, 0.18, 'triangle', 0.1] }[kind];
    if (!P) return;
    o.type = P[3]; o.frequency.setValueAtTime(P[0], t); o.frequency.exponentialRampToValueAtTime(P[1], t + P[2]);
    g.gain.setValueAtTime(P[4] * vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + P[2] + 0.05);
    o.connect(g).connect(a.destination); o.start(t); o.stop(t + P[2] + 0.06);
  }
  for (const ev of ['pointerdown', 'mousedown', 'keydown']) addEventListener(ev, audio, true);

  // ---------------------------------------------------------------- art: creature drawing (A's creatures.js first)
  let creWarned = false;
  // Dev A's web/creatures.js: SliverCreatures.draw(c,id,x,y,{scale,ph,t,facing,light}) + bar(c,id,x,y,scale,facing,t).
  function drawFromCreaturesJs(c, id, t, x, y, s, o) {
    const C = window.SliverCreatures;
    if (!C || typeof C.draw !== 'function' || (C.ids && !C.ids.includes(id))) return false;
    try {
      const cr = C.get ? C.get(id) : null;
      const ph = o.ph != null ? o.ph : (cr && cr.L ? (t * 67 * cr.s / cr.L) % 1 : (t * 1.6) % 1);
      C.draw(c, id, x, y, { scale: s, ph, t, facing: o.facing || 1, light: o.light !== false });
      if (o.hp !== false && typeof C.bar === 'function') C.bar(c, id, x, y, s, o.facing || 1, t);
      return true;
    } catch (e) { if (!creWarned) { creWarned = true; console.warn('SLIVER: creatures.js draw failed, using placeholder', e); } }
    return false;
  }
  function path(c, f) { c.beginPath(); f(); }
  function ink(c, fill, lw = 3) { c.fillStyle = fill; c.fill(); c.lineWidth = lw; c.strokeStyle = '#05060a'; c.stroke(); }
  function ell(c, x, y, rx, ry, r = 0) { c.moveTo(x + rx * Math.cos(r), y + rx * Math.sin(r)); c.ellipse(x, y, rx, ry, r, 0, TAU); }
  function glow(c, x, y, r, col, a) { const g = c.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, col); g.addColorStop(1, 'rgba(0,0,0,0)'); c.save(); c.globalAlpha = a; c.globalCompositeOperation = 'lighter'; c.fillStyle = g; c.fillRect(x - r, y - r, r * 2, r * 2); c.restore(); }
  function legs(c, n, x0, x1, y, len, ph, col, lw = 4) {
    c.lineCap = 'round';
    for (let i = 0; i < n; i++) {
      const x = x0 + (x1 - x0) * (n === 1 ? 0.5 : i / (n - 1)), p = ph * TAU + (i % 2) * Math.PI;
      const fx = x + Math.cos(p) * 5, fy = y + len - Math.max(0, Math.sin(p)) * 5;
      c.beginPath(); c.moveTo(x, y); c.quadraticCurveTo(x + (x < (x0 + x1) / 2 ? -6 : 6), y + len * 0.4, fx, fy);
      c.lineWidth = lw + 3; c.strokeStyle = '#05060a'; c.stroke(); c.lineWidth = lw; c.strokeStyle = col; c.stroke();
    }
  }
  function hpBar(c, x, y) {
    c.save(); c.translate(x, y); c.transform(1, 0, -0.2, 1, 0, 0);
    c.fillStyle = '#05060a'; c.fillRect(-25, -6, 50, 12); c.fillStyle = '#141823'; c.fillRect(-23, -4, 46, 8);
    c.fillStyle = '#ff2b3a'; c.shadowColor = '#ff2b3a'; c.shadowBlur = 8; c.fillRect(-23, -4, 4, 8); c.restore();
  }
  function coin(c, x, y, r) { path(c, () => ell(c, x, y, r, r)); ink(c, '#ffcc4d', 2); path(c, () => ell(c, x, y, r * 0.55, r * 0.55)); c.strokeStyle = '#b8860b'; c.lineWidth = 1.5; c.stroke(); }
  const PLACEHOLDER = {
    rustclaw(c, t, ph) {
      const b = Math.sin(ph * TAU * 2) * 1.5;
      legs(c, 3, -26, -10, -16 + b, 18, ph, '#3d7a26'); legs(c, 3, 10, 26, -16 + b, 18, ph + 0.5, '#3d7a26');
      c.save(); c.translate(0, b);
      for (const sd of [-1, 1]) { // claws
        path(c, () => { c.moveTo(sd * 30, -24); c.quadraticCurveTo(sd * 46, -30, sd * 44, -44); c.lineTo(sd * 36, -38); c.quadraticCurveTo(sd * 40, -30, sd * 30, -28); });
        ink(c, '#5fae3a');
        path(c, () => { c.moveTo(sd * 44, -44); c.quadraticCurveTo(sd * 54, -52, sd * 50, -62); c.quadraticCurveTo(sd * 42, -52, sd * 36, -48); c.closePath(); }); ink(c, '#6fc444');
      }
      path(c, () => ell(c, 0, -30, 32, 20)); ink(c, '#5fae3a', 3.5);
      c.save(); c.beginPath(); ell(c, 0, -30, 32, 20); c.clip(); c.fillStyle = 'rgba(20,50,10,.55)'; c.fillRect(-40, -26, 80, 30); c.fillStyle = 'rgba(255,255,255,.18)'; c.fillRect(-28, -48, 40, 6); c.restore();
      for (const rx of [-20, 20]) { c.fillStyle = '#c9a36a'; c.beginPath(); c.arc(rx, -32, 2.4, 0, TAU); c.fill(); }
      coin(c, 0, -34, 7.5);
      for (const sd of [-1, 1]) { c.strokeStyle = '#05060a'; c.lineWidth = 4; c.beginPath(); c.moveTo(sd * 8, -46); c.lineTo(sd * 11, -58); c.stroke(); path(c, () => ell(c, sd * 11, -60, 5, 5)); ink(c, '#fff', 2); c.fillStyle = '#05060a'; c.beginPath(); c.arc(sd * 11 + 1.5, -60, 2, 0, TAU); c.fill(); }
      c.restore();
      return -66;
    },
    cinderpup(c, t, ph) {
      const b = Math.abs(Math.sin(ph * TAU)) * 3;
      legs(c, 2, -22, 16, -14, 14, ph, '#2a2230', 6);
      c.save(); c.translate(0, -b);
      // flame tail
      const fl = Math.sin(t * 14) * 3;
      path(c, () => { c.moveTo(-26, -26); c.quadraticCurveTo(-46, -30, -50 + fl, -52); c.quadraticCurveTo(-40, -40, -34, -44); c.quadraticCurveTo(-36, -34, -26, -32); }); ink(c, '#ff7a1e', 2.5);
      glow(c, -44, -44, 26, '#ff7a1e', 0.6);
      path(c, () => ell(c, -2, -28, 28, 15)); ink(c, '#2a2230', 3.5);
      c.strokeStyle = '#ff9a3c'; c.lineWidth = 2; c.shadowColor = '#ff7a1e'; c.shadowBlur = 8;
      c.beginPath(); c.moveTo(-16, -36); c.lineTo(-8, -28); c.lineTo(-2, -34); c.lineTo(6, -24); c.stroke(); c.shadowBlur = 0;
      path(c, () => ell(c, 26, -40, 15, 12)); ink(c, '#332838', 3);
      path(c, () => { c.moveTo(18, -48); c.lineTo(14, -62); c.lineTo(26, -50); c.closePath(); }); ink(c, '#2a2230', 2.5);
      path(c, () => { c.moveTo(30, -50); c.lineTo(34, -63); c.lineTo(38, -48); c.closePath(); }); ink(c, '#2a2230', 2.5);
      c.fillStyle = '#ffcc4d'; c.shadowColor = '#ff7a1e'; c.shadowBlur = 10; c.beginPath(); c.ellipse(31, -42, 3.5, 2.6, 0, 0, TAU); c.fill(); c.shadowBlur = 0;
      c.restore();
      legs(c, 2, -16, 22, -14, 14, ph + 0.5, '#3a2f40', 6);
      return -66;
    },
    voltbug(c, t, ph) {
      const b = Math.sin(ph * TAU * 3) * 1;
      legs(c, 3, -20, 18, -14 + b, 16, ph, '#3b2660', 3.5);
      c.save(); c.translate(0, b);
      path(c, () => ell(c, -4, -28, 30, 18)); ink(c, '#5a3a8c', 3.5);
      c.save(); c.beginPath(); ell(c, -4, -28, 30, 18); c.clip(); c.fillStyle = 'rgba(0,0,0,.35)'; c.fillRect(-40, -24, 80, 30); c.fillStyle = 'rgba(220,190,255,.28)'; c.fillRect(-26, -44, 30, 5); c.restore();
      c.strokeStyle = '#05060a'; c.lineWidth = 2.5; c.beginPath(); c.moveTo(-4, -46); c.lineTo(-4, -12); c.stroke();
      path(c, () => ell(c, 26, -30, 11, 10)); ink(c, '#3b2660', 3);
      for (const [hx, hy] of [[28, -52], [38, -48]]) {
        c.strokeStyle = '#05060a'; c.lineWidth = 5; c.beginPath(); c.moveTo(28, -36); c.lineTo(hx, hy); c.stroke();
        c.strokeStyle = '#c9a36a'; c.lineWidth = 3; c.stroke();
        c.fillStyle = '#e8d8ff'; c.shadowColor = '#c48cff'; c.shadowBlur = 12; c.beginPath(); c.arc(hx, hy, 3.4, 0, TAU); c.fill(); c.shadowBlur = 0;
      }
      if (Math.sin(t * 9) > 0.2) { c.strokeStyle = '#e8d8ff'; c.lineWidth = 1.6; c.shadowColor = '#c48cff'; c.shadowBlur = 10; c.beginPath(); c.moveTo(28, -52); c.lineTo(32, -56); c.lineTo(34, -50); c.lineTo(38, -48); c.stroke(); c.shadowBlur = 0; }
      glow(c, 33, -50, 22, '#c48cff', 0.5);
      c.fillStyle = '#c48cff'; c.beginPath(); c.arc(31, -31, 2.6, 0, TAU); c.fill();
      c.restore();
      return -64;
    },
    frostfang(c, t, ph) {
      const s = Math.sin(ph * TAU), b = Math.max(0, s) * 4;
      legs(c, 2, -24, 18, -12, 12, ph, '#9cc9e0', 5);
      c.save(); c.translate(0, -b);
      path(c, () => { c.moveTo(-28, -22); c.quadraticCurveTo(-50, -18 + s * 4, -56, -34); c.quadraticCurveTo(-46, -26, -30, -30); }); ink(c, '#d8f2ff', 2.5);
      path(c, () => ell(c, -4, -24, 30, 11, -0.05)); ink(c, '#d8f2ff', 3.5);
      c.save(); c.beginPath(); ell(c, -4, -24, 30, 11, -0.05); c.clip(); c.fillStyle = 'rgba(70,120,160,.35)'; c.fillRect(-40, -22, 80, 20); c.restore();
      path(c, () => ell(c, 26, -32, 13, 10)); ink(c, '#e8f8ff', 3);
      for (let i = 0; i < 4; i++) { const x = -14 + i * 10; path(c, () => { c.moveTo(x - 4, -33); c.lineTo(x + 2, -48 - (i % 2) * 6); c.lineTo(x + 6, -33); c.closePath(); }); ink(c, '#7fdcff', 2); }
      glow(c, 0, -40, 26, '#7fdcff', 0.4);
      c.fillStyle = '#05060a'; c.beginPath(); c.arc(30, -35, 2.4, 0, TAU); c.fill();
      coin(c, 39, -27, 5.5);
      c.restore();
      legs(c, 2, -18, 24, -12, 12, ph + 0.5, '#b8e0f2', 5);
      return -62;
    },
  };
  function drawCreature(c, id, t, x, y, scale, o) {
    o = o || {};
    if (drawFromCreaturesJs(c, id, t, x, y, scale, o)) return;
    const f = PLACEHOLDER[id] || PLACEHOLDER.rustclaw;
    c.save(); c.translate(x, y); c.scale(scale, scale);
    c.fillStyle = 'rgba(0,0,0,.45)'; c.beginPath(); c.ellipse(0, 2, 34, 7, 0, 0, TAU); c.fill();
    const top = f(c, t, (t * 1.7) % 1);
    if (o.hp !== false) hpBar(c, 0, top - 8);
    c.restore();
  }
  window.SliverUIArt = { drawCreature };

  // ---------------------------------------------------------------- icons (SVG strings, original)
  function medalSVG(a, done) {
    const col = achColor(a), m = achMatch(a);
    const glyph = m.kind === 'element'
      ? { electric: '<path d="M44 14 L28 42 H40 L34 66 L54 34 H42 Z"/>', fire: '<path d="M40 12 C52 28 60 36 56 50 C54 60 46 66 40 66 C32 66 24 60 24 50 C24 40 32 36 34 26 C38 34 40 36 42 40 C46 30 44 22 40 12 Z"/>',
        ice: '<path d="M40 12 V68 M16 26 L64 54 M64 26 L16 54 M34 16 L40 22 L46 16 M34 64 L40 58 L46 64" fill="none" stroke-width="6" stroke-linecap="round"/>', none: '<circle cx="40" cy="40" r="14"/>' }[m.element] || '<path d="M18 52 L46 24 L52 30 L24 58 Z"/><path d="M62 52 L34 24 L28 30 L56 58 Z"/>'
      : '<path d="M18 52 L46 24 L52 30 L24 58 Z"/><path d="M62 52 L34 24 L28 30 L56 58 Z"/><circle cx="49" cy="27" r="6"/><circle cx="31" cy="27" r="6"/>';
    return `<svg class="medal" viewBox="0 0 80 80" aria-hidden="true"><defs><radialGradient id="mg${a.id}" cx=".35" cy=".3"><stop offset="0" stop-color="${done ? col : '#3a4560'}" stop-opacity=".95"/><stop offset="1" stop-color="#0b1020"/></radialGradient></defs>
      <path d="M40 3 L72 20 V60 L40 77 L8 60 V20 Z" fill="url(#mg${a.id})" stroke="${done ? col : '#2c3b63'}" stroke-width="3"/>
      <path d="M40 10 L66 24 V56 L40 70 L14 56 V24 Z" fill="none" stroke="rgba(0,0,0,.6)" stroke-width="2"/>
      <g fill="${done ? '#fff' : '#5d6888'}" stroke="${done ? '#fff' : '#5d6888'}" stroke-linejoin="round" style="${done ? `filter:drop-shadow(0 0 6px ${col})` : ''}">${glyph}</g></svg>`;
  }
  function lifeSVG(col) {
    return `<svg class="life" viewBox="0 0 40 40"><path d="M6 31 C6 18 12 12 20 12 C28 12 34 18 34 31 Z" fill="${col}" stroke="#05060a" stroke-width="3"/><circle cx="15" cy="23" r="3" fill="#fff" stroke="#05060a" stroke-width="1.5"/><circle cx="25" cy="23" r="3" fill="#fff" stroke="#05060a" stroke-width="1.5"/><rect x="9" y="3" width="22" height="6" fill="#141823" stroke="#05060a" stroke-width="1.5" transform="skewX(-12) translate(1 0)"/><rect x="10.5" y="4.5" width="3" height="3" fill="#ff2b3a"/></svg>`;
  }
  const LOCK = '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M7 10V7a5 5 0 0 1 10 0v3" fill="none" stroke="#cfd6ea" stroke-width="2.2"/><rect x="4.5" y="10" width="15" height="11" rx="2.5" fill="#cfd6ea"/></svg>';

  // ---------------------------------------------------------------- live previews (creature canvases)
  const previews = new Set();
  function preview(cv, id, opts) { const p = { cv, id, t: Math.random() * 3, opts: opts || {} }; previews.add(p); return p; }
  function sizeCanvas(cv, h) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2), w = cv.clientWidth, hh = h || cv.clientHeight;
    if (!w || !hh) return false;
    const W = Math.round(w * dpr), H = Math.round(hh * dpr);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    return true;
  }
  function drawPreview(p) {
    const cv = p.cv; if (!cv.isConnected || !cv.offsetParent) return;
    if (!sizeCanvas(cv)) return;
    const c = cv.getContext('2d'), W = cv.width, H = cv.height, cr = CRE[p.id] || CREATURES[0];
    c.setTransform(1, 0, 0, 1, 0, 0);
    const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#0d1428'); g.addColorStop(0.62, '#0a0f1e'); g.addColorStop(1, '#05070d'); c.fillStyle = g; c.fillRect(0, 0, W, H);
    // ground with scrolling lane tiles
    const gy = H * 0.74, sc = H / 210;
    c.fillStyle = '#101830'; c.fillRect(0, gy, W, H - gy);
    c.strokeStyle = 'rgba(120,150,220,.12)'; c.lineWidth = 1.5 * sc;
    const off = (p.t * 60 * sc) % (40 * sc);
    for (let x = -off; x < W + 40 * sc; x += 40 * sc) { c.beginPath(); c.moveTo(x, gy); c.lineTo(x - 30 * sc, H); c.stroke(); }
    c.strokeStyle = 'rgba(120,150,220,.25)'; c.beginPath(); c.moveTo(0, gy); c.lineTo(W, gy); c.stroke();
    glow(c, W / 2, gy, 110 * sc, cr.col, p.opts.locked ? 0.12 : 0.35);
    if (p.opts.locked) {
      // mystery silhouette: draw offscreen, flood with ink, add a rim of the creature's power colour
      const off = p.off || (p.off = document.createElement('canvas'));
      if (off.width !== W || off.height !== H) { off.width = W; off.height = H; }
      const o = off.getContext('2d'); o.setTransform(1, 0, 0, 1, 0, 0); o.globalCompositeOperation = 'source-over'; o.clearRect(0, 0, W, H);
      drawCreature(o, p.id, p.t, W / 2, gy + 4 * sc, sc * 1.25, { hp: false, light: false });
      o.globalCompositeOperation = 'source-in'; o.fillStyle = '#04060c'; o.fillRect(0, 0, W, H);
      c.save(); c.shadowColor = cr.col; c.shadowBlur = 14 * sc; c.globalAlpha = 0.9; c.drawImage(off, 0, 0); c.restore();
      c.drawImage(off, 0, 0);
    } else drawCreature(c, p.id, p.t, W / 2, gy + 4 * sc, sc * 1.25, { hp: true });
    const v = c.createRadialGradient(W / 2, H * 0.55, H * 0.3, W / 2, H * 0.55, W * 0.75); v.addColorStop(0, 'rgba(0,0,0,0)'); v.addColorStop(1, 'rgba(0,0,0,.6)'); c.fillStyle = v; c.fillRect(0, 0, W, H);
  }

  // title / menu background: night lane, a parade of creeps and Harvester bolts
  const bg = { cv: $('#bg'), t: 0, bolts: [] };
  function drawBg(dt) {
    const cv = bg.cv; if (!sizeCanvas(cv, innerHeight)) return;
    const c = cv.getContext('2d'), W = cv.width, H = cv.height, s = H / 900;
    bg.t += dt;
    c.setTransform(1, 0, 0, 1, 0, 0);
    const hz = H * 0.58;
    const sky = c.createLinearGradient(0, 0, 0, hz); sky.addColorStop(0, '#060912'); sky.addColorStop(1, '#141d3c'); c.fillStyle = sky; c.fillRect(0, 0, W, hz);
    const gr = c.createLinearGradient(0, hz, 0, H); gr.addColorStop(0, '#111a33'); gr.addColorStop(1, '#070a12'); c.fillStyle = gr; c.fillRect(0, hz, W, H - hz);
    // perspective lane lines
    c.strokeStyle = 'rgba(120,150,220,.10)'; c.lineWidth = 2 * s;
    for (let i = -12; i <= 12; i++) { c.beginPath(); c.moveTo(W / 2 + i * 40 * s, hz); c.lineTo(W / 2 + i * 260 * s, H); c.stroke(); }
    for (let k = 0; k < 9; k++) { const f = ((k + (bg.t * 0.35) % 1) / 9) ** 2, y = hz + (H - hz) * f; c.globalAlpha = 0.5 * f + 0.05; c.beginPath(); c.moveTo(0, y); c.lineTo(W, y); c.stroke(); }
    c.globalAlpha = 1;
    // distant tower silhouettes
    c.fillStyle = '#0a0f1f';
    for (const [x, h] of [[0.08, 170], [0.92, 200], [0.78, 120], [0.22, 110]]) { c.beginPath(); c.moveTo(W * x - 26 * s, hz); c.lineTo(W * x - 16 * s, hz - h * s); c.lineTo(W * x, hz - (h + 30) * s); c.lineTo(W * x + 16 * s, hz - h * s); c.lineTo(W * x + 26 * s, hz); c.fill(); glow(c, W * x, hz - (h + 18) * s, 30 * s, '#ff3348', 0.35); }
    // parade
    const y = hz + (H - hz) * 0.55;
    CREATURES.forEach((cr, i) => {
      const x = ((bg.t * 70 * s + i * W / 4) % (W + 300 * s)) - 150 * s;
      glow(c, x, y - 30 * s, 90 * s, cr.col, 0.18);
      drawCreature(c, save.unlocked.includes(cr.id) ? cr.id : cr.id, bg.t + i, x, y, 1.5 * s, { hp: true });
    });
    // bolts from off-screen Harvesters
    if (Math.random() < dt * 0.9 && !save.settings.reducedMotion) {
      const els = Object.keys(ELEMENTS), el = els[Math.floor(Math.random() * els.length)], fromL = Math.random() < 0.5;
      bg.bolts.push({ x: fromL ? -50 : W + 50, y: hz + (H - hz) * (0.2 + Math.random() * 0.7), vx: (fromL ? 1 : -1) * (1100 + Math.random() * 900) * s, col: ELEMENTS[el].col, w: (10 + Math.random() * 10) * s });
    }
    for (const b of bg.bolts) {
      b.x += b.vx * dt;
      c.save(); c.globalCompositeOperation = 'lighter'; c.strokeStyle = b.col; c.lineCap = 'round';
      c.globalAlpha = 0.25; c.lineWidth = b.w * 1.6; c.beginPath(); c.moveTo(b.x, b.y); c.lineTo(b.x - Math.sign(b.vx) * 220 * s, b.y); c.stroke();
      c.globalAlpha = 1; c.fillStyle = b.col; c.shadowColor = b.col; c.shadowBlur = 24 * s; c.beginPath(); c.arc(b.x, b.y, b.w * 0.7, 0, TAU); c.fill(); c.restore();
    }
    bg.bolts = bg.bolts.filter(b => b.x > -400 && b.x < W + 400);
    const v = c.createRadialGradient(W / 2, H * 0.5, H * 0.3, W / 2, H * 0.5, W * 0.7); v.addColorStop(0, 'rgba(0,0,0,0)'); v.addColorStop(1, 'rgba(0,0,0,.65)'); c.fillStyle = v; c.fillRect(0, 0, W, H);
  }
  let lastFrame = performance.now();
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - lastFrame) / 1000); lastFrame = now;
    const still = save.settings.reducedMotion;
    if (!run.active) drawBg(still ? 0 : dt);
    for (const p of previews) { if (!still) p.t += dt; drawPreview(p); }
  }

  // ---------------------------------------------------------------- screens
  const SCREENS = { title: '#sTitle', menu: '#sMenu', drill: '#sDrill', creatures: '#sCreatures', achievements: '#sAch', settings: '#sSettings', account: '#sAccount', results: '#sResults', pause: '#sPause', confirm: '#sConfirm' };
  let current = 'title';
  const stack = [];
  function show(name) {
    for (const [k, sel] of Object.entries(SCREENS)) $(sel).classList.toggle('hidden', k !== name);
    current = name;
    const R = RENDER[name]; if (R) R();
    const first = $(SCREENS[name] + ' .mbtn, ' + SCREENS[name] + ' .btn.primary');
    if (first && name !== 'title') first.focus({ preventScroll: true });
  }
  function go(name) { if (current !== name) stack.push(current); show(name); sfx('click'); }
  function back() {
    let prev = stack.pop() || 'menu';
    if (prev === 'title' || prev === 'results' && current !== 'results') prev = 'menu';
    show(prev); sfx('click');
  }
  $$('[data-back]').forEach(b => b.addEventListener('click', back));

  // title
  function leaveTitle() { if (current === 'title') { stack.length = 0; show('menu'); sfx('start'); } }
  $('#sTitle').addEventListener('click', leaveTitle);

  // menu
  $$('#sMenu [data-go]').forEach(b => b.addEventListener('click', () => {
    const g = b.dataset.go;
    if (g === 'play') startRun({ mode: 'survival', survivalMode: save.settings.survivalMode });
    else go(g === 'achievements' ? 'achievements' : g);
  }));
  const showP = preview($('#showCv'), save.selected);
  function renderMenu() {
    const cr = CRE[save.selected] || CREATURES[0];
    showP.id = cr.id;
    $('#showcase').style.setProperty('--c', cr.col);
    $('#showName').innerHTML = `${cr.name}<span>${cr.name2}</span>`;
    $('#showDesc').textContent = cr.desc;
    $('#mCreaturesSub').textContent = `${save.unlocked.filter(id => CRE[id]).length} / ${CREATURES.length} unlocked · playing as ${cr.name + cr.name2}`;
    const done = ACHS.filter(a => save.achievements.includes(a.id)).length;
    const next = ACHS.filter(a => !save.achievements.includes(a.id)).sort((a, b) => (achProgress(b) / b.count) - (achProgress(a) / a.count))[0];
    $('#mAchSub').textContent = `${done} / ${ACHS.length} complete` + (next ? ` · next: ${next.name} ${fmt(Math.floor(achProgress(next)))} / ${fmt(next.count)}` : '');
    renderModes();
    const sm = SMODE[smodeOf(save.settings.survivalMode)], b = save.bests[survKey(sm.id)] || {};
    $('#menuBests').innerHTML = `<div class="b"><div class="lbl">${sm.name} best</div><div class="val">${fmt(b.score)}</div></div>
      <div class="b"><div class="lbl">Longest survival</div><div class="val">${fmtTime(b.time || 0, false)}</div></div>
      <div class="b"><div class="lbl">Total dodges</div><div class="val">${fmt(save.totals.dodges)}</div></div>`;
  }

  function renderModes() {
    const box = $('#mModes'); if (!box) return;
    const cur = smodeOf(save.settings.survivalMode);
    box.innerHTML = SMODES.map(m => `<button class="mode${m.id === cur ? ' on' : ''}" role="radio" aria-checked="${m.id === cur}" data-mode="${m.id}" title="${m.desc}">
      <span class="mn">${m.name}</span><span class="mx">${fmtMult(m.mult)} achievement pts</span><span class="mb">Best ${fmt((save.bests[survKey(m.id)] || {}).score)}</span></button>`).join('');
    $$('#mModes .mode').forEach(b => b.onclick = e => { e.stopPropagation(); save.settings.survivalMode = b.dataset.mode; save.settingsAt = Date.now(); persistSoon(); renderMenu(); sfx('click'); });
    $('#mPlaySub').textContent = `${SMODE[cur].name}: ${SMODE[cur].desc}`;
  }

  // drill
  let drillTab = 'electric';
  const drillSel = new Set();
  function elOf(s) { return normEl(s.element); }
  // projectiles whose kind the loaded sim.wasm can't run yet (game.supports) are shown but not selectable
  const playable = id => !(game && typeof game.supports === 'function') || game.supports(id);
  function specOf(s) {
    const ex = typeof s.extra === 'string' ? Object.fromEntries(s.extra.split(';').filter(x => x.includes('=')).map(x => x.split('='))) : (s.extra || {});
    const vol = +ex.volley > 1 ? ` · ×${ex.volley}` : '';
    if (s.kind === 'circle') return `AoE ${s.radius}u · ${s.delay}s delay${vol}`;
    if (s.kind === 'beam') return `Beam ${s.width}u · ${s.cast}s cast`;
    if (s.kind === 'ring') return `Cage ${s.radius}u · ${ex.duration || '?'}s`;
    if (s.kind === 'return') return `${fmt(s.speed)} u/s · returns${+ex.overshoot ? ' · global' : ''}`;
    if (s.kind === 'global') return `${fmt(s.speed)} u/s · global${vol}`;
    return `${fmt(s.speed)} u/s · ${s.width}u wide${vol}`;
  }
  function renderDrill() {
    const tabs = $('#drillTabs'); tabs.innerHTML = '';
    for (const [k, e] of [['all', { label: 'All', col: '#8b97b8' }]].concat(Object.entries(ELEMENTS))) {
      const n = k === 'all' ? SHOTS.length : SHOTS.filter(s => elOf(s) === k).length;
      if (!n) continue;
      const b = document.createElement('button');
      b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', drillTab === k); b.style.setProperty('--c', e.col); b.dataset.tab = k;
      b.innerHTML = `<span class="dot"></span>${e.label} <span style="opacity:.6">${n}</span>`;
      b.onclick = () => { drillTab = k; renderDrill(); sfx('click'); };
      tabs.appendChild(b);
    }
    const el = $('#drillElemental');
    if (drillTab !== 'all') {
      const e = ELEMENTS[drillTab], a = ACHS.find(x => achMatch(x).element === drillTab);
      el.innerHTML = `<div class="elem-card" style="--c:${e.col}"><div class="grow"><div class="t">Elemental drill: <span>${e.label}</span></div>
        <div class="s">Every ${e.label.toLowerCase()} projectile, mixed. ${a ? 'Counts toward <b>' + a.name + '</b>.' : ''}</div></div>
        ${a ? `<div class="prog"><div class="lbl"><span>${a.name}</span><span>${fmt(achProgress(a))} / ${fmt(a.count)}</span></div><div class="bar" style="--c:${e.col}"><i style="width:${achProgress(a) / a.count * 100}%"></i></div></div>` : ''}
        <button class="btn primary" id="drillElem">Start ${e.label} drill</button></div>`;
      const elIds = SHOTS.filter(s => elOf(s) === drillTab && playable(s.id)).map(s => s.id);
      $('#drillElem').disabled = !elIds.length;
      $('#drillElem').onclick = () => startRun({ mode: 'drill', drillIds: elIds, label: e.label + ' drill' });
    } else el.innerHTML = '';
    const grid = $('#shotGrid'); grid.innerHTML = '';
    for (const s of SHOTS.filter(s => drillTab === 'all' || elOf(s) === drillTab)) {
      const e = ELEMENTS[elOf(s)], b = document.createElement('button'), ok = playable(s.id);
      if (!ok) drillSel.delete(s.id);
      b.className = 'shot' + (ok ? '' : ' soon'); if (!ok) { b.setAttribute('aria-disabled', 'true'); b.title = 'Needs the next engine update'; } b.style.setProperty('--c', e.col); b.setAttribute('aria-pressed', drillSel.has(s.id)); b.dataset.id = s.id;
      const tier = clamp(s.tier || 1, 1, 5);
      const spec = specOf(s) + (ok ? '' : '</span><span class="soon-tag">soon');
      b.innerHTML = `<div class="nm">${s.name}</div><div class="src">speed profile from: ${s.source || '—'}</div>
        <div class="row"><span class="el el-${elOf(s)}">${e.label}</span><span class="spec">${spec}</span></div>
        <div class="tier" title="Difficulty tier ${tier}">${[1, 2, 3, 4, 5].map(i => `<i class="${i <= tier ? 'on' : ''}"></i>`).join('')}</div><div class="check">✓</div>`;
      b.onclick = () => { if (!ok) return; drillSel.has(s.id) ? drillSel.delete(s.id) : drillSel.add(s.id); b.setAttribute('aria-pressed', drillSel.has(s.id)); syncDrillCount(); sfx('click'); };
      grid.appendChild(b);
    }
    syncDrillCount();
  }
  const syncDrillMult = () => { const m = $('#drillMult'); if (m) m.textContent = fmtMult(drillMult(save.settings.drillDifficulty)) + ' pts'; };
  $('#drillDiff').oninput = e => { save.settings.drillDifficulty = clamp(+e.target.value, 0, 100); $('#drillDiffOut').textContent = save.settings.drillDifficulty; syncDrillMult(); };
  $('#drillDiff').onchange = () => persist();
  function syncDrillCount() {
    $('#drillDiff').value = save.settings.drillDifficulty; $('#drillDiffOut').textContent = save.settings.drillDifficulty; syncDrillMult();
    $('#drillCount').textContent = drillSel.size ? `${drillSel.size} selected: ${Array.from(drillSel).map(shotName).join(', ')}` : 'Pick one or more projectiles, or run an elemental drill.';
    $('#drillStart').disabled = !drillSel.size;
  }
  $('#drillClear').onclick = () => { drillSel.clear(); renderDrill(); };
  $('#drillStart').onclick = () => startRun({ mode: 'drill', drillIds: Array.from(drillSel), label: drillSel.size === 1 ? shotName(Array.from(drillSel)[0]) + ' drill' : 'Custom drill' });

  // creatures
  const crePreviews = [];
  function renderCreatures() {
    const grid = $('#creGrid');
    if (!grid.children.length) {
      for (const cr of CREATURES) {
        const b = document.createElement('button'); b.className = 'cre'; b.dataset.id = cr.id; b.style.setProperty('--c', cr.col);
        b.innerHTML = `<canvas></canvas><div class="lockico">${LOCK}</div><div class="badge"></div><div class="meta"><div class="name">${cr.name}<span>${cr.name2}</span></div><div class="desc">${cr.desc}</div><div class="foot"></div></div>`;
        b.onclick = () => {
          if (!save.unlocked.includes(cr.id)) { b.animate && !save.settings.reducedMotion && b.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-6px)' }, { transform: 'translateX(6px)' }, { transform: 'translateX(0)' }], { duration: 250 }); return; }
          save.selected = cr.id; persist(); renderCreatures(); sfx('click');
        };
        grid.appendChild(b);
        crePreviews.push(preview($('canvas', b), cr.id));
      }
    }
    for (const b of $$('.cre', grid)) {
      const cr = CRE[b.dataset.id], un = save.unlocked.includes(cr.id), sel = save.selected === cr.id;
      b.classList.toggle('locked', !un); b.classList.toggle('sel', sel);
      $('.lockico', b).classList.toggle('hidden', un);
      const p = crePreviews.find(p => p.id === cr.id); if (p) p.opts.locked = !un;
      $('.badge', b).innerHTML = cr.id === STARTER_ID ? '<span class="tag">Starter</span>' : (un ? '<span class="tag">Unlocked</span>' : '');
      const a = ACHS.find(x => x.unlocks === cr.id);
      let foot = '';
      if (!un && a) {
        const v = achProgress(a), m = achMatch(a), col = m.element ? (ELEMENTS[m.element] || ELEMENTS.physical).col : cr.col;
        foot = `<div class="unlock" style="--c:${col}"><div class="lbl"><span><b>${a.name}</b> ${fmt(v)} / ${fmt(a.count)}</span><span>${Math.floor(v / a.count * 100)}%</span></div><div class="bar"><i style="width:${v / a.count * 100}%"></i></div><div class="hint">${a.desc || ''}</div></div>`;
      } else foot = `<div class="pick">${sel ? '● Selected' : 'Click to play as ' + cr.name + cr.name2}</div>`;
      $('.foot', b).innerHTML = foot;
      b.setAttribute('aria-label', `${cr.name}${cr.name2}${un ? '' : ' (locked)'}${sel ? ' (selected)' : ''}`);
    }
  }

  // achievements
  function renderAch() {
    const list = $('#achList'); list.innerHTML = '';
    const order = ACHS.slice().sort((a, b) => (a.count >= 10000) - (b.count >= 10000) || a.count - b.count);
    for (const a of order) {
      const v = achProgress(a), done = save.achievements.includes(a.id), col = achColor(a), rw = achReward(a);
      const d = document.createElement('div'); d.className = 'ach' + (done ? ' done' : '') + (rw.type === 'badge' ? ' hardest' : ''); d.style.setProperty('--c', col); d.dataset.id = a.id;
      d.innerHTML = `${medalSVG(a, done)}<div class="body"><div class="t">${a.name}${rw.type === 'badge' ? ' <span class="tag">Hardest</span>' : ''}</div><div class="d">${a.desc || ''}</div>
        <div class="lbl"><span><b>${fmtPts(v)}</b> / ${fmt(a.count)} pts</span><span class="mx">${multNote()}</span><span>${done ? 'Complete' : Math.floor(v / a.count * 100) + '%'}</span></div>
        <div class="bar"><i style="width:${v / a.count * 100}%"></i></div><div class="rew">${done ? (rw.type === 'creature' ? '✓ ' + rw.label.replace('Unlocks', 'Unlocked') : '✓ Physical badge earned') : rw.label}</div></div>`;
      list.appendChild(d);
    }
  }
  // "Survival ×1.5 (Normal) · Drill ×1.5 (aim 50)" — what each dodge is worth right now
  function multNote() {
    const m = SMODE[smodeOf(save.settings.survivalMode)], aim = save.settings.drillDifficulty;
    return `Survival ${fmtMult(m.mult)} (${m.name}) · Drill ${fmtMult(drillMult(aim))} (aim ${aim})`;
  }
  function checkAchievements() {
    for (const a of ACHS) {
      if (save.achievements.includes(a.id) || achProgress(a) < a.count) continue;
      save.achievements.push(a.id);
      const rw = achReward(a);
      if (rw.type === 'creature' && !save.unlocked.includes(rw.id)) save.unlocked.push(rw.id);
      if (rw.type === 'badge' && !save.badges.includes(rw.id)) save.badges.push(rw.id);
      toast(a, rw);
      persist();
    }
  }
  function toast(a, rw) {
    const t = document.createElement('div'); t.className = 'toast'; t.style.setProperty('--c', achColor(a));
    t.innerHTML = `${medalSVG(a, true)}<div><div class="k">Achievement unlocked</div><div class="t">${a.name}</div><div class="d">${rw.type === 'creature' ? 'New creep: ' + CRE[rw.id].name + CRE[rw.id].name2 : 'Physical badge earned'}</div></div>`;
    $('#toasts').appendChild(t); sfx('unlock');
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 450); }, 4200);
  }

  // settings
  const KEYNAMES = { Space: 'Space', ShiftLeft: 'L-Shift', ShiftRight: 'R-Shift', ControlLeft: 'L-Ctrl', ControlRight: 'R-Ctrl', AltLeft: 'L-Alt', AltRight: 'R-Alt', Tab: 'Tab', Escape: 'Esc', Backquote: '`', CapsLock: 'Caps' };
  const keyName = code => KEYNAMES[code] || String(code).replace(/^Key|^Digit|^Numpad/, '').replace(/^Arrow/, '↑').replace(/[^\w↑]/g, '').slice(0, 6); // only letters/digits reach innerHTML
  let listening = null;
  function renderSettings() {
    const st = save.settings;
    $$('#setIndicator button').forEach(b => b.setAttribute('aria-checked', b.dataset.v === st.indicator));
    $('#setFlash').value = st.flashCd; $('#setFlashOut').textContent = st.flashCd + ' s';
    $('#setVol').value = Math.round(st.volume * 100); $('#setVolOut').textContent = Math.round(st.volume * 100) + '%';
    $('#setRM').checked = !!st.reducedMotion; $('#setRings').checked = !!st.rangeRings; if (!['auto', 'on', 'off'].includes(st.leftClickMove)) st.leftClickMove = st.leftClickMove === false ? 'off' : 'auto';
    $$('#setLeft button').forEach(b => b.setAttribute('aria-checked', b.dataset.v === st.leftClickMove));
    $('#setLeftHint').textContent = st.padDetected ? 'Trackpad detected: in Auto, any click moves. With a mouse, right-click moves.' : 'Auto: right-click moves with a mouse; on a trackpad, any click moves. Swipe two fingers once to let the game detect your trackpad.';
    const binds = [['Flash', 'flash0'], ['Flash (alt)', 'flash1'], ['Stop', 'stop'], ['Pause', 'pause']];
    $('#setBinds').innerHTML = binds.map(([lbl, k]) => {
      const code = k === 'flash0' ? st.flashKey[0] : k === 'flash1' ? st.flashKey[1] : k === 'stop' ? st.stopKey : 'Escape';
      return `<div class="bind"><span class="what">${lbl}</span><button class="key${k === 'pause' ? ' fixed' : ''}${listening === k ? ' listening' : ''}" data-bind="${k}">${listening === k ? 'press…' : keyName(code)}</button></div>`;
    }).join('');
    $$('#setBinds .key').forEach(b => b.onclick = () => { if (b.dataset.bind === 'pause') return; listening = b.dataset.bind; renderSettings(); });
    const u = cloudUser();
    $('#setSaveInfo').textContent = (u ? `Synced to ${u.email || u.name || 'your account'} (${CLOUD_LABEL[cloud.status] || cloud.status}). `
      : storageOk ? `Progress saved in this browser (v${SAVE_V}). ` : 'Storage is blocked here: progress lasts until you close the tab. ') + `${fmt(save.totals.dodges)} dodges over ${save.totals.runs} runs.`;
  }
  function applySettings(noSave) {
    document.body.classList.toggle('reduced', !!save.settings.reducedMotion);
    $('#hFlashKey').textContent = keyName(save.settings.flashKey[0]);
    if (game && typeof game.setSettings === 'function') try { game.setSettings(gameSettings()); } catch (e) { /* optional API */ }
    if (!noSave) persist();
  }
  // A user change to settings is stamped so the newest settings win when devices sync.
  function settingsChanged() { save.settingsAt = Date.now(); applySettings(); }
  $$('#setIndicator button').forEach(b => b.onclick = () => { save.settings.indicator = b.dataset.v; settingsChanged(); renderSettings(); sfx('click'); });
  $('#setFlash').oninput = e => { save.settings.flashCd = clamp(+e.target.value, 5, 300); $('#setFlashOut').textContent = save.settings.flashCd + ' s'; };
  $('#setFlash').onchange = settingsChanged;
  $$('.presets button').forEach(b => b.onclick = () => { save.settings.flashCd = +b.dataset.cd; settingsChanged(); renderSettings(); });
  $('#setVol').oninput = e => { save.settings.volume = clamp(+e.target.value / 100, 0, 1); $('#setVolOut').textContent = e.target.value + '%'; };
  $('#setVol').onchange = () => { settingsChanged(); sfx('dodge'); };
  $('#setRM').onchange = e => { save.settings.reducedMotion = e.target.checked; settingsChanged(); };
  $('#setRings').onchange = e => { save.settings.rangeRings = e.target.checked; settingsChanged(); };
  $$('#setLeft button').forEach(b => b.onclick = () => { save.settings.leftClickMove = b.dataset.v; settingsChanged(); renderSettings(); sfx('click'); });
  // Trackpad detection: browsers don't say which device clicked, but trackpads scroll in many small, smooth steps
  // (fractional or tiny deltas, sideways deltas, pinch = ctrl+wheel) while mouse wheels move in big even notches.
  (() => { let hits = 0;
    window.addEventListener('wheel', e => {
      if (save.settings.padDetected) return;
      const fine = e.deltaMode === 0 && (e.ctrlKey || Math.abs(e.deltaX) > 0 || e.deltaY % 1 !== 0 || (e.deltaY !== 0 && Math.abs(e.deltaY) < 8));
      if (fine && ++hits >= 3) { save.settings.padDetected = true; settingsChanged(); try { renderSettings(); } catch (_) {} }
    }, { passive: true });
  })();
  $('#setReset').onclick = () => confirmBox('Reset?', 'Delete all dodges, unlocks, badges and bests' + (cloudUser() ? ' on every device signed in to this account' : ' on this device') + '? Settings are kept. This cannot be undone.', () => {
    // epoch marks a deliberate reset, so the cloud merge (which otherwise keeps the max of everything) doesn't undo it.
    const st = save.settings, at = save.settingsAt; save = freshSave(); save.settings = st; save.settingsAt = at; save.epoch = Date.now(); persist(); if (Store) Store.flush(); stack.length = 0; show('menu');
  });
  function confirmBox(title, text, yes) {
    $('#cTitle').textContent = title; $('#cText').textContent = text;
    const prev = current; show('confirm');
    $('#cYes').onclick = () => { yes(); }; $('#cNo').onclick = () => show(prev);
  }

  // ---------------------------------------------------------------- run / HUD
  let game = null, gameReady = null;
  const run = { active: false, paused: false, opts: null, last: null, lastLives: 3, endHandled: false };
  function gameSettings() { const s = save.settings; return { indicator: s.indicator, flashKey: s.flashKey.slice(), stopKey: s.stopKey, flashCd: s.flashCd, volume: s.volume, reducedMotion: !!s.reducedMotion, rangeRings: !!s.rangeRings, leftClickMove: ['auto', 'on', 'off'].includes(s.leftClickMove) ? s.leftClickMove : (s.leftClickMove === false ? 'off' : 'auto'), padDetected: !!s.padDetected }; }
  function pickGame() {
    if (Q.has('stub') && window.SliverStubGame) return window.SliverStubGame;
    return window.SliverGame || window.SliverStubGame;
  }
  function sizeGame() { const cv = $('#game'); const dpr = Math.min(window.devicePixelRatio || 1, 2); cv.width = Math.round(innerWidth * dpr); cv.height = Math.round(innerHeight * dpr); }
  addEventListener('resize', () => { if (game && game.stub) sizeGame(); });
  function ensureGame() {
    if (gameReady) return gameReady;
    game = pickGame();
    if (!game) { gameReady = Promise.reject(new Error('no game module')); return gameReady; }
    if (game.stub) sizeGame();
    gameReady = Promise.resolve(game.init($('#game'))).then(() => {
      game.on('dodge', onDodge); game.on('near', onNear); game.on('hit', onHit); game.on('flash', onFlash); game.on('tick', onTick); game.on('runEnd', onRunEnd);
    });
    return gameReady;
  }
  function startRun(o) {
    const cr = save.unlocked.includes(save.selected) ? save.selected : STARTER_ID;
    const opts = { mode: o.mode, drillIds: o.drillIds || [], creature: cr, difficulty: o.difficulty != null ? o.difficulty : (o.mode === 'drill' ? save.settings.drillDifficulty / 100 : undefined), settings: gameSettings(), seed: (Math.random() * 2 ** 31) | 0 };
    if (o.mode === 'survival') opts.survivalMode = smodeOf(o.survivalMode || save.settings.survivalMode);
    // achievement weight per dodge: Survival by mode, Drill by the caster-aim slider (0..100)
    run.weight = o.mode === 'survival' ? SMODE[opts.survivalMode].mult : drillMult(Math.round((opts.difficulty != null ? opts.difficulty : 0.5) * 100));
    run.label = o.label || (o.mode === 'survival' ? 'Survival · ' + SMODE[opts.survivalMode].name : 'Drill');
    run.opts = opts;
    run.active = true; run.paused = false; run.endHandled = false; run.lastLives = 3; run.dodges = 0; run.hits = 0; run.lastMult = 1; run.tally = {}; run.lastEv = { score: 0, time: 0, lives: 3, streak: 0 };
    stack.length = 0;
    for (const sel of Object.values(SCREENS)) $(sel).classList.add('hidden');
    current = 'play';
    document.body.classList.add('playing');
    $('#hud').classList.remove('hidden');
    $('#hMode').textContent = run.label;
    $('#hAssisted').classList.toggle('hidden', opts.settings.indicator === 'off');
    $('#hCreature').textContent = CRE[cr].name + CRE[cr].name2;
    $('#hLives').innerHTML = [0, 1, 2].map(() => lifeSVG(CRE[cr].col)).join('');
    $('#hFlashKey').textContent = keyName(opts.settings.flashKey[0]);
    updateHud({ score: 0, streak: 0, lives: 3, time: 0, flashCd: 0 });
    sfx('start');
    ensureGame().then(() => game.start(opts)).catch(e => { console.error(e); endToMenu(); });
  }
  function pauseRun() { if (!run.active || run.paused) return; run.paused = true; try { game.pause(); } catch (e) { } show('pause'); }
  function resumeRun() { if (!run.active) return; run.paused = false; $('#sPause').classList.add('hidden'); current = 'play'; try { game.resume(); } catch (e) { } }
  function endToMenu() { run.active = false; document.body.classList.remove('playing'); $('#hud').classList.add('hidden'); stack.length = 0; show('menu'); }
  $('#hPauseBtn').onclick = pauseRun;
  $('#pResume').onclick = resumeRun;
  // stop() may not emit runEnd (the real module just tears down), so synthesize one from our own tally.
  function stopRun() {
    run.paused = false;
    // game.stop() emits runEnd itself (real game and stub); only synthesize one if it didn't. Compare opts so a
    // restart started from inside that runEnd isn't ended again here.
    const opts = run.opts, pending = run.active && !run.endHandled;
    try { game.stop(); } catch (e) { console.error(e); }
    if (pending && run.opts === opts && run.active && !run.endHandled) { const L = run.lastEv; onRunEnd({ type: 'runEnd', score: L.score, time: L.time, lives: L.lives, perAbility: run.tally, synthesized: true }); }
  }
  $('#pRestart').onclick = () => { run.restart = true; stopRun(); };
  $('#pQuit').onclick = () => stopRun();
  $('#pSettings').onclick = () => { stack.push('pause'); show('settings'); };

  // Same curve as game.js scoring: points x (1 + min(streak, 40) x 0.025), so x2.00 at a 40 streak.
  function mult(ev) { return ev.mult || ev.multiplier || 1 + Math.min(ev.streak || 0, 40) * 0.025; }
  function fmtTime(t, tenths = true) { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = t - m * 60; return m + ':' + (tenths ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0')); }
  function updateHud(ev) {
    if (ev.score != null) $('#hScore').textContent = fmt(ev.score);
    if (ev.streak != null) {
      $('#hStreak').textContent = ev.streak;
      const m = mult(ev), el = $('#hMult'); el.textContent = 'x' + m.toFixed(2);
      if (Math.floor(m * 4) > Math.floor(run.lastMult * 4) && !save.settings.reducedMotion) { el.classList.add('bump'); setTimeout(() => el.classList.remove('bump'), 150); }
      run.lastMult = m;
    }
    if (ev.time != null) $('#hTime').textContent = fmtTime(ev.time);
    if (ev.lives != null) {
      const lives = $$('#hLives .life');
      lives.forEach((l, i) => { const lost = i >= ev.lives; if (lost && !l.classList.contains('lost')) l.classList.add('lost', 'just'); l.classList.toggle('lost', lost); });
    }
    if (ev.flashCd != null) {
      const total = run.opts ? run.opts.settings.flashCd : 300, f = clamp(ev.flashCd / total, 0, 1);
      $('#hFlashArc').style.strokeDashoffset = (106.8 * f).toFixed(1);
      $('#hFlash').classList.toggle('cd', ev.flashCd > 0.05);
      $('#hFlashCd').textContent = ev.flashCd > 0.05 ? Math.ceil(ev.flashCd) + 's' : '';
    }
  }
  function popup(text, cls) {
    const box = $('#hPopups'); if (box.children.length > 4) box.firstChild.remove();
    const d = document.createElement('div'); d.className = 'pop ' + cls; d.textContent = text; box.appendChild(d); setTimeout(() => d.remove(), 900);
  }
  function tally(ev, k) {
    if (!ev.abilityId) return;
    const t = run.tally[ev.abilityId] || (run.tally[ev.abilityId] = { fired: 0, dodged: 0, hit: 0, near: 0, gapSum: 0 });
    if (k === 'near') { t.near++; return; }
    if (ev.pass == null || ev.pass <= 1) t.fired++;
    if (k === 'dodge') { t.dodged++; t.gapSum += ev.gap || 0; } else t.hit++;
  }
  function track(ev) { for (const k of ['score', 'time', 'lives', 'streak']) if (ev[k] != null) run.lastEv[k] = ev[k]; }
  const stubbed = () => !!(game && game.stub);
  function countDodge(ev) {
    const el = normEl(ev.element);
    const w = run.weight || 1;   // weighted achievement points (CFO: same counters, non-integer values allowed)
    save.dodgesByElement[el] = (save.dodgesByElement[el] || 0) + w;
    if (ev.abilityId) save.dodgesById[ev.abilityId] = (save.dodgesById[ev.abilityId] || 0) + w;
    save.totals.dodges++;
    run.dodges++;
    checkAchievements(); persistSoon();
  }
  function onDodge(ev) { if (!run.active) return; track(ev); tally(ev, 'dodge'); countDodge(ev); updateHud(ev); if (stubbed()) sfx('dodge'); }
  function onNear(ev) { if (!run.active) return; track(ev); tally(ev, 'near'); updateHud(ev); if (stubbed()) { popup('CLOSE CALL! ' + Math.round(ev.gap || 0) + 'u', 'near'); sfx('near'); } }
  function onHit(ev) {
    if (!run.active) return; track(ev); tally(ev, 'hit'); run.hits++; save.totals.hits++; updateHud(ev); if (ev.abilityId) popup(shotName(ev.abilityId) + ' got you', 'hit'); if (stubbed()) sfx('hit');
    if (!save.settings.reducedMotion) { document.body.classList.remove('hitflash'); void document.body.offsetWidth; document.body.classList.add('hitflash'); setTimeout(() => document.body.classList.remove('hitflash'), 460); }
  }
  function onFlash(ev) { if (!run.active) return; track(ev); updateHud(ev); if (stubbed()) { popup('FLASH', 'flash'); sfx('flash'); } }
  function onTick(ev) { if (!run.active) return; track(ev); updateHud(ev); }
  function onRunEnd(ev) {
    if (!run.active || run.endHandled) return;
    run.endHandled = true; run.active = false; if (ev.lives == null) ev.lives = run.lastEv.lives; if (!ev.perAbility || !Object.keys(ev.perAbility).length) ev.perAbility = run.tally; run.last = ev;
    document.body.classList.remove('playing'); $('#hud').classList.add('hidden');
    save.totals.runs++; save.totals.time += ev.time || 0;
    const key = run.opts.mode === 'survival' ? survKey(run.opts.survivalMode) : 'drill:' + run.opts.drillIds.slice().sort().join('|');
    const prev = save.bests[key] || { score: 0, time: 0 };
    run.newBest = (ev.score || 0) > prev.score;
    save.bests[key] = { score: Math.max(prev.score, ev.score || 0), time: Math.max(prev.time, ev.time || 0), at: Date.now() };
    persist(); if (Store) Store.flush();
    if (run.restart) { run.restart = false; const o = run.opts; startRun({ mode: o.mode, drillIds: o.drillIds, label: run.label, difficulty: o.difficulty, survivalMode: o.survivalMode }); return; }
    stack.length = 0; show('results');
  }

  // results
  function renderResults() {
    const ev = run.last || { score: 0, time: 0, perAbility: {} }, o = run.opts || { mode: 'survival', drillIds: [] };
    const dead = o.mode === 'survival' && ev.lives != null && ev.lives <= 0;
    $('#rTitle').textContent = dead ? 'Last-hit!' : o.mode === 'survival' ? 'Run ended' : 'Drill complete';
    $('#rTitle').classList.toggle('ok', !dead);
    $('#rSub').textContent = `${run.label || 'Survival'} · ${CRE[o.creature] ? CRE[o.creature].name + CRE[o.creature].name2 : ''}${o.settings && o.settings.indicator !== 'off' ? ' · assisted' : ''}`;
    $('#rScore').textContent = fmt(ev.score);
    $('#rTime').textContent = fmtTime(ev.time);
    const key = o.mode === 'survival' ? survKey(o.survivalMode) : 'drill:' + o.drillIds.slice().sort().join('|');
    $('#rBest').textContent = fmt((save.bests[key] || {}).score);
    $('#rNew').classList.toggle('hidden', !run.newBest);
    const rows = Object.entries(ev.perAbility || {}).map(([id, p]) => {
      const res = (p.dodged || 0) + (p.hit || 0);
      return { id, p, rate: res ? p.dodged / res : 1, res };
    }).filter(r => r.p.fired || r.res).sort((a, b) => a.rate - b.rate || (b.p.hit || 0) - (a.p.hit || 0) || b.p.fired - a.p.fired);
    const tD = rows.reduce((s, r) => s + (r.p.dodged || 0), 0), tR = rows.reduce((s, r) => s + r.res, 0);
    $('#rRate').textContent = tR ? Math.round(tD / tR * 100) + '%' : '—';
    const tb = $('#rTable tbody');
    tb.innerHTML = rows.length ? rows.map((r, i) => {
      const s = SHOT[r.id] || {}, el = normEl(s.element), pct = Math.round(r.rate * 100);
      const col = pct >= 90 ? '#5dff9a' : pct >= 70 ? '#ffcc4d' : '#ff2b3a';
      return `<tr class="${i < 3 && r.p.hit ? 'worst' : ''}" data-id="${r.id}"><td><div class="pn">${shotName(r.id)} <span class="el el-${el}">${ELEMENTS[el].label}</span></div>
        <div class="ps">${s.source ? 'speed profile from: ' + s.source : ''}</div></td>
        <td>${fmt(r.p.fired)}</td><td>${fmt(r.p.dodged)}</td><td>${fmt(r.p.hit)}</td>
        <td><div class="rate"><div class="bar" style="--c:${col}"><i style="width:${pct}%"></i></div>${r.res ? pct + '%' : '—'}</div></td>
        <td>${r.p.dodged ? Math.round((r.p.gapSum || 0) / r.p.dodged) + 'u' : '—'}</td><td>${fmt(r.p.near)}</td>
        <td><button class="drill1" data-id="${r.id}">Drill</button></td></tr>`;
    }).join('') : '<tr><td colspan="8" class="hint">No projectiles resolved this run.</td></tr>';
    $$('#rTable .drill1').forEach(b => b.onclick = () => startRun({ mode: 'drill', drillIds: [b.dataset.id], label: shotName(b.dataset.id) + ' drill' }));
    const worst = rows.filter(r => r.p.hit).slice(0, 3).map(r => r.id);
    $('#rDrillWorst').classList.toggle('hidden', !worst.length);
    $('#rDrillWorst').onclick = () => startRun({ mode: 'drill', drillIds: worst, label: 'Weak spots drill' });
  }
  $('#rMenu').onclick = () => { stack.length = 0; show('menu'); };
  $('#rAgain').onclick = () => { const o = run.opts || { mode: 'survival' }; startRun({ mode: o.mode, drillIds: o.drillIds, label: run.label, difficulty: o.difficulty, survivalMode: o.survivalMode }); };

  // ---------------------------------------------------------------- account (cloud save via web/cloud.js)
  const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function avatarHTML(u) {
    if (u && u.avatar && /^https:\/\//.test(u.avatar)) return `<img src="${esc(u.avatar)}" alt="" referrerpolicy="no-referrer">`;
    const ch = u ? (u.name || u.email || '?').trim().charAt(0).toUpperCase() : '';
    return ch ? esc(ch) : '<svg viewBox="0 0 40 40" width="22" height="22"><path d="M6 31 C6 18 12 12 20 12 C28 12 34 18 34 31 Z" fill="#8b97b8" stroke="#05060a" stroke-width="3"/></svg>';
  }
  function renderAcct() {
    const u = cloudUser(), st = cloud.status || 'local', chip = $('#acct');
    chip.dataset.st = u ? st : !cloud.configured ? 'local' : st === 'connecting' ? 'connecting' : 'guest';
    $('#acctAv').innerHTML = avatarHTML(u);
    $('#acctT').textContent = u ? (u.name || u.email) : 'Guest';
    $('#acctS').textContent = u ? CLOUD_LABEL[st] || st : cloud.configured ? (st === 'connecting' ? CLOUD_LABEL.connecting : CLOUD_LABEL.guest) : CLOUD_LABEL.local;
    chip.title = u ? 'Account: ' + (u.email || u.name) : cloud.configured ? 'Sign in to keep your progress on every device' : 'Progress is saved in this browser';
    if (current === 'account') renderAccount();
    if (current === 'settings') renderSettings();
  }
  function renderAccount() {
    const u = cloudUser(), on = !!cloud.configured;
    $('#sAccount').dataset.st = cloud.status;
    $('#accOff').classList.toggle('hidden', on);
    $('#accOut').classList.toggle('hidden', !on || !!u);
    $('#accIn').classList.toggle('hidden', !u);
    $('#accGoogle').classList.toggle('hidden', !cloud.google);
    $('#accEmailH').textContent = cloud.google ? 'Or get a sign-in link by email' : 'Get a sign-in link by email';
    $('#accSub').textContent = u ? 'Your progress follows you to any browser where you sign in.' : on ? 'Sign in to keep your progress on every device.' : 'Progress is saved in this browser.';
    if (u) {
      $('#accAv').innerHTML = avatarHTML(u);
      $('#accName').textContent = u.name ? `${u.name} · ${u.email}` : u.email;
      $('#accState').textContent = CLOUD_LABEL[cloud.status] || cloud.status;
    }
  }
  function accMsg(text, cls) { const m = $('#accMsg'); m.textContent = text; m.className = 'hint ' + (cls || ''); }
  $('#acct').onclick = () => go('account');
  $('#accGoogle').onclick = async () => { accMsg('Opening Google…'); const r = await Store.signIn('google'); if (!r.ok) accMsg(r.error, 'err'); };
  $('#accForm').onsubmit = async e => {
    e.preventDefault();
    const btn = $('#accSend'); btn.disabled = true; accMsg('Sending…');
    const r = await Store.signIn('email', $('#accEmail').value);
    btn.disabled = false;
    accMsg(r.ok ? 'Check your inbox and open the link in the browser you want to play in.' : r.error, r.ok ? 'ok' : 'err');
  };
  $('#accSignOut').onclick = async () => { await Store.signOut(); accMsg(''); renderAccount(); };
  // Cloud events: a merge may bring progress from another device. Fold it into what we hold in memory (never lose a dodge).
  function onCloud(ev) {
    cloud = ev;
    if (ev.data) {
      const merged = ev.replace ? ev.data : Store.merge(save, ev.data);
      const before = save;
      save = normalize(merged);
      applySettings(true);
      // only write back (and re-sync) if memory held progress the cloud copy didn't have
      if (ev.replace || !Store.same(save, normalize(ev.data))) persist();
      if (!run.active && !Store.same(save, before) && RENDER[current]) RENDER[current]();
      checkAchievements();
    }
    renderAcct();
  }

  const RENDER = { menu: renderMenu, drill: renderDrill, creatures: renderCreatures, achievements: renderAch, settings: renderSettings, account: renderAccount, results: renderResults };

  // ---------------------------------------------------------------- keyboard
  addEventListener('keydown', e => {
    if (listening) {
      e.preventDefault();
      if (e.code !== 'Escape') {
        const st = save.settings;
        if (listening === 'flash0') st.flashKey[0] = e.code; else if (listening === 'flash1') st.flashKey[1] = e.code; else if (listening === 'stop') st.stopKey = e.code;
        settingsChanged();
      }
      listening = null; renderSettings(); return;
    }
    if (current === 'title') { e.preventDefault(); leaveTitle(); return; }
    if (e.target && e.target.tagName === 'INPUT' && e.target.type === 'email') return;
    if (e.code === 'Escape') {
      if (current === 'play') { pauseRun(); e.preventDefault(); return; }
      if (current === 'pause') { resumeRun(); return; }
      if (current === 'settings' && run.active && run.paused) { show('pause'); return; }
      if (['drill', 'creatures', 'achievements', 'settings', 'account'].includes(current)) back();
    }
  });

  // ---------------------------------------------------------------- boot
  // Desktop-only: phones/tablets (touch-only, small screen) and browsers without WebAssembly get one friendly notice.
  function blockedReason() {
    if (Q.has('desktop')) return null; // escape hatch, e.g. a tablet with a mouse that reports badly
    const mm = q => { try { return !!(window.matchMedia && matchMedia(q).matches); } catch (e) { return false; } };
    const sw = (window.screen && Math.min(screen.width || 0, screen.height || 0)) || Math.min(innerWidth, innerHeight);
    if (mm('(pointer: coarse)') && !mm('(any-pointer: fine)') && sw <= 1100) return 'mobile';
    const stubOnly = Q.has('stub') && window.SliverStubGame;
    const wasmOk = typeof WebAssembly === 'object' && WebAssembly && typeof WebAssembly.instantiate === 'function';
    if (!wasmOk && !stubOnly) return 'wasm';
    return null;
  }
  function showBlocked(why) {
    if (why === 'wasm') {
      $('#doMsg').textContent = "This browser can't run Skillshot's game engine.";
      $('#doHint').textContent = 'Skillshot needs WebAssembly, which is missing or switched off here (for example by Lockdown Mode or a work security policy). Try an up-to-date Chrome, Edge, Firefox or Safari.';
    }
    for (const sel of Object.values(SCREENS)) $(sel).classList.add('hidden');
    $('#sDesktopOnly').classList.remove('hidden');
    document.body.classList.add('blocked');
    current = 'blocked';
  }
  applySettings();
  if (Store) Store.onChange(onCloud); else renderAcct();
  const blocked = blockedReason();
  if (blocked) showBlocked(blocked);
  else {
    show('title');
    ensureGame().catch(e => console.error(e));
  }
  requestAnimationFrame(frame);
  // test/debug hooks
  window.__sliverUI = {
    get save() { return save; }, go: n => (n === 'menu' ? (stack.length = 0, show('menu')) : go(n)), startRun, pauseRun, resumeRun,
    get game() { return game; }, get run() { return run; }, modes: SMODES, get current() { return current; }, blocked, achievements: () => ACHS.map(a => ({ id: a.id, progress: achProgress(a), count: a.count, done: save.achievements.includes(a.id) })), persist,
  };
})();

