#!/usr/bin/env bash
# Full build: Rust sim -> build/sim.wasm, C++ aim AI -> build/ai.wasm, Java data compiler -> web/data.js,
# then tools/bundle.mjs inlines everything into ./index.html (the repo root is what GitHub Pages serves) (with a fresh Content-Security-Policy).
# Needs: rustup target wasm32-unknown-unknown, clang 18+ with the wasm32 target, a JDK 17+, Node 20+.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build

echo "== sim (Rust)"
(cd engine/sim && cargo build --release --target wasm32-unknown-unknown --quiet)
cp engine/sim/target/wasm32-unknown-unknown/release/sliver_sim.wasm build/sim.wasm

echo "== aim AI (C++)"
clang++ --target=wasm32 -O2 -std=c++17 -nostdlib -fno-exceptions -fno-rtti -Wall -Wextra -Werror \
  -Wl,--no-entry -Wl,-z,stack-size=65536 -Wl,--initial-memory=131072 -Wl,--max-memory=131072 \
  -o build/ai.wasm engine/ai/ai.cpp

echo "== data (Java)"
java java/src/SkillshotCompiler.java data web/data.js

echo "== bundle"
node tools/bundle.mjs "${1:-.}"
