# Adds files to a GitHub Release's SHA256SUMS. Source it from a step that has `set -euo pipefail`,
# `GH_TOKEN` and `GH_REPO`; it defines functions only. Steps define `fail "<message>"` first.

# checksums_id <tag> <name>: the asset's id, or nothing when the Release has no such file.
checksums_id() {
  gh api "repos/$GH_REPO/releases/tags/$1" --jq ".assets[] | select(.name == \"$2\") | .id"
}

# checksums_rename_next <tag>: renames SHA256SUMS.next to SHA256SUMS.
checksums_rename_next() {
  local id attempt
  id=$(checksums_id "$1" SHA256SUMS.next) || fail "Could not read the $1 Release."
  [[ -n "$id" ]] || fail "The $1 Release has no SHA256SUMS."
  for attempt in 1 2 3 4 5; do
    if gh api --method PATCH "repos/$GH_REPO/releases/assets/$id" -f name=SHA256SUMS > /dev/null; then
      return 0
    fi
    sleep "$attempt"
  done
  fail "SHA256SUMS is missing from the $1 Release. Re-run this job, or rename SHA256SUMS.next there."
}

# checksums_add <tag> <file>...: replaces or adds each file's line. The new list goes up under
# another name before it takes the old one's place, because the Linux CLI cannot update while
# SHA256SUMS is missing. A run that stopped between the two is finished by the next one.
checksums_add() {
  local tag="$1" work id file name
  shift
  work=$(mktemp -d)
  id=$(checksums_id "$tag" SHA256SUMS) || fail "Could not read the $tag Release."
  if [[ -z "$id" ]]; then
    checksums_rename_next "$tag"
    id=$(checksums_id "$tag" SHA256SUMS) || fail "Could not read the $tag Release."
  fi
  gh release download "$tag" --dir "$work" --pattern SHA256SUMS || fail "Could not read SHA256SUMS."
  for file in "$@"; do
    name=$(basename "$file")
    awk -v name="$name" '$2 != name' "$work/SHA256SUMS" > "$work/SHA256SUMS.next"
    printf '%s  %s\n' "$(sha256sum < "$file" | cut -d' ' -f1)" "$name" >> "$work/SHA256SUMS.next"
    mv "$work/SHA256SUMS.next" "$work/SHA256SUMS"
  done
  mv "$work/SHA256SUMS" "$work/SHA256SUMS.next"
  gh release upload "$tag" "$work/SHA256SUMS.next" --clobber || fail "Could not upload the checksums."
  gh api --method DELETE "repos/$GH_REPO/releases/assets/$id" > /dev/null || fail "Could not replace SHA256SUMS."
  checksums_rename_next "$tag"
}
