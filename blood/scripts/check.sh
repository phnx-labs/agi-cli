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
scripts/build.sh "$OUT/dist/bin/agents"
scripts/verify.sh "$OUT/dist/bin/agents"
mkdir -p "$OUT/home/.agents/.system/.git"
echo '{"version":"9.8.7"}' > "$OUT/package.json"
echo 'process.exit(7)' > "$OUT/dist/index.js"
HINT="$(HOME="$OUT/home" "$OUT/dist/bin/agents" devices list)"
[[ "$HINT" == 'No devices.'* ]] && grep -qF "\"$HINT\"" ../cli/src/commands/ssh.ts || { echo "the no-devices hint is not TypeScript's: '$HINT'" >&2; exit 1; }
