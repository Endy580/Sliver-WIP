// SLIVER — save layer (dev 3 / platform). Local cache first, optional Supabase cloud sync on top.
//
// API (window.SliverSave):
//   load()                 -> the locally cached save object (or null). Synchronous; never touches the network.
//   save(state)            -> writes the local cache now (returns true if storage worked) and queues a cloud push
//                             (debounced: at most one push every 10 s). save(state, { now: true }) pushes right away.
//   flush()                -> push any queued change now (call at run end).
//   signIn('google')       -> redirects to Google (only if the provider is enabled in Supabase).
//   signIn('email', email) -> sends a magic link. Resolves { ok, error? }.
//   signOut()              -> pushes pending progress, signs out. Local progress stays on this device.
//   onChange(cb)           -> cb({ status, user, configured, google, data? }). `data` is present when a cloud merge
//                             produced a save the UI should adopt (the UI should merge it with what it holds in memory,
//                             unless `replace` is set: a different account signed in, so take `data` as-is).
//   merge(a, b)            -> the conflict rule, exposed for the UI and tests.
//   status()               -> the last event object.
//
// With no SUPABASE_URL / SUPABASE_ANON_KEY (window.SLIVER_CONFIG), or if the CDN cannot be reached, everything runs
// in local mode. The anon key is public by design: Row Level Security in supabase/schema.sql is what protects data.
(function () {
  'use strict';
  const CFG = window.SLIVER_CONFIG || {};
  const URL_ = String(CFG.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const KEY = String(CFG.SUPABASE_ANON_KEY || '').trim();
  const CONFIGURED = /^https:\/\/[^/]+$/.test(URL_) && KEY.length > 20;
  // supabase-js v2, exact version (released 2026-11-19), copied from the npm package into vendor/ and served from this
  // site, so no third-party server can change it. Subresource Integrity still checks every byte.
  const SB_VERSION = '2.119.2';
  const SB_SRC = `./vendor/supabase-js-${SB_VERSION}.js`;
  const SB_SRI = 'sha384-A97u3Qnt9GZHURO9YJZRe7VQgGUeFzcv6I1oIGnUTxQrCxnpQMwR0/G8F2zt9abZ';
  const SAVE_KEY = 'sliver.save';          // same key ui.js always used, so existing local progress is kept
  const META_KEY = 'sliver.cloud';         // { owner: userId|null, dirty: bool }
  const PUSH_EVERY = 10000;

  // ------------------------------------------------------------ local cache
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function readJSON(k) { const r = lsGet(k); if (!r) return null; try { const d = JSON.parse(r); return d && typeof d === 'object' ? d : null; } catch (e) { return null; } }
  let meta = Object.assign({ owner: null, dirty: false }, readJSON(META_KEY) || {});
  const saveMeta = () => lsSet(META_KEY, JSON.stringify(meta));
  // A cache that exists but doesn't parse is kept aside (sliver.save.corrupt) instead of silently thrown away; play starts
  // fresh and, when signed in, the cloud copy is merged back in on the first sync.
  function readSave() {
    const raw = lsGet(SAVE_KEY);
    if (!raw) return null;
    const d = readJSON(SAVE_KEY);
    if (!d || Array.isArray(d)) { console.warn('SLIVER: local save was unreadable; kept a copy in sliver.save.corrupt'); lsSet(SAVE_KEY + '.corrupt', raw.slice(0, 300000)); lsSet(SAVE_KEY, ''); return null; }
    return migrate(sanitize(d));
  }

  // ------------------------------------------------------------ sanitizing (both the local cache and the cloud row are untrusted)
  const isObj = o => o && typeof o === 'object' && !Array.isArray(o);
  const clone = o => JSON.parse(JSON.stringify(o));
  const MAX_COUNT = 1e9;                 // no counter can exceed this (a billion dodges); negatives / NaN become 0
  const MAX_KEYS = 2000, MAX_LIST = 500, MAX_ID = 64, MAX_DEVICES = 64;
  const MAX_BYTES = 128 * 1024;          // a real save is a few KB; the database refuses > 256 KB (supabase/schema.sql)
  const okKey = k => typeof k === 'string' && k.length > 0 && k.length <= MAX_ID && k !== '__proto__';
  const count = v => { const n = +v; return Number.isFinite(n) ? Math.min(Math.max(n, 0), MAX_COUNT) : 0; };
  // Counters may hold fractional points (weighted achievement points: +1 / +1.5 / +2.5 per dodge by Survival mode).
  // Sums and differences of such values are snapped to a 1e-6 grid so float noise (0.1 + 0.2) never leaves a
  // phantom remainder in a device slot or makes two equal saves compare unequal.
  const snap = n => Math.round(n * 1e6) / 1e6;
  const SURVIVAL_MODES = ['beginner', 'normal', 'pro'];
  function cleanMap(m) {
    const out = {};
    if (isObj(m)) for (const k of Object.keys(m).slice(0, MAX_KEYS)) if (okKey(k)) out[k] = count(m[k]);
    return out;
  }
  const cleanList = l => Array.isArray(l) ? Array.from(new Set(l.filter(okKey))).slice(0, MAX_LIST) : [];
  // No future stamps: a corrupt far-future epoch would otherwise win every merge and swallow all progress made after it.
  function cleanStamp(v) { const n = +v; return Number.isFinite(n) && n > 0 ? Math.min(n, Date.now()) : 0; }
  function sanitize(d) {
    if (!isObj(d)) return null;
    const out = clone(d);
    for (const k of ['dodgesByElement', 'dodgesById', 'totals']) if (k in out) out[k] = cleanMap(out[k]);
    for (const k of ['unlocked', 'badges', 'achievements']) if (k in out) out[k] = cleanList(out[k]);
    if ('bests' in out) {
      const b = {};
      if (isObj(out.bests)) for (const k of Object.keys(out.bests).slice(0, MAX_KEYS)) if (okKey(k) && isObj(out.bests[k])) { const v = out.bests[k]; b[k] = { score: count(v.score), time: count(v.time), at: count(v.at) }; }
      out.bests = b;
    }
    for (const k of ['epoch', 'settingsAt']) if (k in out) out[k] = cleanStamp(out[k]);
    if ('devices' in out) {
      const devs = {};
      if (isObj(out.devices)) for (const id of Object.keys(out.devices).slice(0, MAX_DEVICES)) if (okKey(id) && isObj(out.devices[id])) devs[id] = slotOf(out.devices[id]);
      out.devices = devs; setFlat(out);
    }
    if ('selected' in out && !okKey(out.selected)) delete out.selected;
    if ('settings' in out && !isObj(out.settings)) delete out.settings;
    if (isObj(out.settings) && 'survivalMode' in out.settings && !SURVIVAL_MODES.includes(out.settings.survivalMode)) { out.settings = clone(out.settings); delete out.settings.survivalMode; }
    return out;
  }
  // Size cap: drop unknown top-level keys first, then per-shot counters, before giving up on a push.
  const KNOWN = ['devices', 'v', 'dodgesByElement', 'dodgesById', 'unlocked', 'badges', 'achievements', 'bests', 'settings', 'settingsAt', 'selected', 'totals', 'epoch'];
  const bytes = o => JSON.stringify(o).length;
  function capSize(d) {
    if (!d || bytes(d) <= MAX_BYTES) return d;
    const out = {}; for (const k of KNOWN) if (k in d) out[k] = d[k];
    if (bytes(out) > MAX_BYTES) out.dodgesById = {};
    return bytes(out) <= MAX_BYTES ? out : null;
  }

  // ------------------------------------------------------------ merge rule (never lose progress)
  function maxMap(a, b) {
    const out = Object.assign({}, isObj(a) ? a : {});
    if (isObj(b)) for (const [k, v] of Object.entries(b)) { const n = +v; if (Number.isFinite(n)) out[k] = Math.max(+out[k] || 0, n); }
    return out;
  }
  const union = (a, b) => Array.from(new Set([].concat(Array.isArray(a) ? a : [], Array.isArray(b) ? b : [])));
  function mergeBests(a, b) {
    const out = {};
    for (const src of [a, b]) if (isObj(src)) for (const [k, v] of Object.entries(src)) {
      if (!isObj(v)) continue;
      const p = out[k] || {};
      out[k] = { score: Math.max(+p.score || 0, +v.score || 0), time: Math.max(+p.time || 0, +v.time || 0), at: Math.max(+p.at || 0, +v.at || 0) };
    }
    return out;
  }

  // ------------------------------------------------------------ per-device counters (play on two devices adds up)
  // Counters live in `devices: { <slot id>: { dodgesByElement, dodgesById, totals } }`. Each device only ever raises
  // its own slot, merging takes the per-slot max (safe to repeat, order-free), and the flat counters the UI reads are
  // the sum of all slots. A save from before this change becomes one "legacy" slot. The slot id is this browser's
  // random device id plus a suffix that changes whenever the view is reset (sign-out, account switch), so a fresh view
  // never reuses a slot that already holds counts. (Bests and unlock lists are maxima/unions, so they need no slots.)
  const COUNTERS = ['dodgesByElement', 'dodgesById', 'totals'];
  const rand = n => { let s = ''; const a = new Uint8Array(n); try { crypto.getRandomValues(a); } catch (e) { for (let i = 0; i < n; i++) a[i] = Math.random() * 256; } for (const x of a) s += (x % 36).toString(36); return s; };
  let DEVICE = lsGet('sliver.device');
  if (!/^d_[a-z0-9]{6,24}$/.test(DEVICE || '')) { DEVICE = 'd_' + rand(10); lsSet('sliver.device', DEVICE); }
  const newSlot = () => DEVICE + '.' + rand(4);
  const slotId = () => { if (!meta.slot || meta.slot.indexOf(DEVICE) !== 0) { meta.slot = newSlot(); saveMeta(); } return meta.slot; };
  function slotOf(d) { const s = {}; for (const k of COUNTERS) s[k] = cleanMap(d && d[k]); return s; }
  function sumSlots(devs) {
    const out = slotOf(null);
    for (const slot of Object.values(devs || {})) for (const k of COUNTERS) for (const [n, v] of Object.entries((slot && slot[k]) || {})) out[k][n] = Math.min(snap((out[k][n] || 0) + count(v)), MAX_COUNT);
    return out;
  }
  function setFlat(d) { const s = sumSlots(d.devices); for (const k of COUNTERS) d[k] = s[k]; return d; }
  const hasDev = d => isObj(d) && isObj(d.devices);
  function migrate(d) { if (!isObj(d) || hasDev(d)) return d; const o = clone(d); o.devices = { legacy: slotOf(d) }; return setFlat(o); }
  // A save without slots (the UI's in-memory copy) next to one with slots: whatever it shows beyond the other slots'
  // total is this device's own progress.
  function attach(x, ref) {
    const out = clone(x), me = slotId();
    if ((+x.epoch || 0) !== (+ref.epoch || 0)) { out.devices = { [me]: slotOf(x) }; return setFlat(out); }
    const devs = clone(ref.devices), mine = devs[me] || slotOf(null), others = {};
    for (const id of Object.keys(devs)) if (id !== me) others[id] = devs[id];
    const rest = sumSlots(others), own = {};
    for (const k of COUNTERS) {
      const extra = {};
      for (const [n, v] of Object.entries(cleanMap(x[k]))) extra[n] = Math.max(0, snap(v - (rest[k][n] || 0)));
      own[k] = maxMap(mine[k], extra);
    }
    devs[me] = own; out.devices = devs;
    return setFlat(out);
  }
  function slotMax(a, b) {
    const out = clone(a);
    for (const [id, sl] of Object.entries(b)) { const p = out[id] || slotOf(null); out[id] = {}; for (const k of COUNTERS) out[id][k] = maxMap(p[k], sl[k]); }
    return out;
  }

  function merge(a, b) {
    a = sanitize(a); b = sanitize(b);
    if (!a) return b;
    if (!b) return a;
    if (hasDev(a) && !hasDev(b)) b = attach(b, a);
    else if (hasDev(b) && !hasDev(a)) a = attach(a, b);
    const newerSettings = (+b.settingsAt || 0) > (+a.settingsAt || 0) ? b : a;
    let out;
    const ea = +a.epoch || 0, eb = +b.epoch || 0;
    if (ea !== eb) {
      // "Reset progress" bumps epoch; the newer epoch's progress wins outright so a reset isn't undone by a max-merge.
      out = clone(ea > eb ? a : b);
    } else {
      out = Object.assign({}, clone(b), clone(a));   // unknown/future keys survive (a wins ties)
      if (hasDev(a)) { out.devices = slotMax(a.devices, b.devices); setFlat(out); }
      else {   // neither side has slots yet (old saves): best we can do is the per-counter max
        out.dodgesByElement = maxMap(a.dodgesByElement, b.dodgesByElement);
        out.dodgesById = maxMap(a.dodgesById, b.dodgesById);
        out.totals = maxMap(a.totals, b.totals);
      }
      out.unlocked = union(a.unlocked, b.unlocked);
      out.badges = union(a.badges, b.badges);
      out.achievements = union(a.achievements, b.achievements);
      out.bests = mergeBests(a.bests, b.bests);
      out.v = Math.max(+a.v || 0, +b.v || 0);
    }
    if (isObj(newerSettings.settings)) out.settings = clone(newerSettings.settings);
    out.settingsAt = Math.max(+a.settingsAt || 0, +b.settingsAt || 0);
    const sel = newerSettings.selected;
    if (typeof sel === 'string' && Array.isArray(out.unlocked) && out.unlocked.includes(sel)) out.selected = sel;
    return out;
  }
  // key-order-insensitive equality (merge and the UI build the same data with keys in different orders)
  const canon = v => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
    : isObj(v) ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v === undefined ? null : v);
  const same = (a, b) => canon(a) === canon(b);
  let latest = readSave();   // last state handed to save() (or read from the cache)
  let rev = 0;               // bumped by every save(), so a push can tell if progress arrived while it was in flight

  // ------------------------------------------------------------ status + listeners
  const listeners = [];
  let state = { status: CONFIGURED ? 'connecting' : 'local', user: null, configured: CONFIGURED, google: false };
  let emitting = 0;
  function emit(patch, data, replace) {
    state = Object.assign({}, state, patch);
    const ev = Object.assign({}, state); if (data) ev.data = data; if (replace) ev.replace = true;
    emitting++;
    try { for (const cb of listeners) { try { cb(ev); } catch (e) { console.error('SLIVER cloud listener', e); } } } finally { emitting--; }
  }
  function userInfo(u) {
    if (!u) return null;
    const m = u.user_metadata || {};
    return { id: u.id, email: u.email || '', name: m.full_name || m.name || '', avatar: m.avatar_url || m.picture || '' };
  }

  // ------------------------------------------------------------ cloud
  let sb = null, user = null, pushTimer = 0, lastPush = 0, pushing = null;
  function loadLib() {
    if (window.supabase && window.supabase.createClient) return Promise.resolve(window.supabase);
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = SB_SRC; s.integrity = SB_SRI; s.crossOrigin = 'anonymous'; s.async = true;
      const to = setTimeout(() => rej(new Error('CDN timeout')), 10000);
      s.onload = () => { clearTimeout(to); window.supabase && window.supabase.createClient ? res(window.supabase) : rej(new Error('CDN script had no createClient')); };
      s.onerror = () => { clearTimeout(to); rej(new Error('CDN unreachable')); };
      document.head.appendChild(s);
    });
  }
  function online() { return navigator.onLine !== false; }
  function setSynced() { emit({ detail: '', status: !user ? 'guest' : meta.dirty ? (online() ? 'syncing' : 'offline') : 'synced' }); }

  async function fetchRow() {
    const { data, error } = await sb.from('saves').select('data, updated_at').eq('user_id', user.id).maybeSingle();
    if (error) throw error;
    return data ? { data: data.data, at: data.updated_at } : null;
  }
  // Compare-and-swap: only overwrite the row we read (same updated_at, which the database sets on every write).
  // Returns false when another device wrote in between; the caller re-reads, re-merges and tries again.
  async function writeRow(d, prev) {
    if (!prev) {
      const { error } = await sb.from('saves').insert({ user_id: user.id, data: d });
      if (error) { if (error.code === '23505') return false; throw error; }
      return true;
    }
    const { data, error, status } = await sb.from('saves').update({ data: d }).eq('user_id', user.id).eq('updated_at', prev.at).select('updated_at');
    if (error && (status === 404 || status === 405)) {   // endpoint without PATCH (old test doubles): plain upsert
      const r = await sb.from('saves').upsert({ user_id: user.id, data: d }, { onConflict: 'user_id' });
      if (r.error) throw r.error; return true;
    }
    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
  }
  // read-merge-write, so another device's newer progress is folded in instead of overwritten
  async function pushNow() {
    if (!sb || !user) return;
    if (pushing) return pushing;
    pushing = (async () => {
      clearTimeout(pushTimer); pushTimer = 0;
      if (!online()) { emit({ status: 'offline' }); return; }
      emit({ status: 'syncing' });
      try {
        const startRev = rev, who = user.id;
        const local = latest;
        let merged = null;
        for (let attempt = 0; ; attempt++) {
          const row = await fetchRow();
          merged = capSize(merge(local, row ? migrate(sanitize(row.data)) : null));
          if (local && !merged) throw new Error('save too large to sync');
          if (!merged || (row && same(merged, row.data))) break;
          if (await writeRow(merged, row)) break;
          if (attempt >= 4) throw new Error('the save kept changing on another device');
          if (!user || user.id !== who) return;
        }
        if (!user || user.id !== who) return;          // signed out / switched account mid-push: don't touch the cache
        lastPush = Date.now();
        // save() ran while we were on the network: fold the newer local state in and keep it queued
        const fresh = rev !== startRev;
        const next = fresh ? merge(latest, merged) : merged;
        meta.dirty = fresh; saveMeta();
        if (next && !same(next, latest)) { latest = next; lsSet(SAVE_KEY, JSON.stringify(next)); emit({}, clone(next)); }
        if (fresh) schedule(0);
        setSynced();
      } catch (e) {
        console.warn('SLIVER: cloud sync failed, will retry', e && e.message || e);
        // e.g. the free Supabase project is paused: say so, keep playing and saving locally, keep retrying
        emit({ status: online() ? 'error' : 'offline', detail: online() ? 'Cloud paused, saving locally' : '' });
        schedule(30000);
      }
    })().finally(() => { pushing = null; });
    return pushing;
  }
  function schedule(delay) {
    if (!sb || !user || pushTimer) return;
    const wait = delay != null ? delay : Math.max(0, PUSH_EVERY - (Date.now() - lastPush));
    pushTimer = setTimeout(() => { pushTimer = 0; pushNow(); }, wait);
  }

  // Each account's progress is cached on this device under its user id when it isn't the one being played, so
  // nothing unsynced is ever thrown away: it's pushed the next time that account signs in here.
  const userKey = id => SAVE_KEY + '.u.' + id;
  function stash(id) { if (id) lsSet(userKey(id), JSON.stringify({ data: latest, dirty: !!meta.dirty })); }
  function unstash(id) { const c = readJSON(userKey(id)); lsSet(userKey(id), ''); return c && isObj(c.data) ? migrate(sanitize(c.data)) : null; }
  const prefsOnly = d => { const o = {}; if (d) for (const k of ['settings', 'settingsAt']) if (k in d) o[k] = clone(d[k]); return o; };
  function setView(d, replace) { latest = d; lsSet(SAVE_KEY, d ? JSON.stringify(d) : ''); rev++; emit({}, d ? clone(d) : {}, replace); }

  async function adoptUser(u) {
    const info = userInfo(u);
    if (user && info && user.id === info.id) return;
    const prev = meta.owner;
    user = info;
    if (!user) {
      if (prev) {
        // Signed out (or the session ended): park that account's progress, queued flag and all, under its id, and
        // give the guest a fresh view (settings kept).
        stash(prev);
        meta.owner = null; meta.dirty = false; meta.slot = newSlot(); saveMeta();
        setView(prefsOnly(latest), true);
      }
      emit({ status: 'guest', user: null }); return;
    }
    const cached = unstash(user.id);
    if (prev && prev !== user.id) {
      // Another account was active: park it, show this account's own cache (or nothing until the first sync).
      stash(prev);
      meta.slot = newSlot();
      setView(cached || prefsOnly(latest), true);
    } else if (cached) {
      // Guest -> account: what the guest played is merged into the account, together with its parked progress.
      setView(merge(latest, cached), false);
    }
    meta.owner = user.id; meta.dirty = true; saveMeta();
    emit({ status: 'syncing', user });
    await pushNow();
  }

  async function init() {
    if (!CONFIGURED) { emit({ status: 'local' }); return; }
    // Is Google turned on in Supabase? (public endpoint; decides whether the Google button shows)
    fetch(URL_ + '/auth/v1/settings', { headers: { apikey: KEY } }).then(r => r.ok ? r.json() : null)
      .then(s => { if (s && s.external && s.external.google) emit({ google: true }); }).catch(() => {});
    try {
      const lib = await loadLib();
      sb = lib.createClient(URL_, KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
    } catch (e) {
      console.warn('SLIVER: cloud library unavailable, playing local-only:', e.message);
      sb = null; emit({ status: 'local', configured: false });
      return;
    }
    sb.auth.onAuthStateChange((evt, session) => {
      // Defer: supabase-js warns against awaiting its own calls inside this callback.
      setTimeout(() => { adoptUser(session ? session.user : null); }, 0);
    });
    const { data } = await sb.auth.getSession();
    await adoptUser(data && data.session ? data.session.user : null);
    // Tidy the address bar after a magic-link / OAuth redirect.
    if (/access_token=|error_description=/.test(location.hash)) try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { }
  }

  addEventListener('online', () => { if (user) pushNow(); });
  // Back to this tab after a while: pick up progress made on another device.
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (!document.hidden && user && Date.now() - lastPush > 60000) pushNow(); });
  addEventListener('offline', () => { if (user) emit({ status: 'offline' }); });

  window.SliverSave = {
    load() { return latest ? clone(latest) : null; },
    save(s, opt) {
      s = sanitize(s);
      if (!s) return false;
      const base = hasDev(latest) ? latest : { devices: {}, epoch: s.epoch };
      let next;
      if ((+s.epoch || 0) < (+base.epoch || 0)) next = merge(s, latest);        // a stale copy can't undo a reset
      else {
        next = attach(s, base);
        if ((+s.epoch || 0) === (+base.epoch || 0) && latest) {                 // never drop unlocks/bests we already hold
          for (const k of ['unlocked', 'badges', 'achievements']) next[k] = union(s[k], latest[k]);
          next.bests = mergeBests(s.bests, latest.bests);
        }
      }
      const unchanged = latest && same(next, latest);
      latest = next; if (!unchanged) rev++;
      const ok = lsSet(SAVE_KEY, JSON.stringify(next));
      if (unchanged && !(opt && opt.now)) return ok;   // nothing new to sync
      if (sb && user) { meta.dirty = true; saveMeta(); if (opt && opt.now) pushNow(); else { schedule(emitting ? 0 : null); if (state.status === 'synced') emit({ status: online() ? 'syncing' : 'offline' }); } }
      return ok;
    },
    flush() { return meta.dirty && sb && user ? pushNow() : Promise.resolve(); },
    async signIn(kind, email) {
      if (!sb) return { ok: false, error: 'Cloud sync is not set up for this copy of Skillshot yet.' };
      const back = location.origin + location.pathname;
      try {
        if (kind === 'google') {
          const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: back } });
          if (error) throw error; return { ok: true };
        }
        if (kind === 'email') {
          email = String(email || '').trim();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'That email address does not look right.' };
          const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: back, shouldCreateUser: true } });
          if (error) throw error; return { ok: true };
        }
        return { ok: false, error: 'Unknown sign-in method.' };
      } catch (e) {
        const m = (e && e.message) || String(e);
        // Supabase's built-in mailer only emails the project's own team until custom SMTP is set up (docs/CEO_SETUP.md).
        if (/not authori[sz]ed/i.test(m)) return { ok: false, error: 'Email sign-in is not open to everyone yet. Please use Google for now.' };
        if (/rate limit|too many/i.test(m)) return { ok: false, error: 'Too many sign-in emails right now. Try again in a few minutes.' };
        return { ok: false, error: m };
      }
    },
    async signOut() {
      if (!sb) return;
      try { await pushNow(); } catch (e) { }
      clearTimeout(pushTimer); pushTimer = 0;
      // 'global' needs the server; offline, at least forget the session on this device so a reload stays signed out
      try { const { error } = await sb.auth.signOut(); if (error) throw error; } catch (e) { try { await sb.auth.signOut({ scope: 'local' }); } catch (e2) { } }
      await adoptUser(null);   // parks this account's progress (still queued if the last push failed) for its next sign-in
    },
    onChange(cb) { listeners.push(cb); try { cb(Object.assign({}, state)); } catch (e) { } return () => listeners.splice(listeners.indexOf(cb), 1); },
    status: () => Object.assign({}, state),
    merge,
    same,
    device: () => slotId(),
    _cfg: { version: SB_VERSION, src: SB_SRC, configured: CONFIGURED },
  };
  init().catch(e => { console.warn('SLIVER: cloud init failed, local-only', e); emit({ status: 'local' }); });
})();

