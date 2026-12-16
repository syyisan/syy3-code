# Helpers for the `update-feed` GitHub Release, which the Windows release and deprecation workflows
# write. Source it from a step that has `set -euo pipefail`, `GH_TOKEN`, `GH_REPO` and `FEED_TAG`;
# it defines functions only. Steps define `fail "<message>"` first.
# Keep it Bash 3.2 compatible (macOS): no `local -n`, associative arrays, `${var,,}` or `mapfile`.

feed_ensure_release() {
  gh release view "$FEED_TAG" --json tagName > /dev/null 2>&1 && return 0
  # Without --target the tag points at the default branch, which GITHUB_TOKEN may tag.
  gh release create "$FEED_TAG" --prerelease --latest=false --title "Update feed" \
    --notes "自動更新用。インストール済みのアプリが読む署名付きマニフェストと非推奨リストです。手で編集しないでください。" ||
    fail "Could not create the $FEED_TAG Release."
}

# feed_list <variable>: the Release's file names, one per line. Not `$(feed_list)`, so `fail` ends the step.
feed_list() {
  if [[ "$1" == feed_list_out ]]; then
    printf '%s\n' 'feed_list: output variable feed_list_out conflicts with a local variable.' >&2
    return 1
  fi
  local feed_list_out
  feed_list_out=$(gh release view "$FEED_TAG" --json assets --jq '.assets[].name') ||
    fail "Could not list the $FEED_TAG Release."
  printf -v "$1" "%s" "$feed_list_out"
}

# feed_read_pair <name> <dir>: downloads <name> and <name>.sig into <dir>. Returns 1 when the
# Release has neither. Fails when it has only one: that is a broken publish, not an empty feed.
feed_read_pair() {
  local name="$1" dir="$2" names has_file=false has_sig=false
  feed_list names
  if grep -Fxq "$name" <<< "$names"; then has_file=true; fi
  if grep -Fxq "$name.sig" <<< "$names"; then has_sig=true; fi
  if [[ "$has_file" == false && "$has_sig" == false ]]; then return 1; fi
  if [[ "$has_file" != "$has_sig" ]]; then
    fail "The $FEED_TAG Release has only one of $name and $name.sig."
  fi
  gh release download "$FEED_TAG" --dir "$dir" --pattern "$name" --pattern "$name.sig" --clobber ||
    fail "Could not read $name."
  [[ -f "$dir/$name" && -f "$dir/$name.sig" ]] || fail "Could not read both $name and $name.sig."
}

# feed_restore <file> <previous dir>: uploads the previous <file> again, when there was one.
feed_restore() {
  [[ -f "$2/$1" ]] || return 0
  if gh release upload "$FEED_TAG" "$2/$1" --clobber; then return 0; fi
  echo "::error::The previous $1 was not restored."
  return 1
}

# feed_publish_pair <name> <next dir> <previous dir>: uploads <name>.sig, then <name>. `--clobber`
# deletes a file before uploading its replacement, so a failure puts back only what it deleted.
# However a restore fails, one of the two files stays, so the next run refuses the half pair
# instead of taking the feed for empty.
feed_publish_pair() {
  local name="$1" next="$2" previous="$3"
  if ! gh release upload "$FEED_TAG" "$next/$name.sig" --clobber; then
    # <name> is untouched; only its signature is gone.
    feed_restore "$name.sig" "$previous" || true
    fail "Could not upload $name.sig."
  fi
  if ! gh release upload "$FEED_TAG" "$next/$name" --clobber; then
    if [[ -f "$previous/$name" ]]; then
      # The file first: until it is back, the new signature stands beside it.
      { feed_restore "$name" "$previous" && feed_restore "$name.sig" "$previous"; } || true
    else
      gh release delete-asset "$FEED_TAG" "$name.sig" --yes > /dev/null ||
        echo "::error::Delete $name.sig from the $FEED_TAG Release by hand."
    fi
    fail "Could not upload $name."
  fi
}
