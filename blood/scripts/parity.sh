#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
WORK="$(mktemp -d)"
NODE_TS="$(mktemp -d "$(cd ../cli && pwd)/.blood-ts-XXXXXX")"
trap 'rm -rf "$WORK" "$NODE_TS"' EXIT
cp -R testdata/home "$WORK/home"
mkdir -p "$WORK/home/.agents/.system/.git"
fail() { echo "TypeScript no longer prints what blood/testdata expects for agents $1" >&2; exit 1; }
run() {
  local code=0
  env -i PATH="$PATH" HOME="$WORK/home" AGENTS_SYNC_MACHINE_ID=alder AGENTS_CLI_DISABLE_AUTO_UPDATE=1 AGENTS_SKIP_MIGRATION=1 \
    bun ../cli/src/index.ts "$@" >"$WORK/out" 2>"$WORK/err" || code=$?
  [[ $code -eq 0 ]] || fail "$* (exit $code: $(head -c 400 "$WORK/err"))"
}
out() { [[ "$(<"$WORK/out")" == "$1" ]]; }
has() { grep -qF "$1" "$WORK/out"; }

env -i PATH="$PATH" HOME="$WORK/home" bun scripts/harness-parity.ts

VERSION="$(bun -e 'console.log(require("../cli/package.json").version)')"
for flag in --version -V; do
  run "$flag"
  out "$VERSION" || fail "$flag"
done

run projects list --json
diff testdata/projects.json "$WORK/out" >&2 || fail 'projects list --json'
[[ "$(<"$WORK/err")" == 'agents: warning: project alias "atlas" on "beacon" is the name of the live project "atlas"; ignoring it' ]] \
  || fail "projects list --json (stderr: $(<"$WORK/err"))"
run projects list
has '/srv/a-path-long-enough-that-the-table-has-to-c… example/beacon' || fail 'projects list'

run devices list --json --no-stats
diff testdata/devices.json "$WORK/out" >&2 || fail 'devices list --json --no-stats'
run devices list --no-stats
has '▸ alder            macos    192.0.2.10  offline  ← this machine  personal' || fail 'devices list --no-stats'
has '  birch            linux    builder@birch.example.test  online (relayed)  worker' || fail 'devices list --no-stats'

env -i PATH="$PATH" HOME="$WORK/home" bun config_write.test.mjs
env -i PATH="$PATH" HOME="$WORK/home" bun devices.test.mjs
run config get interactive.host
out 'interactive.host = "alder"' || fail 'config get interactive.host'
run config get lead.model --json
out $'{\n  "key": "lead.model",\n  "value": null\n}' || fail 'config get lead.model --json'

printf '#!/bin/sh\nAGENTS_SKIP_MIGRATION=1 exec bun %q "$@"\n' "$PWD/../cli/src/index.ts" >"$WORK/agents"
chmod +x "$WORK/agents"
node repos.test.mjs "$WORK/agents" "$WORK/repos" typescript || fail 'repos list'
bun build ../cli/src/index.ts --target=node --packages=external --outdir "$NODE_TS" >/dev/null
node inspect.test.mjs typescript "$WORK/inspect" "node $NODE_TS/index.js" || fail 'inspect --rules, --subagents, --memory'
echo "ok: TypeScript prints what blood/testdata expects"
