#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
BLOOD="$(scripts/toolchain.sh)"
"$BLOOD" pkg fetch
"$BLOOD" check
"$BLOOD" lint
OUT="$(mktemp -d /tmp/blood.XXXXXX)"
NODE_TS="$(mktemp -d "$(cd ../cli && pwd)/.blood-ts-XXXXXX")"
trap 'rm -rf "$OUT" "$NODE_TS"' EXIT
mkdir -p "$OUT/dist/bin"
scripts/parity.sh &
parity=$!
"$BLOOD" test &
tests=$!
status=0
"$BLOOD" build --release -o "$OUT/dist/bin/agents" || status=$?
wait "$parity" || status=$?
wait "$tests" || status=$?
if ((status)); then exit "$status"; fi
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
env -i PATH="$PATH" HOME="$OUT/home" AGENTS_SYNC_MACHINE_ID=alder AGENTS_DISABLE_EVENT_LOG=1 AGENTS_DISABLE_PERF=1 \
  node contract.mjs --fleet-fixture "$OUT/dist/bin/agents" testdata/fleet-list.json
env -i PATH="$PATH" node --import "$PWD/../cli/node_modules/tsx/dist/loader.mjs" record.test.mjs "$OUT/dist/bin/agents"
node repos.test.mjs "$OUT/dist/bin/agents" "$OUT/repos"
env -i PATH="$PATH" HOME="$OUT/home" bun devices.test.mjs "$OUT/dist/bin/agents" &
device_check=$!
env -i PATH="$PATH" HOME="$OUT/home" bun contract.mjs --ps "bun $PWD/../cli/src/index.ts" "$OUT/dist/bin/agents" --quick &
ps_check=$!
env -i PATH="$PATH" HOME="$OUT/home" node --import "$PWD/../cli/node_modules/tsx/dist/loader.mjs" config_write.test.mjs "$OUT/dist/bin/agents" &
write_check=$!
env -i PATH="$PATH" HOME="$OUT/home" bun contract.mjs --feed "bun $PWD/../cli/src/index.ts" "$OUT/dist/bin/agents" --quick || status=$?
wait "$write_check" || status=$?
wait "$device_check" || status=$?
wait "$ps_check" || status=$?
if ((status)); then exit "$status"; fi
python3 term.test.py "$OUT/dist/bin/agents" "$OUT/home"
node lists.test.mjs --check "$OUT/dist/bin/agents" "$OUT/lists" "bun $PWD/../cli/src/index.ts"
bun build ../cli/src/index.ts --target=node --packages=external --outdir "$NODE_TS" >/dev/null
node inspect.test.mjs "$OUT/dist/bin/agents" "$OUT/inspect" "node $NODE_TS/index.js"
