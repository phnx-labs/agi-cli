#!/usr/bin/env bash
set -euo pipefail

BIN="${1:?usage: blood/scripts/verify.sh <binary> [version]}"
VERSION="${2:-9.8.7}"
[[ -x "$BIN" ]] || { echo "$BIN is missing or not executable" >&2; exit 1; }
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
mkdir -p "$OUT/dist/bin"
cp "$BIN" "$OUT/dist/bin/agents"
printf '{"version":"%s"}\n' "$VERSION" > "$OUT/package.json"
echo 'console.log(process.argv.slice(2).join("|")); process.exit(7)' > "$OUT/dist/index.js"
GOT="$("$OUT/dist/bin/agents" --version)" || { echo "$BIN does not start" >&2; exit 1; }
[[ "$GOT" == "$VERSION" ]] || { echo "$BIN --version printed '$GOT', not the package version $VERSION" >&2; exit 1; }
CODE=0
GOT="$("$OUT/dist/bin/agents" run 'two words' '')" || CODE=$?
[[ "$GOT" == 'run|two words|' && "$CODE" == 7 ]] || { echo "$BIN did not hand an unported command to TypeScript: '$GOT', exit $CODE" >&2; exit 1; }
