# Windows のテスト

fork は主に Windows で使うので、テストは Linux に加えて Windows の GitHub ランナー（`windows-latest`）でも走らせる。公開リポジトリの標準ランナーなので費用はかからない。

## PR ごとの実行

`Windows PR tests`（[windows-pr-tests.yml](../../.github/workflows/windows-pr-tests.yml)）が、変更の影響を受けるパッケージのテストを走らせる。対象の選び方は `ci.yml` と同じ。結果は `Windows tests` という 1 つのチェックにまとまる。同じ PR へ push すると、実行中の分は取り消す。

PR では必須チェックにしない。必須なのはリリース時で、[リリースのワークフロー](../../.github/workflows/windows-release.yml)が強制する。リリースするコミットについて、手動で起動した（`workflow_dispatch`）このワークフローが成功していなければ、ビルドの前に止まる。手動で起動すると全パッケージを走らせる。手順は [syy3code-release.md](syy3code-release.md) を見る。

手で起動するには次のようにする。

```sh
gh workflow run windows-pr-tests.yml --ref <branch>
```

## ファイルを指定して試す

`Windows Tests`（[windows-tests.yml](../../.github/workflows/windows-tests.yml)）は手動専用。`package` はワークスペースのディレクトリ、`files` はそのディレクトリからの相対パス（空白区切り）。

```sh
gh workflow run windows-tests.yml --ref <branch> -f package=packages/shared -f files="src/String.test.ts"
gh workflow run windows-tests.yml --ref <branch> -f package=apps/server
gh run watch
gh run view --log-failed
```

`files` を省くとパッケージのテスト全体、`package` も省くと `apps/server` 以外の全パッケージを走らせる。

`gh workflow run` が使えるのは、ワークフローのファイルが main にあるとき。
