# 作業を頼まれたエージェントへ

進行役のエージェントから作業を頼まれたときの共通の注意。依頼文に書かれた指示を優先し、ここにない事実は足さずに報告する。ブランチ・コミット・PR の基本は [CONTRIBUTING.md](../../CONTRIBUTING.md)、禁止事項は [AGENTS.md](../../AGENTS.md) にある。

## 実行

- コマンドは前面で実行するか、同じターン内で終わりまで待つ。動いているものを残してターンを終えない。
- サブエージェントは、依頼文が許したときだけ使う。
- `git stash` は使わない（worktree の間で共有される）。前後の比較は別の worktree か `git checkout -- <file>` で行う。
- 整形ツールが変えた無関係なファイルは戻す。
- 同じ失敗が 2 回続いたら、やり直しを続けずに、原因と状況を報告して止まる。

## git

- 最初に、コミットの名前とメールアドレスをリポジトリのローカル設定で noreply にする: `syyisan` / `206574806+syyisan@users.noreply.github.com`。`git -c` は cherry-pick の committer に効かない。
- push の前に `git log origin/main..HEAD --format='%ae|%ce'` を実行し、確かめる。committer は全部 noreply、author も自分のコミットは noreply にする。cherry-pick したコミットの author は、上流の作者のまま残す。
- 作業の区切りごとにコミットして push する。利用枠が切れて途中で止まっても、続きから再開できる。
- 上流の取得は `git fetch --no-tags` を使う。上流のタグを持ち込まない。
- `git fetch --depth` は使わない。作業ツリーは同じリポジトリを共有しているので、浅い履歴がほかの作業ツリーにも及ぶ。
- 上流の remote（`upstream` や `t3up` など）があると、gh が PR や issue の先を上流と取りちがえることがある。gh のコマンドには必ず `--repo syyisan/syy3-code` を付ける。上流の remote は `git remote set-url --push <name> DISABLED` で push できないようにする。

## 上流の取り込み

- 後続の修正・改善・revert も、着手時の上流最新まで調べて拾う。
- `apps/mobile`、`apps/mobile-nitro`、`pl.json` はフォークにないので除く。
- 台帳は `docs/operations/upstream-ledger/<issue>.md` に書く（[索引](syy3code-upstream-ledger.md)）。

## PR

- `gh pr create -R syyisan/syy3-code --base main` で作り、`Closes #N` とマイルストーンを付ける。マージはしない。
- 公開リポジトリなので、オーナーの名前、機械の名前や性能、個人のフォルダ、個人のメールアドレス、利用プランの残量は書かない。

## レビューを頼まれたとき

- ファイルを変えない。重大度・場所・根拠・直し方を報告する。

## 報告の形

- PR の URL と head の SHA、変更の要点、確認の結果、見送ったもの、未確認の点。
- ログは全文ではなく、エラーの行か末尾の数十行だけ。
