#!/usr/bin/env bash
set -euo pipefail

_scripts_dir="${BASH_SOURCE[0]%/*}"; [[ "$_scripts_dir" != "${BASH_SOURCE[0]}" ]] || _scripts_dir=.
source "$_scripts_dir/lib/common.sh"

[[ $# -ge 1 ]] || die "usage: release-install-smoke.sh <tarball.tgz> [expected-version]"
TGZ="$1"
EXPECT_VER="${2:-}"
[[ -f "$TGZ" ]] || die "tarball not found: $TGZ"

command -v npm >/dev/null || die "npm not on PATH"
command -v node >/dev/null || die "node not on PATH"

LISTING="$(tar -tzf "$TGZ")" || die "could not list $TGZ"
grep -qx "package/dist/bin/agents" <<<"$LISTING" \
  || die "$TGZ carries no launcher at package/dist/bin/agents"
for target in "${BLOOD_TARGETS[@]}"; do
  grep -qx "package/dist/bin/agents-$target" <<<"$LISTING" \
    || die "$TGZ carries no Blood binary for $target (package/dist/bin/agents-$target)"
done

PREFIX="$(mktemp -d "${TMPDIR:-/tmp}/agents-cli-install-smoke.XXXXXX")"
cleanup() { rm -rf "$PREFIX"; }
trap cleanup EXIT

npm install --prefix "$PREFIX" --ignore-scripts "$TGZ" >/dev/null \
  || die "npm install failed for $TGZ"

PKG_DIR="$(find "$PREFIX/node_modules" -mindepth 2 -maxdepth 2 -type d -name 'agents-cli' | head -1)"
[[ -n "$PKG_DIR" && -d "$PKG_DIR" ]] || die "installed package directory missing under $PREFIX"

BIN=""
if [[ -x "$PREFIX/node_modules/.bin/agents" ]]; then
  BIN="$PREFIX/node_modules/.bin/agents"
elif [[ -f "$PKG_DIR/dist/index.js" ]]; then
  BIN=(node "$PKG_DIR/dist/index.js")
elif [[ -f "$PKG_DIR/package.json" ]]; then
  MAIN="$(node -e "const p=require('$PKG_DIR/package.json'); process.stdout.write(p.bin?.agents || p.main || '')")"
  [[ -n "$MAIN" ]] || die "installed package has no bin/main"
  BIN=(node "$PKG_DIR/$MAIN")
else
  die "could not locate an installed agents entrypoint in $PKG_DIR"
fi

OUT="$("${BIN[@]}" --version 2>&1)" || die "installed binary --version failed: $OUT"
if [[ -n "$EXPECT_VER" ]]; then
  printf '%s\n' "$OUT" | grep -Fq "$EXPECT_VER" \
    || die "installed --version did not contain $EXPECT_VER (got: $OUT)"
fi
printf '%s\n' "$OUT"

LAUNCHED="$(HOME="$PREFIX" AGENTS_CLI_DISABLE_AUTO_UPDATE=1 "$PKG_DIR/dist/bin/agents" --version 2>&1)" \
  || die "the launcher at $PKG_DIR/dist/bin/agents failed before postinstall: $LAUNCHED"
[[ -z "$EXPECT_VER" || "$LAUNCHED" == *"$EXPECT_VER"* ]] \
  || die "the launcher printed '$LAUNCHED' for --version, not $EXPECT_VER"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) HOST_TARGET=macos-arm64 ;;
  Linux-x86_64) HOST_TARGET=linux-x64 ;;
  Linux-aarch64) HOST_TARGET=linux-arm64 ;;
  *) HOST_TARGET="" ;;
esac
[[ -n "$HOST_TARGET" ]] || exit 0
SMOKE_HOME="$PREFIX/home"
mkdir -p "$SMOKE_HOME"
HOME="$SMOKE_HOME" AGENTS_POSTINSTALL_SHIMS_ONLY=1 node "$PKG_DIR/scripts/postinstall.js" \
  || die "postinstall failed in $PKG_DIR"
NATIVE="$PKG_DIR/dist/bin/agents"
cmp -s "$NATIVE" "$PKG_DIR/dist/bin/agents-$HOST_TARGET" || die "$NATIVE is not the $HOST_TARGET Blood binary"
NATIVE_VER="$(HOME="$SMOKE_HOME" "$NATIVE" --version 2>&1)" || die "the Blood binary --version failed: $NATIVE_VER"
[[ -z "$EXPECT_VER" || "$NATIVE_VER" == "$EXPECT_VER" ]] \
  || die "the Blood binary printed '$NATIVE_VER' for --version, not $EXPECT_VER"
WANT="$(HOME="$SMOKE_HOME" AGENTS_CLI_DISABLE_AUTO_UPDATE=1 node "$PKG_DIR/dist/index.js" --help 2>&1)" \
  || die "TypeScript --help failed: $WANT"
GOT="$(HOME="$SMOKE_HOME" AGENTS_CLI_DISABLE_AUTO_UPDATE=1 "$NATIVE" --help 2>&1)" \
  || die "the Blood binary did not hand --help to TypeScript: $GOT"
[[ "$GOT" == "$WANT" ]] || die "the Blood binary's --help differs from TypeScript's"
printf 'Blood %s: --version %s, --help handed to TypeScript\n' "$HOST_TARGET" "$NATIVE_VER"
