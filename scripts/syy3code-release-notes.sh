#!/usr/bin/env bash
# Prints Markdown release notes for <commit>: the commits since the previous v* tag, grouped by
# conventional-commit type. Needs full history and tags (actions/checkout fetch-depth: 0).
set -euo pipefail

target=$(git rev-parse --verify "${1:?usage: syy3code-release-notes.sh <commit> [owner/repo]}^{commit}")
repo="${2:-}"

echo "署名なしの Windows x64 インストーラー、Linux x64 AppImage、Linux x64 の CLI アーカイブです（ビルド元 \`$(git rev-parse --short=10 "$target")\`）。"
echo

previous=$(git describe --tags --abbrev=0 --match 'v*' "$target^" 2>/dev/null || true)
if [[ -z "$previous" ]]; then
  echo "最初のリリースです。"
  exit 0
fi

features=() fixes=() others=() internal=()
while IFS=$'\x1f' read -r hash subject; do
  line="- ${subject} (\`${hash:0:10}\`)"
  if git log -1 --format=%B "$hash" | grep -q '^(cherry picked from commit '; then
    line+="（取り込み）"
  fi
  type=$(sed -nE 's/^([a-z]+)(\([^)]*\))?!?: .*/\1/p' <<< "$subject")
  case "$type" in
    feat) features+=("$line") ;;
    fix) fixes+=("$line") ;;
    test | ci | chore | build | style | docs) internal+=("$line") ;;
    *) others+=("$line") ;;
  esac
done < <(git log --no-merges --reverse --format='%H%x1f%s' "$previous..$target")

print_section() {
  local title="$1"
  shift
  (($# == 0)) && return 0
  echo "### $title"
  echo
  printf '%s\n' "$@"
  echo
}

echo "## ${previous} からの変更"
echo
if ((${#features[@]} + ${#fixes[@]} + ${#others[@]} + ${#internal[@]} == 0)); then
  echo "コードの変更はありません。"
  echo
fi
print_section "新機能" "${features[@]}"
print_section "修正" "${fixes[@]}"
print_section "その他" "${others[@]}"
if ((${#internal[@]} > 0)); then
  echo "<details><summary>テスト・CI・ドキュメント（${#internal[@]} 件）</summary>"
  echo
  printf '%s\n' "${internal[@]}"
  echo
  echo "</details>"
  echo
fi
if [[ -n "$repo" ]]; then
  echo "全差分: https://github.com/${repo}/compare/${previous}...$target"
fi
