# 本家取り込み台帳

T3 Code（`pingdotgg/t3code`）と M3 Code（`MiaAI-Lab/m3code`）から取り込んだ変更を [upstream-ledger/](upstream-ledger/) に記録する。取り込みとマイグレーションの基本ルールは [CONTRIBUTING.md](../../CONTRIBUTING.md#3-コミットと本家からの取り込み) を参照。

- [#5・#64 OMP のサブエージェントの表示と、残っていた確認](upstream-ledger/syy3-5.md)
- [#13 削除した取り込みスレッドの復元と、再接続後の読み直し](upstream-ledger/syy3-13.md)
- [#35 SQLite の読み取り、同期、Usage の高速化](upstream-ledger/syy3-35.md)
- [#40 送信ショートカットと添付のパス挿入、他ホストの新規スレッドリンク](upstream-ledger/40.md)
- [#41 オフラインになりやすいマシンを待たない同期](upstream-ledger/41.md)
- [#42 `check:changed` の i18n 検査とコンパクト出力、開発用の設定](upstream-ledger/syy3-42.md)
- [#43 複数の環境の検索から、サブエージェントと委譲されたスレッドを外す](upstream-ledger/syy3-43.md)
- [#44 最近のスレッド検索履歴と未使用ナビ項目の非表示](upstream-ledger/44.md)
- [#45: 音声認識モデルの手動アンロード](upstream-ledger/syy3-45.md)
- [#46 ACP v1 の型を schema-v1.35.0 へ更新](upstream-ledger/syy3-46.md)
- [#47 プレビュー中ファイルのドラフト追加、Agent tasks、設定からのインポート](upstream-ledger/47.md)
- [#52 パスワード付きのファイルのプレビュー](upstream-ledger/52.md)
- [#58 環境名の変更（区切り 1）](upstream-ledger/58-1.md)
- [#58 環境のピン留め（区切り 2）](upstream-ledger/58-2.md)
- [#58 履歴の先読み（区切り 3）](upstream-ledger/58-3.md)
- [#59 Welcome からの Claude Code・Codex・Antigravity の導入とサインイン](upstream-ledger/syy3-59.md)
- [#61 Markdown、リンクチップ、字下げ、プレビュー、作業ログの表示の修正](upstream-ledger/61.md)
- [#70 Codex のログインの状態を確かめるシナリオ](upstream-ledger/syy3-70.md)
- [#71 `serve --tailscale-serve` のペアリング QR](upstream-ledger/syy3-71.md)
- [#92 スレッドの移動と履歴ナビゲーション](upstream-ledger/syy3-92.md)
- [#93 定期タスクのゲートスクリプトと送信方式](upstream-ledger/syy3-93.md)
- [#102 デスクトップのポップアウトウィンドウ](upstream-ledger/102.md)
- [#103 の区切り 1: 音声入力の録音と入力を失わないようにする](upstream-ledger/syy3-103-1.md)
- [#103 の区切り 2: 音声入力を軽く、速くする](upstream-ledger/syy3-103-2.md)
- [#103 の区切り 3: 音声入力の言語とアクセシビリティ](upstream-ledger/syy3-103-3.md)
- [#103 の区切り 4: 音声入力の新しい操作と小さい改善](upstream-ledger/syy3-103-4.md)
- [#104 バックグラウンドのコンテキスト圧縮](upstream-ledger/syy3-104.md)
- [#105 プロバイダー利用量と上限表示](upstream-ledger/105.md)
- [#107 ブラウザーの操作と録画、注釈チップ、ファイルツリー（区切り 1）](upstream-ledger/syy3-107-1.md)
- [#107 ファイルの行の引用（区切り 2）](upstream-ledger/syy3-107-2.md)
- [#107 端末が開くページをスレッドのブラウザーに出す（区切り 3）](upstream-ledger/syy3-107-3.md)
- [#108 MCP の URL の表示、秘密の入力カード](upstream-ledger/syy3-108.md)
- [#109 端末パネルの検索・表示・操作の改善](upstream-ledger/109.md)
- [#110 委譲・サブエージェント・バックグラウンド待機](upstream-ledger/110.md)
- [#112 デスクトップの SSH 接続の再接続を安定させる（区切り 1）](upstream-ledger/syy3-112-1.md)
- [#112 経路が切れたときに、直接接続を別の経路へ移す（区切り 2）](upstream-ledger/syy3-112-2.md)
- [#112 SSH の経路の探し方、クローン先の URL、リンク画面の再接続（区切り 3）](upstream-ledger/syy3-112-3.md)
- [#113 プロバイダーの修正 129 件](upstream-ledger/113.md)
- [#113 Codex と OpenCode の残りの不具合](upstream-ledger/syy3-113-codex-opencode.md)
- [#253 #246 で見送った修正と前提機能](upstream-ledger/253.md)
- [#267 再開したサブエージェントの作業中表示と、利用上限からの再開](upstream-ledger/267.md)
- [#268 Claude の裏の子スレッド](upstream-ledger/268.md)
- [#269 Pi と ACP のサブエージェントの完了と失敗](upstream-ledger/269.md)
- [#270 委譲した子の起動情報](upstream-ledger/270.md)
- [#271 サブエージェントのカードの文字と開閉状態](upstream-ledger/271.md)
- [#272 サブエージェントの作業行と完了通知の折りたたみ](upstream-ledger/272.md)
- [#273 Lineage の行の状態・題名・再描画](upstream-ledger/273.md)
- [#274 委譲先がワークツリーに書いたファイルをリンクから開く](upstream-ledger/274.md)
- [#275 サブエージェントが多いスレッドの性能](upstream-ledger/275.md)
- [#276 サブエージェントの一覧と詳細を見るパネル](upstream-ledger/276.md)
- [#278 スレッド一覧の読み取りを索引で軽くする](upstream-ledger/278.md)
- [#283 最初のワークツリー送信の基準ブランチと、マシンを切り替えた下書きの作業場所](upstream-ledger/283.md)
- [#284 WSLg でドラッグ操作が効かない不具合](upstream-ledger/284.md)
- [#285 スレッドごとの MCP サーバーとスキル](upstream-ledger/285.md)
- [#292 利用上限のリセット直後に拒否された自動再開の再試行](upstream-ledger/292.md)
- [#302 ワークツリーの準備・引き継ぎとブランチの切り替えの競合](upstream-ledger/302.md)
- [#303 大きな DB の更新と Windows サービスの修復](upstream-ledger/303.md)
- [#304 更新の途中の終了・取り消し・再起動](upstream-ledger/304.md)
- [#305 失効・サインアウトと同時に動く処理](upstream-ledger/305.md)
- [#306 セッションの再開とターンの処理の不具合](upstream-ledger/306.md)
- [#307 再起動後の続行、待機の解除、スレッド整理の競合](upstream-ledger/307.md)
- [#308 予約タスクとワークフローの実行の抜けとずれ](upstream-ledger/308.md)
- [#312 巻き戻しと差分で元のファイルと履歴を保つ](upstream-ledger/312.md)
- [#313 会話の保存・削除・移行で復元に必要な履歴を保つ](upstream-ledger/313.md)
- [#314 作業ツリーの準備と再試行で作業を失わない](upstream-ledger/314.md)
- [#315 新規スレッドと追加リポジトリの基準ブランチをそろえる](upstream-ledger/syy3-315.md)
- [#316 スレッドの移動や分岐のあとも履歴・添付・返信先を引き継ぐ](upstream-ledger/syy3-316.md)
- [#316 ほか、取り込み issue の棚卸し（その 2、2026-12-25）](upstream-ledger/syy3-audit-2.md)
- [#317 下書きの復元と送信の失敗で入力を保つ](upstream-ledger/syy3-317.md)
- [#318 保存した入力を復元して使い直せるようにする](upstream-ledger/syy3-318.md)
- [#319 添付を含む入力を、編集中と送信のときに保つ](upstream-ledger/syy3-319.md)
- [#320 キューと停止・割り込みを処理して次の入力へ進む](upstream-ledger/syy3-320.md)
- [#321 開始を再試行しても重複せず処理を続ける](upstream-ledger/syy3-321.md)
- [#322 失敗・停止したターンの結果と状態をそろえる](upstream-ledger/syy3-322.md)
- [#323 プロバイダーの再開で別のセッションを干渉させない](upstream-ledger/syy3-323.md)
- [#324 サブエージェントの起動・停止・完了を親に反映する](upstream-ledger/syy3-324.md)
- [#325 予約タスクを予定どおり一度だけ起動する](upstream-ledger/syy3-325.md)
- [#326 ワークフローのステップと履歴を正しく進める](upstream-ledger/syy3-326.md)
- [#327 Webhook のフィルター・埋め込み・重複判定の食い違いと、設定の保存](upstream-ledger/syy3-327.md)
- [#328 選択した変更のステージとコミット](upstream-ledger/328.md)
- [#329 同期・チェックアウトで追跡ブランチと作業ツリーを保つ](upstream-ledger/syy3-329.md)
- [#330 CLI とサーバーを更新・再起動して起動状態を回復する](upstream-ledger/syy3-330.md)
- [#331 デスクトップの更新を完了し再起動できるようにする](upstream-ledger/syy3-331.md)
- [#332 接続し直しても正しい環境と権限で作業を続ける](upstream-ledger/syy3-332.md)
- [#333 再接続や並行操作のあとスレッドの状態を同期する](upstream-ledger/syy3-333.md)
- [#334 会話検索で長い入力を扱っても止まらないようにする](upstream-ledger/334.md)
- [#335 大きな差分を開き直してもスレッドが落ちないようにする](upstream-ledger/335.md)
- [#336 検索の一致・順位・強調表示をそろえる](upstream-ledger/336.md)
- [#337 PR と Issue の一覧・詳細・レビューの不具合を直す（区切り 1）](upstream-ledger/syy3-337-1.md)
- [#337 PR と Issue の一覧・詳細・レビューの不具合を直す（区切り 2）](upstream-ledger/syy3-337-2.md)
- [#337 PR と Issue の一覧・詳細・レビューの不具合を直す（区切り 3）](upstream-ledger/syy3-337-3.md)
- [#337 PR と Issue の一覧・詳細・レビューの不具合を直す（区切り 4）](upstream-ledger/syy3-337-4.md)
- [#337 PR と Issue の一覧・詳細・レビューの不具合を直す（区切り 5）](upstream-ledger/syy3-337-5.md)
- [#337 PR と Issue の一覧・詳細・レビューの不具合を直す（区切り 6）](upstream-ledger/syy3-337-6.md)
- [#338 PR の紐付けと、GitHub・GitLab などのリンク解決を直す](upstream-ledger/syy3-338.md)
- [#338 区切り 2: PR の作成・検出とスレッドへの紐付け](upstream-ledger/syy3-338-2.md)
- [#338 区切り 3: GitHub のリンク解決・記法・エラー表示](upstream-ledger/syy3-338-3.md)
- [#338 区切り 4: GitLab の MR・Issue とリンク解決](upstream-ledger/syy3-338-4.md)
- [#338 区切り 5: リモート URL とリポジトリの解決](upstream-ledger/syy3-338-5.md)
- [#338 区切り 6: Forgejo・Azure DevOps・Linear](upstream-ledger/syy3-338-6.md)
- [#339 入力欄の編集・候補・貼り付けの不具合を直す（残り）](upstream-ledger/syy3-339-9.md)
- [#339 入力欄の編集・候補・貼り付けの不具合を直す（区切り 1）](upstream-ledger/syy3-339-1.md)
- [#339 入力欄の編集・候補・貼り付けの不具合を直す（区切り 2）](upstream-ledger/syy3-339-2.md)
- [#339 入力欄の編集・候補・貼り付けの不具合を直す（区切り 3）](upstream-ledger/syy3-339-3.md)
- [#339 入力欄の編集・候補・貼り付けの不具合を直す（区切り 4）](upstream-ledger/syy3-339-4.md)
- [#339 入力欄の編集・候補・貼り付けの不具合を直す（区切り 5）](upstream-ledger/syy3-339-5.md)
- [#339 入力欄の編集・候補・貼り付けの不具合を直す（区切り 6）](upstream-ledger/syy3-339-6.md)
- [#339 入力欄の編集・候補・貼り付けの不具合を直す（区切り 7）](upstream-ledger/syy3-339-7.md)
- [#339 入力欄の編集・候補・貼り付けの不具合を直す（区切り 8）](upstream-ledger/syy3-339-8.md)
- [#340 会話の表示・スクロール・質問カードの不具合を直す](upstream-ledger/syy3-340.md)
- [#340・#341・#437・#420 の残り](upstream-ledger/syy3-340-rest.md)
- [#853 多くのエージェントが動いている時の操作の待ち](upstream-ledger/syy3-853.md)
- [#958 Cursor SDK を 1.7.0 に上げる](upstream-ledger/syy3-958.md)
- [#341 各プロバイダーの会話の状態と、モデルの選択・利用量の表示を直す](upstream-ledger/syy3-341.md)
- [#341 新しい会話を、使えるプロバイダーのあるマシンで開く](upstream-ledger/syy3-341-10.md)
- [#341 Claude の会話が、組織の制限で変わったモデルに従う](upstream-ledger/syy3-341-11.md)
- [#341 会話の取り込み: 題名と、ホームのプロジェクト](upstream-ledger/syy3-341-12.md)
- [#341 残りの修正: Codex・Antigravity・OpenCode・Pi と、開始中の停止](upstream-ledger/syy3-341-13.md)
- [#341 の区切り 2: プロバイダーの利用量と制限を正しく表示する](upstream-ledger/syy3-341-2.md)
- [#341 の区切り 3: ACP の接続と会話の結果を正しく反映する](upstream-ledger/syy3-341-3.md)
- [#341 の区切り 4: Cursor のセッションと結果を正しく反映する](upstream-ledger/syy3-341-4.md)
- [#341 の区切り 5: Claude の会話とコマンドの状態を正しく反映する](upstream-ledger/syy3-341-5.md)
- [#341 の区切り 6: Codex の会話とコマンドの状態を正しく反映する](upstream-ledger/syy3-341-6.md)
- [#341 区切り 7: OpenCode のモデル・費用・ファイル操作を直す](upstream-ledger/syy3-341-7.md)
- [#341 区切り 8: プロバイダーの一覧・設定・認証を直す](upstream-ledger/syy3-341-8.md)
- [#341 区切り 9: ほかのプロバイダーからの取り込みと、残りの修正](upstream-ledger/syy3-341-9.md)
- [#343 の区切り 1: ワークフローの一覧と定義の編集を直す](upstream-ledger/syy3-343-1.md)
- [#343 の区切り 2: ワークフローの実行の状態と、ステップの概要を直す](upstream-ledger/syy3-343-2.md)
- [#343 の区切り 3: 予約タスクの設定を保存して実行先を選べるようにする](upstream-ledger/syy3-343-3.md)
- [#342 ほか、取り込み issue の棚卸し（その 2）で見つけた小さい残り](upstream-ledger/syy3-audit-small-2.md)
- [#344 ワークフローの一覧のプレビューと質問待ちを軽く読む](upstream-ledger/syy3-344.md)
- [#345 の区切り 1: 音声の辞書・モデルの取得・ストリーミングの結果を直す](upstream-ledger/syy3-345-1.md)
- [#345 の区切り 2: 録音・マイク・下書きへの挿入を直す](upstream-ledger/syy3-345-2.md)
- [#346 の区切り 1: 組み込みブラウザーで入力したアドレスを正しい接続先で開く](upstream-ledger/syy3-346-1.md)
- [#346 の区切り 2: 組み込みブラウザーのタブと操作結果を保つ](upstream-ledger/syy3-346-2.md)
- [#346 の区切り 3: プレビューのタブと開いた位置を復元する](upstream-ledger/syy3-346-3.md)
- [#346 の区切り 4: 正しい環境でプレビューを開いて操作する](upstream-ledger/syy3-346-4.md)
- [#346 の区切り 5: HTML プレビューを開き、表示と位置を保つ](upstream-ledger/syy3-346-5.md)
- [#347 の EPUB プレビューの作り直し](upstream-ledger/syy3-347-epub.md)
- [#347 の区切り 2: PDF の検索・表示・選択を正しく動かす](upstream-ledger/syy3-347-2.md)
- [#347 の区切り 3: 表計算プレビューの値・選択・移動を正しく表示する](upstream-ledger/syy3-347-3.md)
- [#347 の区切り 4: Word 文書プレビューの文字・リンク・コピーを正しくする](upstream-ledger/syy3-347-4.md)
- [#347 の区切り 6: 画像・音声・動画をプレビューで正しく確かめる](upstream-ledger/syy3-347-6.md)
- [#347 の区切り 7: 表示だけで完結する残りのプレビューの修正](upstream-ledger/syy3-347-7.md)
- [#347 の区切り 8: プレビューの小さい修正の残り](upstream-ledger/syy3-347-8.md)
- [#348 差分とソースの表示、ファイルを開く操作を直す](upstream-ledger/syy3-348.md)
- [#349 の区切り 1: コピーした Markdown の画像と代替テキストを保つ](upstream-ledger/syy3-349-1.md)
- [#349 の区切り 2: クリップボードへコピーした Markdown の構造を保つ](upstream-ledger/syy3-349-2.md)
- [#349 の区切り 3: Markdown のリンクとコードをクリックして開けるようにする](upstream-ledger/syy3-349-3.md)
- [#349 の区切り 4: チャットとファイルの Markdown を正しく表示する](upstream-ledger/syy3-349-4.md)
- [#349 の区切り 5: 引用から元の行を開いてコメントできるようにする](upstream-ledger/syy3-349-5.md)
- [#349 の区切り 6: 数式・引用・HTML の前後で脚注を保つ](upstream-ledger/syy3-349-6.md)
- [#349 の区切り 7: `$` を含むファイルのリンクと `@pierre/words` の更新](upstream-ledger/syy3-349-7.md)
- [#349 の区切り 8: 画像の大きさの記録と、レビューの軽い直し](upstream-ledger/syy3-349-8.md)
- [#349 の区切り 9: 長い Markdown の見出しリンクと、残りの機能の抜け](upstream-ledger/syy3-349-9.md)
- [#349 の区切り 10: 一部だけ入れていたものの残りと、開く位置の設定の判断](upstream-ledger/syy3-349-10.md)
- [#349 の区切り 11: 右から左に書く文字を含む表の Copy as PNG](upstream-ledger/syy3-349-11.md)
- [#349 の区切り 12: 描画した Markdown の中の検索](upstream-ledger/syy3-349-12.md)
- [#349 の区切り 13: Markdown の小さい修正の残り](upstream-ledger/syy3-349-13.md)
- [#350 作業ログとコマンド出力の表示を直す（区切り A）](upstream-ledger/syy3-350.md)
- [#350 作業ログとコマンド出力の表示を直す（区切り C）](upstream-ledger/syy3-350-3.md)
- [#350 作業ログの状態と展開した行の表示を直す（区切り B）](upstream-ledger/syy3-350-2.md)
- [#351 と #92 の残り](upstream-ledger/syy3-351-7.md)
- [#351 サイドバーと、スレッドの整理・題名・スヌーズを直す（区切り 1）](upstream-ledger/syy3-351-1.md)
- [#351 サイドバーと、スレッドの整理・題名・スヌーズを直す（区切り 2）](upstream-ledger/syy3-351-2.md)
- [#351 サイドバーと、スレッドの整理・題名・スヌーズを直す（区切り 3）](upstream-ledger/syy3-351-3.md)
- [#351 サイドバーと、スレッドの整理・題名・スヌーズを直す（区切り 4）](upstream-ledger/syy3-351-4.md)
- [#351 サイドバーと、スレッドの整理・題名・スヌーズを直す（区切り 5）](upstream-ledger/syy3-351-5.md)
- [#351 サイドバーと、スレッドの整理・題名・スヌーズを直す（区切り 6）](upstream-ledger/syy3-351-6.md)
- [#352 の区切り 1: プロジェクトと作業フォルダーの表示・選択を正しく行う](upstream-ledger/syy3-352-1.md)
- [#352 の区切り 2: 初回に正しいプロジェクトと実行環境を選ぶ](upstream-ledger/syy3-352-2.md)
- [#352 の区切り 3: プロジェクトのアイコンと略称を正しく表示する](upstream-ledger/syy3-352-3.md)
- [#352 の区切り 4: スレッド詳細に環境・作業ツリー・リンクを正しく表示する](upstream-ledger/syy3-352-4.md)
- [#353 の区切り 1: 端末セッションの表示・入力・復元を安定させる](upstream-ledger/syy3-353-1.md)
- [#353 の区切り 1 の続き: 端末のリンクを、上流の汎用パターンにそろえる](upstream-ledger/syy3-353-1b.md)
- [#353 の区切り 2: 診断の表示、負荷の判定、ログのローテーションを直す](upstream-ledger/syy3-353-2.md)
- [#353 の区切り 3: デバイスの起動・停止・表示を直す](upstream-ledger/syy3-353-3.md)
- [#353 の区切り 4: 起動直後の画面とフォルダーの選び方を直す](upstream-ledger/syy3-353-4.md)
- [#353 の区切り 5: SSH の起動のロックと、Azure DevOps の接続先を直す](upstream-ledger/syy3-353-5.md)
- [#354 ショートカット・右クリック・支援技術での操作を直す（区切り 1）](upstream-ledger/syy3-354-1.md)
- [#354 ショートカット・右クリック・支援技術での操作を直す（区切り 2）](upstream-ledger/syy3-354-2.md)
- [#354 ショートカット・右クリック・支援技術での操作を直す（区切り 3）](upstream-ledger/syy3-354-3.md)
- [#354 ショートカット・右クリック・支援技術での操作を直す（区切り 4）](upstream-ledger/syy3-354-4.md)
- [#355 設定の検索・保存・対象の選択とテーマを直す（区切り 1）](upstream-ledger/syy3-355-1.md)
- [#355 設定の検索・保存・対象の選択とテーマを直す（区切り 2）](upstream-ledger/syy3-355-2.md)
- [#355 設定の検索・保存・対象の選択とテーマを直す（区切り 3）](upstream-ledger/syy3-355-3.md)
- [#355 設定の検索・保存・対象の選択とテーマを直す（区切り 4）](upstream-ledger/syy3-355-4.md)
- [#355 設定の検索・保存・対象の選択とテーマを直す（区切り 5）](upstream-ledger/syy3-355-5.md)
- [#356 デスクトップの別ウィンドウと通知の不具合を直す（区切り 1）](upstream-ledger/syy3-356-1.md)
- [#356 デスクトップの別ウィンドウと通知の不具合を直す（区切り 2）](upstream-ledger/syy3-356-2.md)
- [#362 レビュー専用のスレッドを PR のマージ後に片付ける](upstream-ledger/362.md)
- [#369 T3 Code v0.1.17 までの DB の引き取り](upstream-ledger/syy3-369.md)
- [#384 巻き戻しで無視対象のファイルが消える経路](upstream-ledger/syy3-384.md)
- [#395 AppImage の更新に失敗しても元のファイルが残るようにする](upstream-ledger/395.md)
- [#409 予約タスクとワークフローの実行の、停止や同時の編集で抜ける・ずれる残りの経路](upstream-ledger/409.md)
- [#410 Node.js の 2026 年 12 月の脆弱性](upstream-ledger/syy3-410.md)
- [#420 画面側の性能（差分、パレット、プロジェクトの一覧）](upstream-ledger/syy3-420-web.md)
- [#420 見送っていた性能改善、サーバーと通信の側（区切り 1）](upstream-ledger/syy3-420-1.md)
- [#426 組み込みブラウザーの Chrome 159.0.8154.112](upstream-ledger/426.md)
- [#427 Windows 更新時のフォルダー消失と WSL・WSLg・SnapShot の不具合](upstream-ledger/427.md)
- [#428 Windows のパスの解決、PowerShell の端末リンク、CRLF の扱い](upstream-ledger/428.md)
- [#429 Linux のメモリの誤警告・ランチャーの検出・GNOME・端末の貼り付け](upstream-ledger/429.md)
- [#430 外向き通信の OS 証明書の信頼・管理ポリシー・起動時の不具合](upstream-ledger/syy3-430.md)
- [#431 Claude Opus 5.6 と Sonnet 5.6](upstream-ledger/431.md)
- [#432 貼り付けた API キーと秘密の値を会話に残さない](upstream-ledger/432.md)
- [#433 画面共有のマスク（配信モード）](upstream-ledger/433.md)
- [#434 サイドバーのプロジェクト・スレッドを環境ごとに絞り込めるようにする](upstream-ledger/434.md)
- [#435 負荷の高いマシンから重いスレッドを移す提案](upstream-ledger/syy3-435.md)
- [#436 デスクトップ通知を減らす設定と、プッシュの中止](upstream-ledger/436.md)
- [#437 描画・キャッシュ・検索・読み取りの性能](upstream-ledger/437.md)
- [#437・#420 性能の改善の残り](upstream-ledger/syy3-437-rest.md)
- [#439 リンク先の機械での作業ツリーの分離](upstream-ledger/syy3-439.md)
- [#451 更新が保留の間の単独のサーバーの起動](upstream-ledger/451.md)
- [#464 内容検索が git の設定に左右される不具合](upstream-ledger/464.md)
- [#502 待っている Webhook の配信をタスクごとに探す索引](upstream-ledger/syy3-502.md)
- [#504 送信に失敗したメッセージのコピーと、再接続中の送信](upstream-ledger/504.md)
- [#506 「今すぐ送信」で動いた追加の依頼の待機](upstream-ledger/506.md)
- [#510 開いたファイルの保存で、エージェントの変更を上書きしない](upstream-ledger/syy3-510.md)
- [#514 Windows の起動の警告・ウィンドウの復帰と、Linux のメモリ判定・スコープ・タブの描画](upstream-ledger/syy3-514.md)
- [#515 チェックポイントのスナップショット待ち、submodule の索引、差分の上限](upstream-ledger/515.md)
- [#516 期限切れのシステム CA・SSH の Include の循環・CLI の設定書き込みの競合](upstream-ledger/syy3-516.md)
- [#528 再起動で切れたターンの続きを、後の依頼より先に処理する](upstream-ledger/syy3-528.md)
- [#532 差分パネルの、一覧から漏れていた修正](upstream-ledger/532.md)
- [#538 ファイルとプレビューの、一覧から漏れていた上流の変更](upstream-ledger/538.md)
- [#552 ワークツリーの準備中の再起動と、OpenCode のコマンド中の追加の指示](upstream-ledger/syy3-552.md)
- [#557 終わったワークフローが、期限切れの合図や残った待ちで動かないようにする](upstream-ledger/syy3-557.md)
- [#569 停止と合図が重なったときの再実行と、無限の ttl・timeout・sleep](upstream-ledger/syy3-569.md)
- [#645 正常なプロバイダーの版のお知らせ・入っている版・利用量を古いまま残さない](upstream-ledger/syy3-645.md)
- [#309 端末の共通コードのパッケージへの移動（段階 1）](upstream-ledger/syy3-309-1.md)
- [#726 一覧から漏れていた GitLab・Forgejo・Git リモートの修正](upstream-ledger/syy3-726.md)
- [#727 取りこぼしていたプロバイダーの修正 8 件](upstream-ledger/syy3-727.md)
- [#743 2 GiB までの添付](upstream-ledger/syy3-743.md)
- [#744 検索の索引の作り直しが要る上流の修正](upstream-ledger/syy3-744.md)
- [#782 保存してあるターンの終わりを turn.terminal で決める](upstream-ledger/syy3-782.md)
- [#791 引用へ移動した後の「最後へ移動」](upstream-ledger/syy3-791.md)
- [#836 上流の移行 182 まで適用した DB の引き取り](upstream-ledger/syy3-836.md)
- [#111 開発ツールの小さい修正（区切り 1）](upstream-ledger/syy3-111-1.md)
- [#111 アダプター共通のテスト（区切り 2）](upstream-ledger/syy3-111-2.md)
- [#111 lint のルール 3 つ（区切り 3）](upstream-ledger/syy3-111-3.md)
- [#839 上流の `fix(server)` の修正](upstream-ledger/syy3-839.md)
- [#839 委譲、予約、ワークフローの修正](upstream-ledger/syy3-839-delegation.md)
- [#839 PR、プレビュー、その他の修正](upstream-ledger/syy3-839-pr-preview.md)
- [#839 再起動や予約の後の、質問の答え](upstream-ledger/syy3-839-restart-answers.md)
- [#839 復元したバックアップと、利用上限の後の予約](upstream-ledger/syy3-839-restore-limits.md)
- [#839 #840 #841 上流の残りの修正](upstream-ledger/syy3-839-rest.md)
- [#840 リンク、検索、ファイルの修正 26 件](upstream-ledger/syy3-840-c.md)
- [#840 表示と小さな改善 26 件](upstream-ledger/syy3-840-d.md)
- [#840 入力の消失と、固まる・止まる不具合（区切り 1）](upstream-ledger/syy3-840-1.md)
- [#840 操作できない不具合の前半（区切り 2）](upstream-ledger/syy3-840-2.md)
- [#840 操作できない不具合の後半（区切り 3）](upstream-ledger/syy3-840-3.md)
- [#840 差分のコピー（区切り 4）](upstream-ledger/syy3-840-4.md)
- [#841 CI を短くする変更](upstream-ledger/syy3-841-ci.md)
- [#841 性能の改善: 会話の操作のときの読み取り](upstream-ledger/syy3-841-p1.md)
- [#841 性能の改善: Git の状態、PR、issue](upstream-ledger/syy3-841-p2.md)
- [#841 性能の改善: プロバイダー、起動、デバイス](upstream-ledger/syy3-841-p3.md)
- [#841 Claude の SDK の更新と、止まった MCP サーバーの待ち時間](upstream-ledger/syy3-841-claude-sdk.md)
- [#841 性能の改善: 画面、停止、配布](upstream-ledger/syy3-841-p4.md)
- [#841 性能の改善: ツールの呼び出しで会話の画面を描き直さない](upstream-ledger/syy3-841-rerender.md)
- [#841 プロバイダーと CLI の修正（区切り 1）](upstream-ledger/syy3-841.md)
- [#841 F1 の区切り 1: プロバイダー・PR 一覧・CLI の修正](upstream-ledger/syy3-841-f1.md)
- [#841 F1 の区切り 2: 画面・Cursor・GitHub・CLI の残り](upstream-ledger/syy3-841-f1-2.md)
- [#841 Claude、共有の部品、テスト（区切り 2）](upstream-ledger/syy3-841-2.md)
- [#841 とても長いスレッドでのエージェントの切り替え](upstream-ledger/syy3-841-switch.md)
- [#841 残りの性能の改善: 作業フォルダーの移動、文字コードの判定](upstream-ledger/syy3-841-rest.md)
- [#841 PR と issue の読み取り（5 件）](upstream-ledger/syy3-841-pr-reads.md)
- [#841 来た元のスレッドを 1 回で開く（`62957`）](upstream-ledger/syy3-841-62957.md)
- [#841 GitLab の承認と取り消しを MR に出す（`36318`）](upstream-ledger/syy3-841-gitlab-approval.md)
- [#841 Antigravity の裏のコマンド（案 1: 30 分を過ぎたコマンド）](upstream-ledger/syy3-841-antigravity-bg.md)
- [#841 起動の速さ、処理の詰まり、利用枠の棒](upstream-ledger/syy3-841-startup.md)
- [#841 入れていないもの（issue のコメントから写した分）](upstream-ledger/syy3-841-pending.md)
- [取り込み issue の棚卸し（2026-12-25）](upstream-ledger/syy3-audit-1225.md)
- [#852 長い会話の履歴をページで読む](upstream-ledger/syy3-852.md)
- [#86 Antigravity の利用量の記録](upstream-ledger/syy3-86.md)
- [取り込み issue の棚卸しで見つけた、小さい残り](upstream-ledger/syy3-audit-small.md)
- [#896 新しい上流の修正（区切り 2: Web・デスクトップ・CI）](upstream-ledger/syy3-896-web.md)
- [見ている Claude のスレッドを短い休みの間は止めない（`63711`）](upstream-ledger/syy3-63711.md)
- [#928 上流 12-25 の修正（区切り 5: `93aee8ed75` より後）](upstream-ledger/syy3-928-5.md)
- [#928 上流 12-25 の修正（区切り 4: `fac3d473ed` より後）](upstream-ledger/syy3-928-4.md)
- [#928 上流 12-25 の修正（区切り 3: `0d58f6873d1` より後）](upstream-ledger/syy3-928-3.md)
- [#928 上流 12-25 の修正（区切り 2: Web・デスクトップ・CLI・開発の道具）](upstream-ledger/syy3-928-2.md)
- [#104 バックグラウンドのコンテキスト圧縮](upstream-ledger/syy3-104.md)
- [#93 定期タスクのゲートスクリプトと送信方式](upstream-ledger/syy3-93.md)
- [#18 Effect の更新とプロセスの起動](upstream-ledger/syy3-18.md)
- [#896 上流 12-24〜12-25 の修正（サーバーとプロバイダー）](upstream-ledger/syy3-896-server.md)
- [#928 上流 12-25 の修正（区切り 1: Claude とサーバー）](upstream-ledger/syy3-928-1.md)
- [#54 通信量の削減（1 件目: WebSocket の Ack と ping）](upstream-ledger/syy3-54-ws-ack.md)
- [#54 通信量の削減（3 件目: 要らない購読を減らす）](upstream-ledger/syy3-54-keepalive.md)
- [#54 HTTP の圧縮、ETag、リンク先とゲストの読み取り](upstream-ledger/syy3-54-http.md)
- [#54 通信量の削減（大きい差分をまとめて読む）](upstream-ledger/syy3-54-diff-batch.md)
- [#54 通信量の削減（小さい 2 件と、残りの順番）](upstream-ledger/syy3-54-small.md)
- [#975 上流 12-25 午後の修正（その 3: サーバーとプロバイダー）](upstream-ledger/975.md)
- [上流 12-25 午後の調査（残り）](upstream-ledger/survey-1225b.md)
- [上流 12-25 夜の調査](upstream-ledger/survey-1225c.md)
- [#1081 OpenCode で、質問で固まる、引き継ぎの後に返事が止まるなどを直す](upstream-ledger/syy3-1081.md)
- [#1053 質問に答えた後の「元に戻す」で下書きを消さない](upstream-ledger/syy3-1053.md)
- [#1080 Pi・Cursor・Grok・ACP の再開、巻き戻し、使用量を直す](upstream-ledger/syy3-1080.md)
- [#1076 Codex・fx・ACP・端末の道具・使用量と、共通の処理を直す](upstream-ledger/syy3-1076.md)
- [#962 引用へのコメントを失わない、音声で書く](upstream-ledger/962.md)
- [#957 No project のスレッドを、フォルダーの中身ごと別の機械へ移す](upstream-ledger/syy3-957.md)
- [#959 Antigravity の途中の指示と、再起動の後の続き](upstream-ledger/syy3-959.md)
- [#960 Antigravity の裏のコマンドを、返信の後に切り離す](upstream-ledger/syy3-960.md)
- [#961 待機中の swarm worker の表示と、裏の作業中の目標の同期](upstream-ledger/syy3-961.md)
- [#1043 Antigravity の古い修正](upstream-ledger/syy3-1043.md)
- [#1044 Claude と Codex の古い修正](upstream-ledger/syy3-1044.md)
- [#1042 作業フォルダーの復旧と、特殊なパス・URL](upstream-ledger/syy3-1042.md)
- [#1045 設定の変更、委譲の完了、キューの送信で、スレッドが壊れないようにする](upstream-ledger/syy3-1045.md)
- [#1066 チャットの履歴の表示と操作](upstream-ledger/syy3-1066.md)
- [#1067 入力欄・候補・添付・モデルの選択の修正](upstream-ledger/syy3-1067.md)
- [#1038 短くした文字列が、絵文字や結合文字の途中で切れないようにする（サーバー側）](upstream-ledger/syy3-1038.md)
- [#1057 画面の短くした文字列が、絵文字や結合文字の途中で切れないようにする](upstream-ledger/syy3-1057.md)
- [#1049 内蔵ブラウザーの録画、タブの一覧、準備の案内を直す](upstream-ledger/syy3-1049.md)
- [#1072 スレッドとファイルのリンク、入力欄の札、Markdown の読み取り](upstream-ledger/syy3-1072.md)
- [#1050 使用量の集計と上限の表示](upstream-ledger/syy3-1050.md)
- [#1052 アイコン探しと、テーマ・キー割り当ての監視](upstream-ledger/syy3-1052.md)
- [#1051 CLI、サービス、更新の古い修正](upstream-ledger/syy3-1051.md)
- [#1082 Forgejo・GitCafe・Azure DevOps・Bitbucket・GitLab の修正](upstream-ledger/syy3-1082.md)
- [#1031 多くのスレッドを消した後の片付けで、待ち行列を毎回全部読み直さない（`65508`）](upstream-ledger/1031.md)
- [#1065 設定とショートカットの保存と表示を直す](upstream-ledger/syy3-1065.md)
- [#1046 ACP のフォーム、モードとモデルの選択、消したスレッドの再読み込みを直す](upstream-ledger/syy3-1046.md)
- [#1040 ワークフローの見回りと監視が止まる、同じ依頼が二度走る不具合](upstream-ledger/syy3-1040.md)
- [#1047 エージェント向け MCP ツールの働き](upstream-ledger/syy3-1047.md)
- [#1048 取り込んだセッションのブランチ、履歴、引き継ぎの表示](upstream-ledger/syy3-1048.md)
- [#1075 client-runtime と shared の古い修正](upstream-ledger/syy3-1075.md)
- [#1041 GitHub の PR と Issue の修正](upstream-ledger/1041.md)
- [#1073 デスクトップアプリの古い修正](upstream-ledger/syy3-1073.md)
- [#1073 自分でビルドした画面を読み込む機能](upstream-ledger/syy3-1073-own-ui.md)
- [#1074 PR 本文の読み取り、検索、複製とブランチ名の扱い](upstream-ledger/syy3-1074.md)
- [#1077 ファイルのリンク、長いパス、動画と写真、色分け、RTF のプレビュー](upstream-ledger/syy3-1077.md)
- [#1087 CLI の doctor と thread](upstream-ledger/syy3-1087.md)
- [#1084 実機とシミュレーターの一覧、エディターの起動](upstream-ledger/syy3-1084.md)
- [#1089 設定の画面とテーマ](upstream-ledger/syy3-1089.md)
- [#1083 音声入力の言葉の直し、準備の画面、ショートカット](upstream-ledger/syy3-1083.md)
- [#1069 サイドバーの選択、検索、戻る操作、行の見た目](upstream-ledger/syy3-1069.md)
- [#1061 使用量と診断の画面の表示](upstream-ledger/syy3-1061.md)
- [#1058 ワークフローの画面の表示と操作](upstream-ledger/syy3-1058.md)
- [#1090 作業ツリーの準備が終わる前にエージェントが動き出す](upstream-ledger/syy3-1090.md)
- [#1062 閉じた後のフォーカス、Escape、ショートカット](upstream-ledger/syy3-1062.md)
- [#1068 翻訳と、言語ごとの日付・数の表示](upstream-ledger/syy3-1068.md)
- [#1059 RTF・OpenDocument・Office のプレビュー](upstream-ledger/syy3-1059.md)
- [#1060 書庫・ノートブックなどのプレビュー](upstream-ledger/syy3-1060.md)
- [#1063 チャット・設定・Issue などの修正](upstream-ledger/syy3-1063.md)
- [#1056 右から左に書く言語の名前と題名の向き](upstream-ledger/syy3-1056.md)
- [#1064 PR と issue の画面の表示・リンク・フォーカス](upstream-ledger/syy3-1064.md)
- [#1088 ボタンごとの吹き出しを、アプリ全体で 1 つにまとめる](upstream-ledger/syy3-1088.md)

## 台帳の書き方

取り込み PR ごとに `docs/operations/upstream-ledger/<issue番号>.md` を 1 ファイル追加する。ファイル名には取り込み issue の番号、表には実際に取り込んだ PR の番号を使う。`misc.md` は取り込み issue を特定できなかった既存記録を収める。

| 出元 | 元 SHA                  | 取り込んだ PR | 変えた箇所                     | 後続・メモ                     |
| ---- | ----------------------- | ------------- | ------------------------------ | ------------------------------ |
| T3   | `28592454d7` (`#49990`) | #438          | マイグレーション番号を付け替え | 大規模 DB での起動ハングを防ぐ |

上流の SHA（先頭 10 桁でも可）と PR 番号をそれぞれバッククォートで囲む。自リポジトリの PR・issue 番号は `#438` のような文字列を本文にバッククォートなしで書く。競合で変えた点や除外した前提、後続の修正はメモに残す。「取り込み済み扱い」「未取り込み・要確認」「適用外」の記録は必要に応じて見出しを分ける。DB マイグレーション番号の対応は `Migrations.ts` と `databaseMigrationHistory.ts` を正とする。

ファイル一覧と上流 SHA の検索はリポジトリのルートで実行する。

```sh
git ls-files -- docs/operations/upstream-ledger/
git grep -n 28592454d7 -- docs/operations/upstream-ledger/
```

## 取り込む前の確認

取り込み先は `origin/main` を基準とする。ローカルで別のリモート名を使う場合は読み替える。先に `git fetch --no-tags <remote>` で上流を取得する。

1. `git cherry origin/main <SHA> <SHA>^` が `-` なら等価パッチがある。範囲を確認する場合は `git log --cherry-mark --no-merges --left-right origin/main...<remote>/main` で `=` の付いたコミットを外す。
2. 競合解決でパッチが変わった場合も、`git log origin/main --grep "cherry picked from commit <上流SHA>"` で `git cherry-pick -x` の記録を引ける。履歴に記録がない場合は台帳を上流 SHA の先頭 10 桁で検索し、取り込んだ PR を参照する。
3. `git log <remote>/main -- <file>` で対象ファイルの前提コミット、`git log <SHA>..<remote>/main -- <file>` で後続の修正を確認する。fork 独自の同種実装があれば差分も確認する。

上流 SHA から現在の fork 側 SHA と取り込み PR を一覧にする。

```sh
bash scripts/find-upstream-picks.sh 28592454d7 origin/main
```

第 2 引数を省くと `HEAD` を調べる。結果はタブ区切りで、手動移植の `ported from upstream` も検索する。最初に取り込んだマージのメッセージから PR 番号が分かる場合は表示する。複数コミットにまたがる移植の全体は、台帳の PR 番号から確認する。

履歴をまとめる前の取り込みは、このリポジトリのコミットからは分からない（上の `git cherry` と `git log --grep` にも出ない）。[upstream-watch-baselines.json](../../.github/scripts/upstream-watch-baselines.json) の `imported` を見る。スクリプトは、履歴に記録がなく `imported` にある SHA を標準エラーに表示する。

## 上流の DB の変化を調べる

T3 Code の DB を引き取れる状態が続いているかを、定例調査のたびに調べる。DB もネットワークも使わず、取得済みのコミットだけを読む。

```sh
git fetch --no-tags https://github.com/pingdotgg/t3code.git main
node scripts/check-upstream-database.ts FETCH_HEAD
```

終了コードは、変化なしが 0、変化ありが 2、確かめられなかったときが 1。報告するのは、登録していない migration、番号・名前・中身（呼び出すコードと、使うモジュールの読み込み時に動くコードを含む）が変わった migration、フォークにないイベントと turn item の種類。`@t3tools/contracts` の中の変更は、migration の中身の比較には含めない。

基準は、テスト用の DB（`apps/server/src/persistence/testkit/upstreamDatabases/`）のうちいちばん新しいものを作った上流のコミットで、ほかに更新する値はない。migration を登録したのに DB を作り直していないときは「基準が古い」と報告する。

変化があったら、次の順で対応する。DB を作り直すと基準が進み、報告された変化は確認済みになるので、**先に内容を確かめる**。

1. 報告された変化が、引き取った DB で問題ないかを確かめる。migration は `packages/shared/src/databaseMigrationHistory.ts` に登録するか、取り込む。
2. 確かめたことを[台帳](upstream-ledger/syy3-369.md)に書く。
3. 台帳の「テスト用の DB」の手順で、変化を含む nightly の DB に作り直す。

### migration を伴わない変化

スクリプトは、migration・イベント・turn item の種類が増えない変化を見つけない（例: 上流の `82b9c81219` は、migration なしで古い行を消す）。スクリプトが表示した基準のコミットから、次の 2 つも読む。

```sh
# 保存済みの行を消す・書き換える文が変わったコミット（migration とテストを除く）
git log --oneline --no-merges -G'DELETE FROM|UPDATE [a-z_0-9]+|json_(set|remove|replace)\(' <基準>..FETCH_HEAD \
  -- apps/server/src ':!*.test.ts' ':!apps/server/src/persistence/Migrations'
# 保存する中身の型が変わったコミット
git log --oneline --no-merges <基準>..FETCH_HEAD -- packages/contracts/src/orchestrationV2.ts
```

どちらも候補を並べるだけなので、差分を読み、次のどれかに当たるものを探す。

- 行・ノード・イベントを、定期的に、または設定で消す。
- 保存済みの `payload_json` を縮める、または新しい印（`outputExpired` など）を付ける。
- 上流の読み取り側に、欠けた記録を補う処理が入った。

当たったら、消した後の合成の DB を `upstreamDatabases.integration.test.ts` に足し、表示・検索・続行を確かめる。直せないものは台帳に「未対応」と書く。

## Upstream watch の基準

[upstream-watch-baselines.json](../../.github/scripts/upstream-watch-baselines.json) に上流ごとの基準コミットと、その後に取り込んだ上流 SHA を記録する。基準には移行前の共通祖先を使い、その先で選択的に採用した変更は台帳、`git cherry-pick -x` の記録、著者日時と件名の照合で確認した。

履歴をまとめる前に、基準より後で新たに取り込んだ SHA を `imported` に追記する。週次レポートは基準以降を調べ、記録済みの SHA と現在のデフォルトブランチに取り込まれている変更を除く。
台帳に残る移行前の PR 番号から当時の変更を確認するときは、旧リポジトリを参照する。
