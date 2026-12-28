#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cp -R testdata/home "$WORK/home"
mkdir -p "$WORK/home/.agents/.system/.git"
ts() { env -i PATH="$PATH" HOME="$WORK/home" AGENTS_SYNC_MACHINE_ID=alder AGENTS_CLI_DISABLE_AUTO_UPDATE=1 bun ../cli/src/index.ts "$@"; }
fail() { echo "TypeScript no longer prints what blood/testdata expects for agents $1" >&2; exit 1; }

ts projects list --json >"$WORK/out" 2>"$WORK/err"
diff testdata/projects.json "$WORK/out" >&2 || fail 'projects list --json'
[[ "$(<"$WORK/err")" == 'agents: warning: project alias "atlas" on "beacon" is the name of the live project "atlas"; ignoring it' ]] \
  || fail "projects list --json (stderr: $(<"$WORK/err"))"
ts projects list 2>/dev/null | grep -qF '/srv/a-path-long-enough-that-the-table-has-to-c… example/beacon' || fail 'projects list'
ts devices list --json --no-stats >"$WORK/out"
diff testdata/devices.json "$WORK/out" >&2 || fail 'devices list --json --no-stats'
ts devices list --no-stats >"$WORK/out"
grep -qF '▸ alder            macos    192.0.2.10  offline  ← this machine  personal' "$WORK/out" || fail 'devices list --no-stats'
grep -qF '  birch            linux    builder@birch.example.test  online (relayed)  worker' "$WORK/out" || fail 'devices list --no-stats'
echo "ok: TypeScript prints what blood/testdata expects"
