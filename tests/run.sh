#!/usr/bin/env bash
# All tests. Differential tests compare the rebuilt engine against the shipped v0.8.0 wasm, bit for bit.
set -euo pipefail
cd "$(dirname "$0")/.."
echo "== sim unit tests (Rust)";   (cd engine/sim && cargo test --release --quiet)
echo "== aim AI unit tests";       node --test tests/ai.test.mjs
echo "== data compiler";           tests/data.test.sh
echo "== sim differential";        node tests/sim.diff.mjs tests/reference/sim-0.8.0.wasm build/sim.wasm "${SIM_SCENARIOS:-300}"
echo "== aim AI differential";     node tests/ai.diff.mjs tests/reference/ai-0.8.0.wasm build/ai.wasm "${AI_AIMS:-5000}"
if [[ -d node_modules/puppeteer-core ]]; then echo "== browser smoke"; node tests/smoke.mjs; else echo "(skipping browser smoke: run npm install)"; fi
