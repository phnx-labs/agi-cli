#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
scripts/parity.sh
BLOOD="$(scripts/toolchain.sh)"
"$BLOOD" pkg fetch
"$BLOOD" check
"$BLOOD" lint
"$BLOOD" test
OUT="$(mktemp -d /tmp/blood.XXXXXX)"
trap 'rm -rf "$OUT"' EXIT
scripts/build.sh "$OUT/dist/bin/agents"
scripts/verify.sh "$OUT/dist/bin/agents"
mkdir -p "$OUT/home/.agents/.system/.git"
echo '{"version":"9.8.7"}' > "$OUT/package.json"
echo 'console.log(process.argv.slice(2).join("|")); process.exit(7)' > "$OUT/dist/index.js"
HINT="$(HOME="$OUT/home" "$OUT/dist/bin/agents" devices list)"
[[ "$HINT" == 'No devices.'* ]] && grep -qF "\"$HINT\"" ../cli/src/commands/ssh.ts || { echo "the no-devices hint is not TypeScript's: '$HINT'" >&2; exit 1; }
env -i PATH="$PATH" HOME="$OUT/home" AGENTS_SYNC_MACHINE_ID=alder AGENTS_DISABLE_EVENT_LOG=1 AGENTS_DISABLE_PERF=1 \
  node contract.mjs --fleet-fixture "$OUT/dist/bin/agents" testdata/fleet-list.json
node repos.test.mjs "$OUT/dist/bin/agents" "$OUT/repos"
env -i PATH="$PATH" HOME="$OUT/home" bun contract.mjs --ps "bun $PWD/../cli/src/index.ts" "$OUT/dist/bin/agents" --quick
python3 term.test.py "$OUT/dist/bin/agents" "$OUT/home"
