#!/usr/bin/env bash
# Rehearse the actual program and cross-check SDK outputs in Rust. No RPC.
set -euo pipefail
cd "$(dirname "$0")/.."
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
log="$scratch/test.log"
export QAVVI_GUARD_EVIDENCE_DIR="$scratch/observations"
manifest=programs/launch-guard/Cargo.toml
cargo test --locked --lib --manifest-path "$manifest"
cargo build-sbf --arch v3 --manifest-path "$manifest" -- --locked 2>&1 | tee "$log"
if grep -Ei 'overflows the maximum allowed frame space|stack offset .*exceeded' "$log"; then
  echo 'SBF stack frame overflow' >&2
  exit 1
fi
export SBF_OUT_DIR="$PWD/programs/launch-guard/target/deploy"
test -s "$SBF_OUT_DIR/qavvi_launch_guard.so"
node --input-type=module <<'JS'
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
const program=readFileSync(process.env.SBF_OUT_DIR+"/qavvi_launch_guard.so");
console.log("Local Launch Guard SBF",program.length,"bytes",createHash("sha256").update(program).digest("hex"));
JS
for name in launch_guard vote_registration typed_guard; do
  cargo test --locked --manifest-path programs/vault-tests/Cargo.toml --test "$name" -- --ignored --nocapture 2>&1 | tee "$log"
  grep -Eq 'test result: ok\. [1-9][0-9]* passed' "$log" || { echo "Missing $name tests" >&2; exit 1; }
done
node scripts/check-guard-reports.mjs "$QAVVI_GUARD_EVIDENCE_DIR" "$@"
