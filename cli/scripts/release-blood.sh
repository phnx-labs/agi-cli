#!/usr/bin/env bash
set -euo pipefail

_scripts_dir="${BASH_SOURCE[0]%/*}"; [[ "$_scripts_dir" != "${BASH_SOURCE[0]}" ]] || _scripts_dir=.
source "$_scripts_dir/lib/common.sh"

TAG="${RELEASE_ATTEST_TAG:-main-attestations}"
PRODUCER=".github/workflows/blood-main.yml"
KEEP_DAYS=30
USAGE="usage: release-blood.sh tree <repo-root> <commit>
       release-blood.sh published <owner/repo> <blood-tree>
       release-blood.sh publish <owner/repo> <blood-tree> <commit> <dir-with-agents-TARGET>
       release-blood.sh fetch <owner/repo> <blood-tree> <out-dir>
       release-blood.sh prune <owner/repo> <repo-root> [blood-tree-to-keep...]"

manifest_name() { printf 'blood-%s.json' "$1"; }
asset_name() { printf 'blood-%s-agents-%s' "$1" "$2"; }

require_tree() {
  [[ "$1" =~ ^[0-9a-f]{40}$ ]] || die "not a git tree hash: '$1'"
}

list_assets() {
  gh release view "$TAG" --repo "$1" --json assets --jq '.assets[].name' \
    || die "could not list the assets of the $TAG release on $1"
}

case "${1:-}" in
  tree)
    [[ $# -eq 3 ]] || die "$USAGE"
    git -C "$2" rev-parse "$3:blood" 2>/dev/null || die "commit $3 has no blood/ tree"
    ;;

  published)
    [[ $# -eq 3 ]] || die "$USAGE"
    require_tree "$3"
    NAMES="$(list_assets "$2")" || exit 1
    if grep -qxF "$(manifest_name "$3")" <<<"$NAMES"; then echo yes; else echo no; fi
    ;;

  publish)
    [[ $# -eq 5 ]] || die "$USAGE"
    REPO="$2" TREE="$3" COMMIT="$4" SRC="$5"
    require_tree "$TREE"
    NAMES="$(list_assets "$REPO")" || exit 1
    ! grep -qxF "$(manifest_name "$TREE")" <<<"$NAMES" \
      || die "blood/ tree $TREE is already published on $TAG; refusing to overwrite it"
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
    gh release upload "$TAG" "$WORK/$(manifest_name "$TREE")" --repo "$REPO"
    printf 'Published the Blood binaries for blood/ tree %s to %s\n' "$TREE" "$TAG"
    ;;

  fetch)
    [[ $# -eq 4 ]] || die "$USAGE"
    REPO="$2" TREE="$3" OUT="$4"
    require_tree "$TREE"
    MISSING="no Blood binaries for blood/ tree $TREE on the $TAG release. $PRODUCER builds them when a change to blood/ reaches main; rerun it for this tree, then retry the release"
    NAMES="$(list_assets "$REPO")" || exit 1
    grep -qxF "$(manifest_name "$TREE")" <<<"$NAMES" || die "$MISSING"
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    MANIFEST="$WORK/$(manifest_name "$TREE")"
    gh release download "$TAG" --repo "$REPO" --pattern "$(manifest_name "$TREE")" --dir "$WORK" >/dev/null \
      && [[ -f "$MANIFEST" ]] || die "could not download $(manifest_name "$TREE") from $TAG"
    [[ "$(jq -r .bloodTree "$MANIFEST")" == "$TREE" ]] \
      || die "$(manifest_name "$TREE") names blood/ tree $(jq -r .bloodTree "$MANIFEST"), not $TREE"
    mkdir -p "$OUT"
    for target in "${BLOOD_TARGETS[@]}"; do
      name="$(asset_name "$TREE" "$target")"
      want="$(jq -r --arg t "$target" --arg a "$name" '.binaries[] | select(.target == $t and .asset == $a) | .sha256' "$MANIFEST")"
      [[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "$(manifest_name "$TREE") lists no $target binary"
      grep -qxF "$name" <<<"$NAMES" || die "$MISSING ($name is missing)"
      gh release download "$TAG" --repo "$REPO" --pattern "$name" --dir "$WORK" >/dev/null \
        && [[ -f "$WORK/$name" ]] || die "could not download $name from $TAG"
      got="$(file_sha256 "$WORK/$name")"
      [[ "$got" == "$want" ]] || die "$name has sha256 $got, but $(manifest_name "$TREE") records $want"
      cp "$WORK/$name" "$OUT/agents-$target"
      chmod 755 "$OUT/agents-$target"
    done
    printf 'Fetched the Blood binaries for blood/ tree %s\n' "$TREE"
    ;;

  prune)
    [[ $# -ge 3 ]] || die "$USAGE"
    REPO="$2" ROOT="$3"
    shift 3
    [[ "$(git -C "$ROOT" rev-parse --is-shallow-repository)" == false ]] \
      || die "$ROOT is a shallow clone, so it cannot see every tree main, a tag or a release branch uses; refusing to prune"
    KEEP="$(git -C "$ROOT" rev-parse refs/remotes/origin/main:blood)" \
      || die "could not resolve origin/main:blood in $ROOT; refusing to prune"
    for tree in "$@"; do require_tree "$tree"; KEEP+=$'\n'"$tree"; done
    KEEP+=$'\n'"$(git -C "$ROOT" log --since="$KEEP_DAYS days ago" --format='%H:blood' refs/remotes/origin/main \
      | git -C "$ROOT" cat-file --batch-check='%(objectname)' | grep -E '^[0-9a-f]{40}$' || true)"
    while read -r ref; do
      [[ -n "$ref" ]] || continue
      tree="$(git -C "$ROOT" rev-parse "$ref:blood" 2>/dev/null)" && KEEP+=$'\n'"$tree"
    done < <(git -C "$ROOT" for-each-ref --format='%(refname)' 'refs/tags/v*' 'refs/remotes/origin/release/')
    NAMES="$(list_assets "$REPO")" || exit 1
    STALE="$(grep -oE '^blood-[0-9a-f]{40}' <<<"$NAMES" | cut -c7- | sort -u | grep -vxF -f <(sort -u <<<"$KEEP") || true)"
    for tree in $STALE; do
      for name in "$(manifest_name "$tree")" $(grep -E "^$(asset_name "$tree" '')" <<<"$NAMES" || true); do
        grep -qxF "$name" <<<"$NAMES" || continue
        gh release delete-asset "$TAG" "$name" --repo "$REPO" --yes || die "could not delete $name from $TAG"
      done
      printf 'Pruned the Blood binaries for blood/ tree %s from %s\n' "$tree" "$TAG"
    done
    ;;

  *) die "$USAGE" ;;
esac
