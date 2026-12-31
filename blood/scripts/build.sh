#!/usr/bin/env bash
set -euo pipefail

OUT="${1:?usage: blood/scripts/build.sh <output-binary>}"
[[ "$OUT" == /* ]] || OUT="$PWD/$OUT"
cd "$(dirname "$0")/.."
BLOOD="$(scripts/toolchain.sh)"
"$BLOOD" pkg fetch >/dev/null
mkdir -p "$(dirname "$OUT")"
BLOOD_CPU=generic MACOSX_DEPLOYMENT_TARGET=14.4 "$BLOOD" build --release -o "$OUT"
