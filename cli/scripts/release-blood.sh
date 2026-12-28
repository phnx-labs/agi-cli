#!/usr/bin/env bash
set -euo pipefail

_scripts_dir="${BASH_SOURCE[0]%/*}"; [[ "$_scripts_dir" != "${BASH_SOURCE[0]}" ]] || _scripts_dir=.
source "$_scripts_dir/lib/common.sh"

TAG="${RELEASE_ATTEST_TAG:-main-attestations}"
PRODUCER=".github/workflows/blood-main.yml"
USAGE="usage: release-blood.sh tree <repo-root> <commit>
       release-blood.sh published <owner/repo> <blood-tree>
       release-blood.sh publish <owner/repo> <blood-tree> <commit> <dir-with-agents-TARGET>
       release-blood.sh fetch <owner/repo> <blood-tree> <out-dir>"

manifest_name() { printf 'blood-%s.json' "$1"; }
asset_name() { printf 'blood-%s-agents-%s' "$1" "$2"; }

require_tree() {
  [[ "$1" =~ ^[0-9a-f]{40}$ ]] || die "not a git tree hash: '$1'"
}

case "${1:-}" in
  tree)
    [[ $# -eq 3 ]] || die "$USAGE"
    git -C "$2" rev-parse "$3:blood" 2>/dev/null || die "commit $3 has no blood/ tree"
    ;;

  published)
    [[ $# -eq 3 ]] || die "$USAGE"
    require_tree "$3"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    gh release download "$TAG" --repo "$2" --pattern "$(manifest_name "$3")" --dir "$WORK" >/dev/null 2>&1 \
      && [[ -f "$WORK/$(manifest_name "$3")" ]]
    ;;

  publish)
    [[ $# -eq 5 ]] || die "$USAGE"
    REPO="$2" TREE="$3" COMMIT="$4" SRC="$5"
    require_tree "$TREE"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    entries="[]"
    for target in "${BLOOD_TARGETS[@]}"; do
      [[ -f "$SRC/agents-$target" ]] || die "$SRC has no agents-$target; refusing to publish a partial set"
      name="$(asset_name "$TREE" "$target")"
      cp "$SRC/agents-$target" "$WORK/$name"
      entries="$(jq -c --arg t "$target" --arg a "$name" --arg s "$(file_sha256 "$WORK/$name")" \
        '. + [{target: $t, asset: $a, sha256: $s}]' <<<"$entries")"
    done
    for target in "${BLOOD_TARGETS[@]}"; do
      gh release upload "$TAG" "$WORK/$(asset_name "$TREE" "$target")" --repo "$REPO" --clobber
    done
    jq -n --arg tree "$TREE" --arg commit "$COMMIT" --argjson binaries "$entries" \
      '{schemaVersion: 1, bloodTree: $tree, commit: $commit, binaries: $binaries}' > "$WORK/$(manifest_name "$TREE")"
    gh release upload "$TAG" "$WORK/$(manifest_name "$TREE")" --repo "$REPO" --clobber
    printf 'Published the Blood binaries for blood/ tree %s to %s\n' "$TREE" "$TAG"
    ;;

  fetch)
    [[ $# -eq 4 ]] || die "$USAGE"
    REPO="$2" TREE="$3" OUT="$4"
    require_tree "$TREE"
    MISSING="no Blood binaries for blood/ tree $TREE on the $TAG release. $PRODUCER builds them when a change to blood/ reaches main; rerun it for this tree, then retry the release"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    MANIFEST="$WORK/$(manifest_name "$TREE")"
    gh release download "$TAG" --repo "$REPO" --pattern "$(manifest_name "$TREE")" --dir "$WORK" >/dev/null 2>&1 \
      && [[ -f "$MANIFEST" ]] || die "$MISSING"
    [[ "$(jq -r .bloodTree "$MANIFEST")" == "$TREE" ]] \
      || die "$(manifest_name "$TREE") names blood/ tree $(jq -r .bloodTree "$MANIFEST"), not $TREE"
    mkdir -p "$OUT"
    for target in "${BLOOD_TARGETS[@]}"; do
      name="$(asset_name "$TREE" "$target")"
      want="$(jq -r --arg t "$target" --arg a "$name" '.binaries[] | select(.target == $t and .asset == $a) | .sha256' "$MANIFEST")"
      [[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "$(manifest_name "$TREE") lists no $target binary"
      gh release download "$TAG" --repo "$REPO" --pattern "$name" --dir "$WORK" >/dev/null 2>&1 \
        && [[ -f "$WORK/$name" ]] || die "$MISSING ($name is missing)"
      got="$(file_sha256 "$WORK/$name")"
      [[ "$got" == "$want" ]] || die "$name has sha256 $got, but $(manifest_name "$TREE") records $want"
      cp "$WORK/$name" "$OUT/agents-$target"
      chmod 755 "$OUT/agents-$target"
    done
    printf 'Fetched the Blood binaries for blood/ tree %s\n' "$TREE"
    ;;

  *) die "$USAGE" ;;
esac
