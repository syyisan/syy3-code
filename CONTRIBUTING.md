# syy3code への貢献ルール

`syy3code` は複数の人と AI エージェントが並行して開発している。衝突や手戻りを防ぐためのルールの入口がこのページ。

| 知りたいこと                               | 読む場所                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------ |
| 言語・ブランチ・コミット・PR・禁止事項     | このページ                                                               |
| CI/CD（いつ何が動くか）                    | このページの [CI/CD](#ci-cd)                                             |
| issue の状態・ラベル・着手・マイルストーン | [syy3code-issues.md](docs/operations/syy3code-issues.md)                 |
| リリース手順と初回セットアップ             | [syy3code-release.md](docs/operations/syy3code-release.md)               |
| 作業を頼まれたエージェント向けの注意       | [syy3code-delegate-rules.md](docs/operations/syy3code-delegate-rules.md) |
| 開発環境のセットアップとコマンド           | [00_development.md](docs/operations/00_development.md#first-checkout)    |

<a id="language"></a>

## 言語

issue、PR のタイトルと本文、レビューコメント、コミットメッセージは**日本語で書く**。

- Conventional Commits の接頭辞は英語のまま残し、続けて半角のコロンとスペースを書く（例: `fix(server): 再接続でスレッドが消える不具合を修正`）。リリースノートがこの接頭辞で分類する。
- 本家から `cherry-pick -x` で取り込むコミットのメッセージは、次の箇所を直し、ほかは元のままにする（[名前とメンション](#名前とメンション)の規則を優先する）。`-x` が追記する `(cherry picked from commit …)` の行は、ツールが読むので変えない。
  - `@ユーザー名`、`owner/repo#N`、`#N`（上流の番号）は、`@` や `#` を外してバッククォートで囲むなど、リンクにならない形に直す。
  - 他リポジトリの URL は、「上流 PR `1234`」のようにリンクにならない書き方に置き換える。
  - オーナーの個人名やハンドル名が平文で入っている場合も、「the owner」／「オーナー」に置き換える。
- [AGENTS.md](AGENTS.md)（本家のファイル）の英語のタイトル例より、この規則を優先する。

## 1. 作業は issue から始める

- 機能追加・改善・本家からの取り込み・作業タスクは、GitHub issue を立ててから着手する。
- 着手の前に [issue 運用](docs/operations/syy3code-issues.md)で状態を確認し、着手・保留・完了の手順に従う。

## 2. ブランチと push

- 作業ブランチはデフォルトブランチの `main` から切る。
- push 先は `syyisan/syy3-code`（以下の git remote 名は `syy`）のみ。
- `main` へは直接 push せず、[PR](#pr-flow) で入れる。タグを push するのは[リリース](docs/operations/syy3code-release.md#every-release)のときだけ。
- 本家（T3 Code / M3 Code）由来のブランチ・タグは push しない（`git push --tags` 禁止）。push したコミットに含まれる本家の GitHub Actions workflow が動いてしまうため。

## 3. コミットと本家からの取り込み

- **タイトル:** 平易な日本語の [Conventional Commits](#language)（例: `fix(web): 新しいスレッドで CPU 使用率が跳ね上がらないようにする`）。リリースノートがコミットタイトルから自動生成されるので、ユーザーにとって何が変わったか分かる文にする。
- **本文:** 何が問題で、どう直したかを簡潔に書き、`Closes #N` を入れる。
- **本家からの取り込み:** T3 Code（`pingdotgg/t3code`）や M3 Code（`MiaAI-Lab/m3code`）のコミットは `git cherry-pick -x` で取り込み、元コミットの SHA を残す。取り込む前に等価パッチ・前提コミット・後続の修正を確認し、取り込んだ内容と競合で変えた点を、取り込み issue 番号で作った新しい台帳ファイルに記録する。形式と確認手順は[取り込み台帳の索引](docs/operations/syy3code-upstream-ledger.md)を参照。
- **マイグレーション番号の付け替え:** DB マイグレーションを含む変更は、[Migrations](apps/server/src/persistence/Migrations) 内の最大番号の次に番号を付け替え、名前（ファイル名の番号以降）は本家と同じにする。本家 DB からの引き継ぎは [databaseMigrationHistory.ts](packages/shared/src/databaseMigrationHistory.ts) が名前で対応付ける。

### 名前とメンション

コミットメッセージと PR・issue の本文のほか、コード、コメント、ドキュメント、テストデータにも適用する。

- **オーナーの個人名・ハンドル名・名称を書かない:** 「オーナー」（英文では the owner）と書く。例外は、URL やコマンドに必要なリポジトリのパス、noreply のコミット作者、LICENSE の著作権表示、配布済みで変えられない識別子（アプリ ID、更新の仕組み）。
- **誰もメンションしない:** `@ユーザー名` を書かない。
- **上流や他のプロジェクトに逆リンクや通知を発生させない:** `owner/repo#N` や、他リポジトリの issue・PR・コミットの URL を、リンクになる形で書かない。上流の PR 番号や SHA はバッククォートで囲み、`#` もリンクも付けない（例: 上流 PR `1234`）。同じリポジトリ内の `#N`（issue 同士の参照など）は使ってよい。

## 4. PR（プルリクエスト）

<a id="pr-flow"></a>

### PR の流れ

`syy3code` への変更はすべて PR で入れる。[AGENTS.md](AGENTS.md) の「頼まれない限り PR を作らない」は本家（アップストリーム）から引き継いだ記述で、syy3code では PR を作るのが規約（AGENTS.md は本家のファイルなので書き換えない）。

1. `main` から作業ブランチを切ってコミットする。
2. 作業ブランチを `syy` に push する（`git push syy <ブランチ>`）。
3. `main` 向けの PR を、[日本語](#language)のタイトルと本文で作る。issue と同じ[マイルストーン](docs/operations/syy3code-issues.md#マイルストーン)を設定し、本文に `Closes #N`（issue を閉じない部分的な作業は `Refs #N`）を書く。`gh` には必ず `-R syyisan/syy3-code` を付ける（本家を指す remote もあるため）。

   ```bash
   gh pr create -R syyisan/syy3-code --base main --head <ブランチ> --milestone <版>
   ```

4. 書いたモデルとは別系統のモデル（別のスレッド）が PR の差分をレビューする（[モデルとレビュー](#models)）。
5. レビュー後、オーナーかオーケストレーターがマージする。作業者は自分の PR をマージしない。

<a id="one-problem"></a>

### 1 issue = 1 PR

- 1 つの PR で 1 つの問題を解く。
- その修正に必要な変更（`packages/contracts`、サーバー、クライアント、テスト、ドキュメント）は同じ PR に含める。無関係な修正やリファクタリングは別 PR に分ける。
- 本文は [PR テンプレート](.github/pull_request_template.md)に沿って書く。

<a id="verification"></a>

### 動作確認と CI

- push 前に `vp run check:changed` と、変更箇所に関連するテストを手元で実行する。
- 新機能にはテストを追加する。不具合修正には修正前に失敗するテストを付ける（[テストの方針](docs/internals/15_testing.md)）。追加できない場合は理由を PR に書く。
- PR を作成・更新・再オープンすると、[PR チェック](#ci-cd)が動く。公開リポジトリでは、コードを変更する PR で型チェック・knip・ビルド・テストも自動実行する。
- 非公開リポジトリでは、Actions の実行枠を節約するため、PR に `ci:run` を付けると重い CI が動く。ラベルを付けた後も、push と再オープンのたびに再実行する。
- ブランチのコミットを直接検証する場合は、`gh workflow run ci.yml -R syyisan/syy3-code --ref <ブランチ>` で手動実行する。
- リリース前の確認は[リリース手順](docs/operations/syy3code-release.md#2-run-ci)を参照。
- UI の変更には変更前・変更後のスクリーンショット（動きやタイミングの変更には短い動画）を PR 上にアップロードする。PR 用の画像・動画はリポジトリにコミットしない。

<a id="models"></a>

### モデルとレビュー

- エージェントが作業した場合は、コミットと PR 本文の末尾にモデル名とハーネス名を書く。
- 安いモデルが書いたコードは、Opus または Gemini Neon 級のモデルがレビューする。

<a id="ci-cd"></a>

## 5. CI/CD

| きっかけ                                                                        | 動くもの                                                                                                                                  | GitHub-hosted runner                                       |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| PR の作成・push・再オープン                                                     | [軽いチェック](.github/workflows/pr-light.yml)（i18n カタログ、変更ファイルの format と lint）                                            | `ubuntu-24.04`                                             |
| 公開リポジトリでのコード変更 PR、非公開リポジトリでの `ci:run` ラベル、手動実行 | [CI](.github/workflows/ci.yml)（型チェック・knip・ビルド・テスト）                                                                        | `ubuntu-24.04`                                             |
| `v*` タグ・Desktop release の手動実行                                           | CI 成功を確認して Windows 版と Linux 版（AppImage）をビルドし、GitHub Release に公開（正式版と rc はマニフェストを update-feed にも公開） | インストーラーは `windows-latest`、その他は `ubuntu-24.04` |
| macOS build の手動実行                                                          | [Mac 版の試しビルド](docs/operations/syy3code-release.md#macos-builds)（公開しない）                                                      | `macos-26`                                                 |
| Deprecate release の手動実行                                                    | リリースを非推奨にする・取り消す（更新フィードのリスト、GitHub Release）                                                                  | `ubuntu-24.04`                                             |
| 週 1 回・手動実行                                                               | [Upstream watch](.github/workflows/upstream-watch.yml)（上流の変更を報告）                                                                | `ubuntu-24.04`                                             |

- `**/*.md`・`docs/**`・`.github/ISSUE_TEMPLATE/**` だけを変える PR では、軽いチェックが依存関係をインストールせずに成功する。
- fork からの PR のチェックは `pull_request` で動き、読み取り専用の権限を使う。

## 6. 表記と内部識別子

- `syy3code` にするのは、ユーザーに見える表記（ウィンドウタイトル、インストーラー名、ドキュメントの案内など）だけ。
- 内部識別子（`t3code`、`T3CODE_*`、`@t3tools/*`、`t3-code` MCP サーバー名など）は、本家からの cherry-pick と公式モバイルアプリとの互換性を保つため変えない。

## 7. してはいけないこと

詳細は [AGENTS.md](AGENTS.md)。特に次の 4 点は厳守する。

- **名前やパターンの一致でプロセスを kill しない:** `pkill -f` やワークツリー名での kill は、実行中のエージェント自身や他の開発サーバーを巻き込む。自分が起動時に控えた PID か、ポートの所有者を確認して止める。
- **本番データに書き込まない:** `~/.t3/userdata` と `~/.syy3code/userdata` は使用中のデータディレクトリ。開発サーバーやテストから書き込み用に開いたり掃除したりしない。
- **`--no-verify` を使わない:** git フックやチェックをバイパスしない。
- **秘密情報を書かない:** トークン、API キー、OAuth 設定ファイル、個人のローカルパスなどをコミット・PR・issue に含めない。

## 8. ライセンス

ソースコードは MIT ライセンス。T3 Code の商標・ブランドの扱いは [TRADEMARK.md](TRADEMARK.md) を参照。
