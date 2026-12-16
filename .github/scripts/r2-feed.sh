# R2 helpers of the temporary R2 bridge workflow (bridge-r2-feed.yml). Source it from a step that
# has `set -euo pipefail`; it defines functions only. Steps define `fail "<message>"` first.
# Keep it Bash 3.2 compatible (macOS): no `local -n`, associative arrays, `${var,,}` or `mapfile`.

R2_RCLONE_VERSION=1.76.0

# "<archive name> <sha256>" of the rclone build for a runner OS.
r2_rclone_build() {
  if [[ "$1" == Windows ]]; then
    echo "rclone-v$R2_RCLONE_VERSION-windows-amd64 8b4fd2737ade4e70c057ef4a49deb7cffe94b0fb9d7587c189d149823f21a1dc"
  else
    echo "rclone-v$R2_RCLONE_VERSION-linux-amd64 b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7"
  fi
}

r2_install_rclone() {
  local name sum
  read -r name sum <<< "$(r2_rclone_build "$RUNNER_OS")"
  curl -fsSL --retry 5 --retry-all-errors -o "$RUNNER_TEMP/$name.zip" "https://downloads.rclone.org/v$R2_RCLONE_VERSION/$name.zip"
  echo "$sum  $RUNNER_TEMP/$name.zip" | sha256sum -c -
  unzip -q "$RUNNER_TEMP/$name.zip" -d "$RUNNER_TEMP"
  echo "$RUNNER_TEMP/$name" >> "$GITHUB_PATH"
}

# Git Bash otherwise rewrites rclone's filters (for example /latest.yml) as paths.
r2() { MSYS2_ARG_CONV_EXCL='*' rclone --retries 3 "$@" < /dev/null; }

r2_require_config() {
  [[ -n "$R2_BUCKET" && -n "$RCLONE_CONFIG_R2_ACCESS_KEY_ID" && -n "$RCLONE_CONFIG_R2_SECRET_ACCESS_KEY" ]] ||
    fail "Set the R2_ACCOUNT_ID and R2_BUCKET variables and the R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY secrets."
}

# r2_list <variable>: the bucket's file names, one per line. Not `$(r2_list)`, so `fail` ends the step.
r2_list() {
  if [[ "$1" == r2_list_out ]]; then
    printf '%s\n' 'r2_list: output variable r2_list_out conflicts with a local variable.' >&2
    return 1
  fi
  local r2_list_out
  r2_list_out=$(r2 lsf "r2:$R2_BUCKET" --files-only) || fail "rclone could not list the bucket."
  printf -v "$1" "%s" "$r2_list_out"
}

# r2_read <name> <file>
r2_read() {
  r2 cat "r2:$R2_BUCKET/$1" > "$2" || fail "rclone could not read $1."
}

# r2_put_uncached <file> <name>: a manifest or signature, which clients must refetch every time.
r2_put_uncached() {
  r2 copyto "$1" "r2:$R2_BUCKET/$2" --ignore-times --header-upload "Cache-Control: no-cache"
}
