# Windows のテスト

fork は主に Windows で使うので、テストは Linux に加えて Windows の GitHub ランナー（`windows-latest`）でも走らせる。公開リポジトリの標準ランナーなので費用はかからない。

## PR ごとの実行

`Windows PR tests`（[windows-pr-tests.yml](../../.github/workflows/windows-pr-tests.yml)）が、変更の影響を受けるパッケージのテストを走らせる。対象の選び方は `ci.yml` と同じ。結果は `Windows tests` という 1 つのチェックにまとまる。同じ PR へ push すると、実行中の分は取り消す。

今は必須チェックではない。main が Windows で通るようになったら、次のように必須にする。

Settings → Rules → Rulesets → `main は PR 経由` → Require status checks to pass に `Windows tests` を追加する（発行元は GitHub Actions）。`Windows test server 1` などの個別のジョブは追加しない。

全パッケージを確かめるときは手で起動する。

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
