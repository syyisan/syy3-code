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

Chromium は Windows で、接続ごとにランダムなローカルポートを OS に求める。この方式の接続は、空きポートがあっても `WSAENOBUFS`（10055）で失敗することがある。失敗する場所によって、テストのファイルを読み込めない（`Failed to fetch dynamically imported module`）、またはブラウザーとの接続を失う形になる。[vite.config.ts](../../apps/web/vite.config.ts) の `browserTestArgs` で、テスト用の Chromium だけランダムな選択を切っている。この設定は、Chromium が自分で再試行する版（`RetryRandomPortConnectWin`）になれば外せる。Playwright を更新するときは、`--enable-features` の既定値が変わっていないかも確かめる。

それでも接続を失ったときのために、再実行を残している。Vitest のブラウザクライアントは最初の接続を再試行しないので、60 秒後に `Failed to connect to the browser session`、`did not become ready within 60000ms`、`Cannot connect to the server in 60 seconds` のどれかで止まる。このとき、実行できたテストはすべて合格していて、残りのファイルは実行されない。

`Windows test web` のシャードは、失敗がこの 3 つだけで、失敗したテストが 1 つも無いときに限り、1 回だけ流し直す（警告の注釈が付く）。判定は [web-browser-start-failure.cjs](../../.github/scripts/web-browser-start-failure.cjs)。テストの失敗やほかのエラーが混じる実行は、流し直さずにそのまま失敗とする。2 回続けて接続を失えば、そのシャードは失敗する。ファイルの読み込みの失敗は、存在しないファイルの import と区別できないので、流し直さない。

## サーバーのテストの割り振り

`apps/server` のテストは、ファイルごとの実行時間（[shardWeights.json](../../apps/server/src/testUtils/shardWeights.json)）を見て、各シャードの合計がそろうように分ける。Windows はプロセスの起動が遅く、Git を使うテストが Linux の数倍かかるので、時間は OS ごとに持つ。

ファイルが増えたり重くなったりすると、割り振りが偏る。ランナーの速さは回ごとに 1.5 倍ほど違うので、1 回の偏りでは判断しない。何回か見て、同じ番号の `Windows test server`（または `Test Server`）がいつも長ければ、成功した `CI` と `Windows PR tests` の実行を 2〜3 回分ずつ渡して作り直す。片方の OS だけ渡すと、もう片方はそのまま残る。

```sh
gh run list --status success --workflow ci.yml
gh run list --status success --workflow windows-pr-tests.yml
node apps/server/scripts/update-test-shard-weights.ts <run id>...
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
