// SLIVER installable app + offline play (dev 3 / platform). Injected by tools/bundle.mjs after ui.js.
// Only on the hosted site: an https GitHub Pages origin (*.github.io) or a host listed in SLIVER_CONFIG.PWA_HOSTS
// (custom domain, or localhost for tests). Opened as a local file or in a preview frame, this does nothing at all.
// Also (everywhere, not only on the hosted site): when cloud saving fails while online (e.g. the free Supabase project is
// paused), the account chip says so ("Cloud paused, saving locally") using the detail web/cloud.js reports.
(function () {
  'use strict';
  const S = window.SliverSave;
  if (!S || !S.onChange) return;
  const apply = () => {
    const st = S.status();
    if (!st.user || st.status !== 'error' || !st.detail) return;
    for (const id of ['acctS', 'accState']) { const el = document.getElementById(id); if (el && el.textContent !== st.detail) el.textContent = st.detail; }
    const chip = document.getElementById('acct'); if (chip) chip.title = st.detail + '. Your progress is safe on this device and will sync when the cloud is back.';
  };
  S.onChange(apply);   // registered after ui.js, so it runs after the UI has drawn the chip
  const watch = () => { for (const id of ['acctS', 'accState']) { const el = document.getElementById(id); if (el) new MutationObserver(apply).observe(el, { childList: true, characterData: true, subtree: true }); } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch); else watch();
})();

(function () {
  'use strict';
  const CFG = window.SLIVER_CONFIG || {};
  const hosts = String(CFG.PWA_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const h = location.hostname.toLowerCase();
  const eligible = 'serviceWorker' in navigator && window.isSecureContext && /^https?:$/.test(location.protocol)
    && (h.endsWith('.github.io') || hosts.includes(h)) && window.top === window;
  if (!eligible) return;

  // manifest + icons are added here (not in the HTML) so the single-file build never points at files that aren't there
  const head = document.head;
  const add = (tag, attrs) => { const el = document.createElement(tag); for (const k in attrs) el.setAttribute(k, attrs[k]); head.appendChild(el); };
  add('link', { rel: 'manifest', href: 'manifest.webmanifest' });
  add('link', { rel: 'apple-touch-icon', href: 'icons/apple-touch-icon.png' });
  add('link', { rel: 'icon', sizes: '16x16 32x32 48x48', href: 'favicon.ico' }); // hand-tuned small sizes
  add('link', { rel: 'icon', type: 'image/png', sizes: '192x192', href: 'icons/icon-192.png' });
  if (!document.querySelector('meta[name="theme-color"]')) add('meta', { name: 'theme-color', content: '#0b1020' });

  // ------------------------------------------------------------ "New version" toast (matches the dark GUI)
  const css = `
  .sv-upd{position:fixed;left:50%;bottom:22px;transform:translate(-50%,140%);z-index:9999;display:flex;align-items:center;gap:14px;
    padding:10px 12px 10px 16px;background:#0e1424;border:2px solid #2c3b63;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.55),3px 3px 0 #000;
    color:#e9eefc;font:600 17px/1.1 "Barlow Condensed","Roboto Condensed","Arial Narrow",system-ui,sans-serif;letter-spacing:.3px;
    transition:transform .25s cubic-bezier(.2,.9,.3,1.2);pointer-events:auto}
  .sv-upd.on{transform:translate(-50%,0)}
  .sv-upd .dot{width:10px;height:10px;border-radius:50%;background:#5dff9a;box-shadow:0 0 10px #5dff9a}
  .sv-upd button{font:inherit;cursor:pointer;border-radius:8px;padding:6px 12px;border:2px solid #000}
  .sv-upd .go{background:#5dff9a;color:#05060a;text-transform:uppercase;letter-spacing:1px}
  .sv-upd .go:hover{filter:brightness(1.1)} .sv-upd .x{background:transparent;border-color:transparent;color:#8b97b8;padding:6px 8px}
  .sv-upd .x:hover{color:#e9eefc}
  @media (prefers-reduced-motion: reduce){.sv-upd{transition:none}}`;
  let toast = null;
  function showToast(worker) {
    if (toast) return;
    const st = document.createElement('style'); st.textContent = css; head.appendChild(st);
    toast = document.createElement('div'); toast.className = 'sv-upd'; toast.id = 'svUpdate'; toast.setAttribute('role', 'status');
    const dot = document.createElement('span'); dot.className = 'dot';
    const t = document.createElement('span'); t.textContent = 'New version of Skillshot';
    const go = document.createElement('button'); go.className = 'go'; go.id = 'svReload'; go.textContent = 'Reload';
    const x = document.createElement('button'); x.className = 'x'; x.setAttribute('aria-label', 'Later'); x.textContent = '✕';
    toast.append(dot, t, go, x); document.body.appendChild(toast);
    requestAnimationFrame(() => requestAnimationFrame(() => toast.classList.add('on')));
    go.onclick = () => {
      go.disabled = true; go.textContent = 'Reloading…';
      // save first (ui.js saves on pagehide too; flush pushes queued cloud progress)
      try { window.__sliverUI && window.__sliverUI.persist(); } catch (e) { }
      Promise.resolve(window.SliverSave && window.SliverSave.flush && window.SliverSave.flush()).catch(() => {})
        .finally(() => worker.postMessage({ type: 'SKIP_WAITING' }));
    };
    x.onclick = () => { toast.classList.remove('on'); };   // the update applies by itself next time the game is opened
  }

  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloading && toast) { reloading = true; location.reload(); } });

  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js', { scope: './' }).then(reg => {
      const watch = w => w && w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) showToast(w); });
      if (reg.waiting && navigator.serviceWorker.controller) showToast(reg.waiting);
      watch(reg.installing);
      reg.addEventListener('updatefound', () => watch(reg.installing));
      // look for a new deploy when the player comes back to the tab, and every 30 minutes
      const check = () => reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
      setInterval(check, 30 * 60 * 1000);
      window.SliverPWA = { registration: reg, check };
    }).catch(e => console.warn('SLIVER: offline mode unavailable', e && e.message || e));
  });
})();

