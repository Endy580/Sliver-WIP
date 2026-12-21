# SLIVER

Dodge League-style skillshots as a 1-HP lane creep. Original game, original art.

Play: https://endy580.github.io/Sliver-WIP/

## What's here

- `index.html` is the whole game in one file (the Rust sim and C++ aim AI are compiled to WebAssembly and inlined).
- `sw.js` and `manifest.webmanifest` let it install as an app and run offline after the first visit.

## Security

- No secret keys live in this repo. Never commit a Supabase `service_role` or `sb_secret_` key, a `.env` file, or any password.
- Cloud saves (optional) use only the Supabase *publishable* key, which is designed to ship in browser code. Every
  row is locked by Row Level Security: a signed-in player can read and write only their own save, and signed-out
  visitors can't touch the table at all.
- The game never builds SQL. All database calls go through supabase-js, which sends parameters, not query strings.
- A strict Content-Security-Policy only lets the game's own (hash-pinned) scripts run, and only lets the page talk
  to this site and Supabase. After changing any `<script>` block, run `python3 tools/csp.py index.html`.
