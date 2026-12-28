#!/usr/bin/env bash
set -euo pipefail

VERSION=0.0.25
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) TARGET=macos-arm64 SUM=d480f13c805a11a829297fd5dcc9cb0cef71fbcbbacae87725dd3edaabdbe566 ;;
  Linux-x86_64) TARGET=linux-x86_64 SUM=0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84 ;;
  Linux-aarch64) TARGET=linux-arm64 SUM=68a0dd09f4386ee8a39c4120857e015fc94afa1830ca98341bb7a0fb294b2249 ;;
  *) echo "Blood $VERSION has no compiler for $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac

ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/agents-cli/blood"
DIR="$ROOT/$VERSION"
if [[ ! -x "$DIR/blood" ]]; then
  mkdir -p "$ROOT"
  WORK="$(mktemp -d "$ROOT/.download.XXXXXX")"
  trap 'rm -rf "$WORK"' EXIT
  NAME="blood-$VERSION-$TARGET.tar.gz"
  curl -fsSL --retry 3 -o "$WORK/$NAME" "https://github.com/anomalyco/blood/releases/download/v$VERSION/$NAME"
  if command -v sha256sum >/dev/null; then ACTUAL="$(sha256sum "$WORK/$NAME")"; else ACTUAL="$(shasum -a 256 "$WORK/$NAME")"; fi
  [[ "${ACTUAL%% *}" == "$SUM" ]] || { echo "$NAME does not match its pinned checksum" >&2; exit 1; }
  mkdir "$WORK/out"
  tar -xzf "$WORK/$NAME" -C "$WORK/out"
  FOUND=""
  for f in "$WORK"/out/blood "$WORK"/out/*/blood; do if [[ -f "$f" ]]; then FOUND="$f"; break; fi; done
  [[ -n "$FOUND" ]] || { echo "$NAME holds no compiler" >&2; exit 1; }
  mv "$(dirname "$FOUND")" "$DIR" 2>/dev/null || [[ -x "$DIR/blood" ]]
fi
echo "$DIR/blood"
