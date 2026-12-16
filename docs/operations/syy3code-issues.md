# syy3code の issue 運用

`syyisan/syy3-code` の作業はすべて GitHub issue で管理する。ブランチ・コミット・PR のルールは [CONTRIBUTING.md](../../CONTRIBUTING.md)。

## 起票

- 作業の前に issue を立てる。やることは決まっているが後回しにする作業も open issue として残す。
- issue と PR のタイトル・本文、コメントは[日本語で書く](../../CONTRIBUTING.md#language)。
- 別の人や AI エージェントが issue 本文だけを読んで着手できるように書く。
- 安いモデルが下書きした issue は、Opus または Gemini Neon 級のモデルがレビューして整える。
- 次の版に入れる予定の issue は、その版の[マイルストーン](#マイルストーン)に入れる。

## 状態

すべてのエージェントがオーナー（`syyisan`）の GitHub アカウントで動くため、Assignee（担当者）だけでは誰が作業中か分からない。Assignee・ラベル・コメントの組み合わせで状態を示す。

| 状態                     | Assignee | ラベル           | 残すコメント                                                   |
| ------------------------ | -------- | ---------------- | -------------------------------------------------------------- |
| 着手待ち                 | 空       | `ready`          | なし                                                           |
| 作業中                   | 設定する | `in-progress`    | `着手: <作業者>`（モデル名または人名、スレッドや PR のリンク） |
| オーナーの判断待ち       | 外す     | `needs-decision` | 確認したい質問と、それぞれの推奨案                             |
| 他の issue 待ち          | 外す     | `blocked`        | `#N 待ち`                                                      |
| 中断（誰でも引き継ぎ可） | 外す     | `ready`          | 引き継ぎメモ: 作業ブランチ名、完了した範囲、次にやること       |

## 進め方

1. **選ぶ:** `ready` が付き、Assignee が空で、`in-progress`・`needs-decision`・`blocked` のどれも付いていない open issue だけに着手できる（急がないものには `later` も付く）。
2. **着手する:** Assignee を設定し、`in-progress` を付け、`着手: <作業者>` をコメントしてから作業を始める。
3. **中断・保留する:** 理由を問わず手を止めるときは `in-progress` と Assignee を外し、[状態](#状態)の表に従って `needs-decision`・`blocked`・`ready` のラベルと引き継ぎのコメントを残す。
4. **完了する:** issue の「完了条件」をすべて満たしたら閉じる。コミットメッセージか PR 本文の `Closes #N` は、デフォルトブランチ（`main`）に入った時点で自動的に閉じる。

## PR との紐付け

PR の作り方は [CONTRIBUTING.md](../../CONTRIBUTING.md#pr-flow)、CI の動かし方は [CI/CD](../../CONTRIBUTING.md#ci-cd)。issue とは次のように紐付ける。

- PR 本文の `Closes #N` は、`main` へのマージで issue を閉じる。issue の一部だけを扱う PR は `Refs #N` にして、issue は open のままにする。
- PR には issue と同じ[マイルストーン](#マイルストーン)を設定する。
- PR を作ったら、そのリンクを issue にコメントする。
- レビュー待ちの間も、issue は[作業中](#状態)のままにする。マージせずに中断するときは[進め方](#進め方)に従い、引き継ぎメモに PR のリンクも残す。

本家取り込みの PR は、[台帳の書き方](syy3code-upstream-ledger.md#台帳の書き方)に沿って取り込み issue 番号のファイルを追加する。

## マイルストーン

- rc ごとに、タグと同名の GitHub Milestone を作る（例: `v1.1.100-rc.4`）。
- その版に入れる予定の issue と、その PR を入れる。
- タグを打つ前に、未完了の issue と未マージの PR を次の版の Milestone へ移す。
- リリース後に Milestone を close する。

コマンドは[リリース手順](syy3code-release.md#every-release)を参照。

## ラベル一覧

### 種類

| ラベル           | 意味                                     |
| ---------------- | ---------------------------------------- |
| `enhancement`    | 機能追加・改善                           |
| `bug`            | 不具合                                   |
| `upstream`       | T3 / M3 本家からの取り込み               |
| `upstream-watch` | 週次の本家コミット監視レポート（自動用） |
| `task`           | 機能でも不具合でもない作業・調査         |
| `documentation`  | ドキュメントの改善・追加                 |

### 状態

| ラベル           | 意味                                                |
| ---------------- | --------------------------------------------------- |
| `ready`          | 仕様が決まっていて誰でも着手できる                  |
| `in-progress`    | 作業中（担当者が着手済み）                          |
| `needs-decision` | オーナーの判断待ち。着手しない                      |
| `blocked`        | 他の issue 待ちで保留（本文かコメントに `#N 待ち`） |
| `later`          | 急がない。いつかやる                                |

### 場所 (`area:*`)

| ラベル         | 意味                           |
| -------------- | ------------------------------ |
| `area:web`     | `apps/web`                     |
| `area:desktop` | `apps/desktop`（Electron）     |
| `area:mobile`  | 公式 T3 モバイルアプリとの連携 |
| `area:server`  | `apps/server`・provider        |
| `area:release` | ビルド・リリース・CI           |

### OS

| ラベル    | 意味         |
| --------- | ------------ |
| `windows` | Windows 固有 |
| `linux`   | Linux 固有   |
