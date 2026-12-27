# syy3code

syy3code is an unofficial fork of T3 Code and M3 Code and is not affiliated with them. 上流の T3 Code / M3 Code の非公式な fork であり、提携していません。

Personal Windows / Linux fork of [M3 Code](https://github.com/MiaAI-Lab/m3code) (itself a fork of [T3 Code](https://github.com/pingdotgg/t3code)).

## 概要

**syy3code** は、コーディングエージェント用 GUI である [T3 Code](https://github.com/pingdotgg/t3code) → [M3 Code](https://github.com/MiaAI-Lab/m3code) をベースにした個人向けフォークです。

- **対応 OS:** Windows（WSL ランタイム同梱）および Linux のみ（macOS は対象外）。
- **外部通信の最小化:** M3 Code と同様にテレメトリ類を除去しており、さらに T3 Connect（アカウント連携・クラウド中継）や不要な自動通信も無効化しています（[docs/user/network-calls.md](./docs/user/network-calls.md)）。M3 Code 側の主な変更履歴は [MIA_CHANGELOG.md](./MIA_CHANGELOG.md) を参照してください。

## T3 Code・M3 Code との主な違い

サイドチャットのモデル指定・通常スレッドへの昇格・アーカイブ、利用枠の確認と予約タスクの再試行、リモートのエディタで開くときの SSH 案内、Webhook 通知、Windows の負荷警告などを追加・拡張しています。T3 Connect は使いません。詳しくは [T3 Code・M3 Code との違い](./docs/user/syy3code-differences.md) を参照してください。

## T3 Code / M3 Code との共存と内部識別子

- **サイドバイサイド共存:** 独自のアプリ ID（`com.syyisan.syy3code`）、インストール先、Electron プロファイル（`syy3code-v2`）、CLI コマンド（`syy3code`）、データディレクトリ（`~/.syy3code`）を使うため、既存の T3 Code や M3 Code と同じマシンに並べてインストールできます。
- **初回起動時のデータ引き継ぎ:** パッケージ版の初回起動時（`~/.syy3code/userdata` が未作成のとき）、`~/.t3` にある T3 Code / M3 Code の設定・履歴・ツール類を `~/.syy3code` へコピーします。コピー元の `~/.t3` は一切変更しません（空の状態から始めたい場合は起動前に `~/.syy3code/userdata` を作成してください）。
- **内部識別子の維持:** 上流からの cherry-pick でコンフリクトを増やさないため、コード内の識別子・パッケージ名・環境変数・MCP サーバー名（`t3code`、`T3CODE_*`、`@t3tools/*`、`t3-code` など）は意図的にそのまま残しています。

## インストールと更新

くわしい手順、プロキシの設定、アンインストールは [インストールの手引き](./docs/user/install.md)（英語）にあります。

### Windows（x64）

1. [GitHub Releases](https://github.com/syyisan/syy3-code/releases) からインストーラ（`.exe`）を取得して実行します。
2. 未署名ビルドのため、初回実行時に Windows SmartScreen の警告が出た場合は **詳細情報 → 実行**（**More info → Run anyway**）を選んでください。

### Linux（x64）: デスクトップアプリ

glibc 2.39 以降（Ubuntu 24.04 以降など）が必要です。最新の正式版を `~/Applications` に置いて起動します。

```bash
mkdir -p ~/Applications && cd ~/Applications &&
  curl -fLO https://github.com/syyisan/syy3-code/releases/latest/download/syy3code-x86_64.AppImage &&
  chmod +x syy3code-x86_64.AppImage &&
  ./syy3code-x86_64.AppImage
```

rc 版は [GitHub Releases](https://github.com/syyisan/syy3-code/releases) から取得してください。v1.2.2 以降（rc を含む）では、**設定 → 情報 → アプリ一覧** で、デスクトップのアプリ一覧に追加できます。

### Linux（x64）: 画面のないサーバー

デスクトップアプリを使わず、`syy3code` コマンドだけを入れられます。[サーバーへの入れ方](./docs/user/install.md#linux-without-the-desktop-app) のコマンドを実行してから、`syy3code service install` で常駐させます（[常駐の手引き](./docs/user/background-service.md)）。更新は `syy3code update` です。

### 自動更新（Windows と Linux の AppImage）

Stable では新しい正式版が、Nightly では新しい正式版と rc がサイドバーに表示されます。rc の初期設定は Nightly です。更新トラックは **設定 → 情報 → バージョン** で選べます。ダウンロードしてから再起動すると適用されます。更新情報は GitHub Releases（`https://github.com/syyisan/syy3-code/releases/download/update-feed/`）から取得し、Ed25519 署名を検証します。アプリ本体はその版の Release から取得します。`T3CODE_DISABLE_AUTO_UPDATE=1` または管理ポリシーで無効にできます。v1.2.0-rc.1 より前の版をお使いの場合は、GitHub Releases から新しい版のインストーラを取得し、手動で実行してください。

## リモート接続とモバイルアプリ

- **推奨リモート接続（Tailscale）:** 外出先や別端末からの接続には Tailscale を推奨します。デスクトップアプリの **Settings → Sharing & access → Tailscale HTTPS** を有効にしてペアリングしてください。手順の詳細は [docs/user/remote-access.md](./docs/user/remote-access.md#tailscale-https) を参照してください。
- **公式 T3 Code モバイルアプリとの接続:** ペアリングリンクのスキームは `t3code://` を維持しているため、公式 T3 Code モバイルアプリからそのままペアリングして利用できます。
- **モバイルアプリはこのリポジトリの対象外:** このリポジトリにはモバイルアプリのソースを含めていません。公式モバイルアプリから接続できるよう、サーバー側の互換性（ペアリング、認証、通信プロトコル、`packages/contracts`、`packages/client-runtime`）は保ちます。
- **モバイル通知の制限:** T3 Connect を無効化しているため、公式モバイルアプリのプッシュ通知および iOS の Live Activity / ウィジェットは利用できません。スマートフォンへの通知には [Webhook 通知](./docs/user/webhook-notifications.md)（IFTTT など）を使えます。

## 開発・ビルド・リリース

- **貢献ルール（ブランチ・コミット・PR）:** [CONTRIBUTING.md](./CONTRIBUTING.md)
- **Issue の運用とラベルの見方:** [docs/operations/syy3code-issues.md](./docs/operations/syy3code-issues.md)
- **作業を頼まれたエージェント向けの注意:** [docs/operations/syy3code-delegate-rules.md](./docs/operations/syy3code-delegate-rules.md)
- **リリース手順（GitHub Releases / 更新フィード配布）:** [docs/operations/syy3code-release.md](./docs/operations/syy3code-release.md)
- **ローカル開発・デスクトップビルド手順:** [docs/operations/00_development.md](./docs/operations/00_development.md)（`vp i`、`vp run dev`、`vp run dist:desktop:win`、`vp run dist:desktop:linux`）

## ライセンスと商標（License & Trademarks）

ソースコードは上流と同じ [MIT License](./LICENSE) で提供されています（サードパーティライセンス表記は [third-party-licenses](./third-party-licenses)）。

ただし **MIT ライセンスが適用されるのはソースコードのみ**であり、T3 Tools, Inc. の商標・ブランド（**T3 Code**、**T3 Connect**、**T3 Tools** の名称、ロゴ、アイコン等）に対する権利は含まれません。詳細は [TRADEMARK.md](./TRADEMARK.md) を参照してください。

syy3code のアプリアイコン（猫。`assets/syy3code/logo.svg`、`logo-small.svg` と、そこから生成するすべてのアイコン）は **MIT ライセンスの対象外**です。権利は syyisan が持ち（© syyisan）、無断での再利用はできません。作者: あおくじ（[X](https://x.com/AOKUJI_VR)）

syy3code は個人による非公式フォークであり、T3 Tools, Inc. および MiaAI-Lab とは提携・承認関係にありません。
