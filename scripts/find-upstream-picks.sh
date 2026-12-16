#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 || ! ${1:-} =~ ^[0-9a-fA-F]{7,40}$ ]]; then
  echo '使い方: bash scripts/find-upstream-picks.sh <上流SHA> [fork側のref]' >&2
  exit 2
fi

upstream_sha=$1
ref=$(git rev-parse --verify --end-of-options "${2:-HEAD}^{commit}")
picks=$(git log "$ref" --format=%H --regexp-ignore-case --extended-regexp \
  --grep="^\((cherry picked from commit|ported from upstream) $upstream_sha[0-9a-f]*( #[0-9]+)?\)$" --)

printf 'fork_sha\tpr\n'
if [[ -z $picks ]]; then
  exit 0
fi

first_parent=$(git log "$ref" --first-parent --reverse --format='%H%x09%s' --)
while IFS= read -r pick; do
  descendants=$(git rev-list --ancestry-path "$pick..$ref" --)
  landing_subject=$(printf '%s\n' "$pick" "$descendants" "" "$first_parent" |
    awk -F '\t' '/^$/ { subjects = 1; next }
      !subjects { contains[$1] = 1; next }
      $1 in contains { print $2; exit }')
  pr=
  if [[ $landing_subject =~ ^Merge\ pull\ request\ (#([0-9]+))\ from\  ]]; then
    pr=${BASH_REMATCH[1]}
  fi
  printf '%s\t%s\n' "$pick" "$pr"
done <<< "$picks"
