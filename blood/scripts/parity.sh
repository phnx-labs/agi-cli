#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cp -R testdata/home "$WORK/home"
mkdir -p "$WORK/home/.agents/.system/.git"
ts() { env -i PATH="$PATH" HOME="$WORK/home" AGENTS_SYNC_MACHINE_ID=alder AGENTS_CLI_DISABLE_AUTO_UPDATE=1 bun ../cli/src/index.ts "$@"; }
fail() { echo "TypeScript no longer prints what blood/testdata expects for agents $1" >&2; exit 1; }
has() { grep -qF "$2" "$1"; }

VERSION="$(bun -e 'console.log(require("../cli/package.json").version)')"
for flag in --version -V; do
  [[ "$(ts "$flag")" == "$VERSION" ]] || fail "$flag"
done

ts projects list --json >"$WORK/out" 2>"$WORK/err"
diff testdata/projects.json "$WORK/out" >&2 || fail 'projects list --json'
[[ "$(<"$WORK/err")" == 'agents: warning: project alias "atlas" on "beacon" is the name of the live project "atlas"; ignoring it' ]] \
  || fail "projects list --json (stderr: $(<"$WORK/err"))"
ts projects list >"$WORK/out" 2>/dev/null
has "$WORK/out" '/srv/a-path-long-enough-that-the-table-has-to-c… example/beacon' || fail 'projects list'

ts devices list --json --no-stats >"$WORK/out"
diff testdata/devices.json "$WORK/out" >&2 || fail 'devices list --json --no-stats'
ts devices list --no-stats >"$WORK/out"
has "$WORK/out" '▸ alder            macos    192.0.2.10  offline  ← this machine  personal' || fail 'devices list --no-stats'
has "$WORK/out" '  birch            linux    builder@birch.example.test  online (relayed)  worker' || fail 'devices list --no-stats'

[[ "$(ts config get interactive.host)" == 'interactive.host = "alder"' ]] || fail 'config get interactive.host'
[[ "$(ts config get lead.model --json)" == $'{\n  "key": "lead.model",\n  "value": null\n}' ]] || fail 'config get lead.model --json'

printf '#!/bin/sh\nexec bun %q "$@"\n' "$PWD/../cli/src/index.ts" >"$WORK/agents"
chmod +x "$WORK/agents"
node repos.test.mjs "$WORK/agents" "$WORK/repos" typescript || fail 'repos list'
echo "ok: TypeScript prints what blood/testdata expects"
