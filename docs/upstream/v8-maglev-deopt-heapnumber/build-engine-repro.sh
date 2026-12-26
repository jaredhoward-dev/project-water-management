#!/usr/bin/env bash
# Build the standalone engine reproduction of issue #973 (engine-audit.md V2):
# the engine as it was before the workaround (git d6b71ea83^) and its invented
# test catchment, bundled by esbuild into one file that runs with plain `node`.
#
#   heavy bash docs/upstream/v8-maglev-deopt-heapnumber/build-engine-repro.sh [out-dir]
#   node --stress-compaction --single-threaded-gc <out-dir>/engine-repro.cjs 40
#
# Needs the repo (for the old revision) and `pnpm install` (for esbuild) to
# build; the file it writes (about 850 KB) needs neither.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(git -C "$here" rev-parse --show-toplevel)
out=${1:-$(mktemp -d)}
mkdir -p "$out/old"
git -C "$root" archive 'd6b71ea83^' packages/engine/src | tar -x -C "$out/old"
cp "$here/engine-repro.entry.ts" "$out/entry.ts"
# ESBUILD names another esbuild binary (a checkout with no node_modules of its own).
${ESBUILD:-pnpm -C "$root/backend" exec esbuild} "$out/entry.ts" --bundle --platform=node --format=cjs --outfile="$out/engine-repro.cjs" --log-level=warning
echo "$out/engine-repro.cjs"
