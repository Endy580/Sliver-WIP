#!/usr/bin/env bash
# The data compiler must (1) reproduce web/data.js from the CSVs and (2) refuse bad rows.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
run() { java java/src/SkillshotCompiler.java "$@" 2>&1 | grep -v '_JAVA_OPTIONS\|JAVA_TOOL_OPTIONS' || true; }

run data "$tmp/data.js" >/dev/null
cmp -s "$tmp/data.js" web/data.js || { echo "FAIL: web/data.js is stale, run ./build.sh"; exit 1; }
echo "ok - data.js matches the CSVs"

bad() { # name, sed expression applied to skillshots.csv, expected message
  mkdir -p "$tmp/$1"; cp data/achievements.csv "$tmp/$1/"; sed "$2" data/skillshots.csv > "$tmp/$1/skillshots.csv"
  out=$(run "$tmp/$1" "$tmp/$1/out.js")
  if [[ -f "$tmp/$1/out.js" || "$out" != *"$3"* ]]; then echo "FAIL: $1 -> $out"; exit 1; fi
  echo "ok - rejects $1"
}
bad unknown-kind   '2s/,line,/,laser,/'       'kind must be one of'
bad negative-speed '2s/,1200,1200,/,-5,1200,/' 'outside'
bad not-a-number   '2s/,0.25,/,soon,/'        'is not a number'
bad duplicate-id   '3s/^grapple_fist/umbral_snare/' 'duplicate id'
bad script-in-id   '2s/^umbral_snare/<script>/' 'must be lowercase'
bad http-url       '2s/https:/http:/'          'url must start with https://'
