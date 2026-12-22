# Changelog

## 0.8.3 (2026-12-22)
- Accounts inactive for 3½ months are deleted automatically by a daily Supabase job (`supabase/inactive-account-cleanup.sql`). Privacy page says so.
- Privacy policy page (`privacy.html`), linked from the title screen.
- New Skillshot logo: outlined SVG wordmark with a cyan crosshair O on the title, menu and desktop-only screens.
- New app icons (regular and maskable), favicon and apple-touch icon. Full logo kit with sources in `brand/`.

## 0.8.2 (2026-12-22)
- Renamed to Skillshot (page and app title: Skillshot: Dodge Trainer). Internal ids and the save key stay `sliver`, so progress carries over.
- Cloud saves switched on (Supabase); supabase-js is served from this site instead of a CDN.

## 0.8.1 (2026-12-21)
- Source rebuilt after the original was lost: readable Rust sim, C++ aim AI and Java data compiler. Differential
  fuzzing (millions of sim steps, 200,000 aims) shows they match the shipped 0.8.0 engine bit for bit.
- New tests: Rust sim unit tests, aim AI unit tests, data compiler checks, browser smoke test (`tests/run.sh`).
- One-command build (`./build.sh`) with a strict Content-Security-Policy generated from the inlined scripts.
- Fix: the aim AI no longer hangs if it is ever given NaN or infinity.
- Fix: key-binding labels read from a save can't inject markup.
- Hosting: GitHub Pages, offline service worker, app manifest and icons.

## 0.8.0 (2026-12-21)
- Pro mode keeps ramping after 2:00: one more caster a minute up to 8 at 5:00, cast gaps shrink to 0.18 s.
