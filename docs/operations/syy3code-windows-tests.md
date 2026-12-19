# Windows のテスト

fork は主に Windows で使うので、テストは Linux に加えて Windows の GitHub ランナー（`windows-latest`）でも走らせる。公開リポジトリの標準ランナーなので費用はかからない。

## PR ごとの実行

`Windows PR tests`（[windows-pr-tests.yml](../../.github/workflows/windows-pr-tests.yml)）が、変更の影響を受けるパッケージのテストを走らせる。対象の選び方は `ci.yml` と同じ。結果は `Windows tests` という 1 つのチェックにまとまる。同じ PR へ push すると、実行中の分は取り消す。

PR では必須チェックにしない。必須なのはリリース時で、[リリースのワークフロー](../../.github/workflows/windows-release.yml)が強制する。リリースするコミットについて、手動で起動した（`workflow_dispatch`）このワークフローが成功していなければ、ビルドの前に止まる。手動で起動すると全パッケージを走らせる。手順は [syy3code-release.md](syy3code-release.md) を見る。

手で起動するには次のようにする。

```sh
gh workflow run windows-pr-tests.yml --ref <branch>
```

## ブラウザが接続を失ったときの再実行

Windows ランナーでは、Chromium がループバック接続を開けないこと（Chromium のログ（`--enable-logging=stderr`）に `connect failed: 10055`）が数十回に 1 回ある。Vitest のブラウザクライアントは最初の接続を再試行しないので、60 秒後に `Failed to connect to the browser session`、`did not become ready within 60000ms`、`Cannot connect to the server in 60 seconds` のどれかで止まる。このとき、実行できたテストはすべて合格していて、残りのファイルは実行されない。

`Windows test web` のシャードは、失敗がこの 3 つだけで、失敗したテストが 1 つも無いときに限り、1 回だけ流し直す（警告の注釈が付く）。判定は [web-browser-start-failure.cjs](../../.github/scripts/web-browser-start-failure.cjs)。テストの失敗やほかのエラーが混じる実行は、流し直さずにそのまま失敗とする。2 回続けて接続を失えば、そのシャードは失敗する。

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
