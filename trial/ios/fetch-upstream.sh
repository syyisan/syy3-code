#!/usr/bin/env bash
# 公開の上流の決まった SHA を、認証なしで upstream/ に取り出す（.repos は除く）。
set -euo pipefail
git init -q upstream
cd upstream
git config core.sparseCheckout true
printf '/*\n!/.repos/\n' > .git/info/sparse-checkout
git fetch -q --depth 1 --no-tags https://github.com/pingdotgg/t3code.git "$UPSTREAM_SHA"
git checkout -q --detach FETCH_HEAD
git log -1 --format='upstream %H %cd'
