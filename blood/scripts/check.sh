#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
BLOOD="$(scripts/toolchain.sh)"
"$BLOOD" pkg fetch
"$BLOOD" check
"$BLOOD" lint
"$BLOOD" test
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
mkdir -p "$OUT/dist/bin"
"$BLOOD" build --release -o "$OUT/dist/bin/agents"
echo '{"version":"9.8.7"}' > "$OUT/package.json"
echo 'console.log(process.argv.slice(2).join("|")); process.exit(7)' > "$OUT/dist/index.js"
[[ "$("$OUT/dist/bin/agents" --version)" == 9.8.7 ]] || { echo "--version does not read package.json" >&2; exit 1; }
CODE=0
GOT="$("$OUT/dist/bin/agents" run 'two words' '')" || CODE=$?
[[ "$GOT" == 'run|two words|' && "$CODE" == 7 ]] || { echo "an unported command did not reach TypeScript: '$GOT', exit $CODE" >&2; exit 1; }
mkdir -p "$OUT/home/.agents/.system/.git" "$OUT/home/.agents/.cache"
GOT="$(HOME="$OUT/home" "$OUT/dist/bin/agents" devices list)" || CODE=$?
[[ "$GOT" == 'devices|list' ]] || { echo "devices list ran in Blood without a startup stamp: '$GOT'" >&2; exit 1; }
echo "{\"version\":\"9.8.7\",\"at\":$(( $(date +%s) * 1000 ))}" > "$OUT/home/.agents/.cache/startup-stamp.json"
HINT="$(HOME="$OUT/home" AGENTS_DISABLE_EVENT_LOG=1 AGENTS_DISABLE_PERF=1 "$OUT/dist/bin/agents" devices list)"
[[ "$HINT" == 'No devices.'* ]] && grep -qF "\"$HINT\"" ../cli/src/commands/ssh.ts || { echo "the no-devices hint is not TypeScript's: '$HINT'" >&2; exit 1; }
