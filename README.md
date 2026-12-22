# Skillshot: Dodge Trainer

Dodge League-style skillshots as a 1-HP lane creep. Original game, original art. (Code name: SLIVER.)

Play: https://endy580.github.io/Sliver-WIP/

## Layout

| Path | What |
| --- | --- |
| `index.html`, `sw.js`, `manifest.webmanifest`, `icons/` | The built game GitHub Pages serves (generated, don't edit) |
| `web/` | Game source: HTML shell, CSS, JavaScript, `config.json` |
| `engine/sim/` | Rust movement and collision sim, compiled to WebAssembly |
| `engine/ai/` | C++ aim AI, compiled to WebAssembly |
| `data/`, `java/` | Skillshot and achievement tables and the Java compiler that turns them into `web/data.js` |
| `tools/bundle.mjs` | Inlines everything into one `index.html` with a strict Content-Security-Policy |
| `tests/` | Unit, differential, data and browser tests |
| `docs/ABI.md` | How the JavaScript talks to the two engines |

## Build and test

Needs Rust with `wasm32-unknown-unknown`, clang 18+, JDK 17+, Node 20+ and Chrome for the browser test.

```
./build.sh          # builds both engines and data.js, writes index.html
npm install         # once, for the browser smoke test
tests/run.sh        # everything
```

## Security

- No secret keys live in this repo. Never commit a Supabase `service_role` or `sb_secret_` key, a `.env` file or a
  password. `tools/bundle.mjs` refuses to build with a secret key in `web/config.json`.
- Cloud saves use only the Supabase *publishable* key, which is designed to ship in browser code. Row Level
  Security limits every signed-in player to their own save; signed-out visitors can't touch the table.
- The game never builds SQL. All database calls go through supabase-js, which sends values as data.
- A strict Content-Security-Policy only lets the game's own hash-pinned scripts run and only lets the page talk to
  this site and Supabase. `./build.sh` regenerates it, so always build instead of editing `index.html`.
- `_config.yml` keeps the source folders out of the published site.
