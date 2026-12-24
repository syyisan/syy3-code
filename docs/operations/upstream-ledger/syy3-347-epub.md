# #347 EPUB プレビューの作り直し

上流の `f735e5afeb`（2026-12-23）まで、EPUB のプレビューのファイルの履歴で調べた。取り消しはない。DB の移行と新しい依存パッケージはない。エージェントが読む文（`documentTextWorker.ts`）は変えていない。

## 移し方

上流は `0e08cf3404` で EPUB を作り直し、その後の約 80 件が同じ数ファイルを重ねて直している。間に消えた形も多いので、1 件ずつの cherry-pick ではなく、最新の形をまとめて移した。レビューしやすいよう、機能ごとに 4 つに分けて積む。

1. 読む画面の土台: 目次、章ごとの読み込み、本の CSS、画像、SVG、数式の表示、リンク
2. 章の題名（数式、ふりがな以外の細かい規則）と、data URL の画像とフォント
3. XML の読み取りを速くする
4. 音声、動画、字幕、読み上げの同期

## フォークで変えた所

- 上限は今の値を保つ。章は 500（上流 4,096）、ZIP の項目は 2,048（上流 8,192）、画像は 1 枚 4 MB（上流 8 MB）、マークアップは 16 MB（上流 48 MB）。マークアップの上限は、本全体ではなく 1 章ごとになる。
- 埋め込みフォントと SVG の中の画像の data URL は、マークアップとは別に 1 章 48 MB までにした。16 MB に含めると、日本語フォントを 2 つ持つ本の章が開けない。超えた分は、章を失敗にせず省く。
- 章を開くときにも 30 秒の時間切れを付けた。上流は本を開くときだけ。時間切れになった章だけを失敗にし、次の章では本を開き直す。
- 本の出力は、読めた形だけを作り直して出す（上流にない）。ブラウザと違う読み方をすると上限を抜けられるため。
  - CSS は CSS Syntax の規則で読み、書き直して出す（`epubCss.ts`）。`url(#…)` は CSS に残さず、当たる要素に移す。要素、クラス、ID と、その組み合わせ（空白、`>`、`+`、`~`）、`@media screen`・`all`、`@layer` の規則を、詳細度と `!important` の順に見る。ほかの規則（疑似クラス、幅の `@media` など）の塗りは、`none` か、本が添えた色になる。`@layer` どうしの順は見ない。カスタムプロパティの中の `url()`、`image-set()`、`mask` や `background` などの `inherit`、CSS の `d`、`context-fill` は消す。
  - ID は英数字だけの形にそろえ、同じ ID は最初の 1 つだけに残す（`epubIds.ts`）。参照は、正しい種類の要素に届くものだけを出す。
  - `use`、`marker`、`mask`、`pattern`、`clipPath` は 3 段まで。増える要素は、くり返す SVG 画像も含めて 1 章 10 万まで（`epubMarkup.ts`）。超えた文書では写しを省く。`pattern`、`marker`、`mask`、`clipPath` を囲む要素からは、`pattern` の塗りと `marker` を外す。中の図形が継承し、数えられないため。
  - HTML の読み取りが閉じ直したり動かしたりする入れ子は、別の名前で出し、読み込んだ後に元の要素へ戻す。
- `name` 属性は `a` だけに残し、`form` は `div` にした。画像やフォームの名前が `document` のメソッドを上書きするため。枠の中のスクリプトは `epubDocument.ts` を通して本の文書を読む。
- 外部リンクの `title` の先頭に、実際の行き先を出す。
- 読み上げと本の中の音声、動画は、1 つずつ鳴らす。パネルが見えなくなったら止める。
- 横幅を超える画像は、今までどおり画面の幅に収める。
- XML の共通の読み取り（`documentPreviewXml.ts`）は、EPUB に要る名前空間と空の内部サブセットだけを足した。上流が同時に変えた ODF の空白とふりがなの扱いは入れていない。
- テストは `epubPreview.test.ts` に分けた。

## 安全

- 本の HTML、SVG、MathML は、Worker の許可リストで作り直してから渡す。スクリプト、イベント属性、`iframe`、`embed`、`foreignObject`、SVG のアニメーション、フォームの送信先は通さない。
- 描画の重さは、無害化では抑えきれない（小さい CSS で、段組み、影、ぼかし、`:has()` をいくらでも重くできる）。そこで本を描く `iframe` を、アプリと別のプロセスにする。`sandbox="allow-scripts"` だけを付けて `allow-same-origin` を外すと、オリジンが不透明になり、Chromium が既定でプロセスを分ける。Electron 44.13.3、Chrome 159、Edge 159（どれも Linux）で、枠が 4 秒止まってもアプリが止まらないことを測った。起動のスイッチは要らない。
- 枠で動くのは自前の `epubFrame.ts` だけ。枠ごとの nonce を CSP の `script-src` に入れる。本の中身は `DOMParser` で読んで差し込むので、無害化をすり抜けたスクリプトも動かない。`epubFrame.generated.ts` は `vp run html-render:generate` で作り直す。
- 枠のスクリプトは、枠ごとの合い言葉を添えて `MessageChannel` のポートを 1 つ差し出す。アプリは送り元の窓と合い言葉を確かめて受け取り、以後はそのポートだけでやり取りし、メッセージの形も確かめる。枠が別のページへ移ると、ポートの相手はいなくなり、何も届かない。
- 外部リンクは、利用者が操作した直後で、フォーカスがアプリのほかの欄にない時だけ、今までと同じ `externalUrl` の検査を通して開く。iOS の Safari では、枠の中を押しても `activeElement` が枠にならないことがあるため、`body` も認める。iOS の実機では未確認。
- アプリの `blob:` は不透明なオリジンから読めない。画像と音声は `Blob` のまま渡し、枠の中で URL を作る。
- 枠へ 1 秒ごとに確認を送り、10 回続けて返事がなければ枠を外し、「この本を表示できません」と「もう一度開く」を出す。枠が別のページへ移った時も外す。
- 不透明なオリジンの枠どうし（ほかの本、HTML のプレビュー）は、同じプロセスを共有する。1 つが固まると、ほかも返事をしなくなる。そこで `epubFrameWatch.ts` が開いている枠をまとめて見て、まだ描き終わっていない本だけを先に外し、残りは数え直す。固まったプロセスは残りの枠がある間は続くので、それでも返事がなければ残りも外す。
- 描き始める前に本の印を `localStorage` に書き、3 回続けて返事があれば消す。固まって終わったアプリを開き直した時は、印のある本を自動で描かない。枠を外した時に印を残すのは、描いている途中の本が 1 冊だけで、本でない枠も並んでいない時に限る。描き終わった後で固まった時や、犯人が分からない時は残さない。
- 印には窓の持ち主と時刻を付け、描いている間は 1 秒ごとに書き直す。同じ本を別の所や別の窓で描いている間は、その印で閉じない。本は、ZIP の目次から作るハッシュで見分ける。
- 残ること: 別の窓の枠ともプロセスを共有し得るが、そこまでは見ない。プロセスを分けないブラウザで 2 冊を同時に描いてアプリが固まると、両方に印が残る。ブラウザがプロセスを分けない場合（Firefox、Safari、メモリの少ない Android の Chrome など）は、重い本でアプリも固まり得る。その時も、次に開いた時に自動では描かない。GPU の処理は全プロセスで共有するので、GPU だけを重くする本の影響は残る。描画に 10 秒より長くかかる正しい章も、応答なしとして外れる。
- 音声と動画は自動で再生しない。1 件 24 MB、1 章の資源の合計 32 MB の上限は、フォントや画像と同じ。CSP には `media-src blob:` を足した。
- 外部 URL は読み込まない。`http`、`https`、`mailto` のリンクだけ、利用者が押したときに新しい窓で開く。

## 区切り 1

- `0e08cf3404`（`43960`） fix(web): preserve EPUB styling in file previews — `parse5` を使う崩れた HTML の読み直しと、`extendedDocumentPreview.ts` 側の ODF の変更は除いた
- `460ee0f89d`（`43983`） fix(web): EPUB preview no longer crashes when leaving a fixed-layout chapter
- `a9ad9afa09`（`44192`） fix(web): EPUB SVG images that use epub:type no longer render broken
- `63a712628f`（`44299`） fix(web): EPUB previews keep SVG drop-shadow filters
- `f3e36337ce`（`44333`） fix(web): EPUB previews keep tt and acronym tags
- `468ac6637a`（`44419`） fix(web): EPUB previews preserve SVG color adjustments
- `2e2af395f6`（`44498`） fix(web): EPUB previews keep SVG lighting filters
- `53a5508e49`（`44835`） fix(web): EPUB previews keep SVG morphology, turbulence, displacement, convolve, and tile filters
- `ea48185068`（`44878`） fix(web): EPUB previews keep legacy strike and center tags
- `e173215d3b`（`46866`） fix(web): load EPUB stylesheet assets whose URLs use CSS escapes
- `b3037c50b9`（`46972`） fix(web): EPUB stylesheet imports with CSS escapes load again
- `e9143bfe81`（`47097`） fix(web): preserve the chosen SVG view in EPUB images
- `75b8e0a3a8`（`47113`） fix(web): follow EPUB chapter links with a query and no path
- `39d3eaa0bd`（`48150`） fix(web): EPUB chapter and zoom buttons keep keyboard focus in the reader at their limits
- `89ff6d4cf5`（`48681`） fix(web): keep image-labeled entries in EPUB contents
- `361b6873ab`（`48740`） fix(web): follow EPUB links to chapters rendered through a fallback
- `fdab0bf122`（`48897`） fix(web): EPUB chapter picker keeps names given through aria-label
- `74344d9a58`（`50399`） fix(web): EPUB previews keep reversed list numbering
- `f0a9d81650`（`50491`） fix(web): EPUB stylesheets imported with a media type keep their styles under a linked media
- `e0a522c34b`（`50970`） fix(web): EPUB preview applies stylesheets imported with a supports() condition
- `8205668f7a`（`51490`） fix(web): EPUB preview applies stylesheets imported into a cascade layer
- `d26bff47af`（`51584`） fix(web): EPUB preview applies stylesheets imported after a cascade layer statement
- `31d7881d0b`（`51631`） fix(web): EPUB preview applies layered @import rules without a space after layer()
- `f6a887d202`（`52589`） fix(web): EPUB previews accept image/jpg in manifest items and object elements
- `d065b190e8`（`52660`） fix(web): keep EPUB line breaks as spaces in titles
- `b667d4bdab`（`52720`） fix(web): keep EPUB ruby readings apart from their base text in titles
- `f86a1ae9ed`（`52749`） fix(web): EPUB chapter picker names chapters from the alt text of an image heading
- `0671ec55e7`（`52763`） fix(web): EPUB chapter picker marks the current chapter when its contents link has an anchor
- `13df0d6ae9`（`52791`） fix(web): render only the matching branch of EPUB epub:switch
- `984c1485af`（`52934`） fix(web): preserve col and colgroup span attributes in EPUB previews
- `3e8c4de41a`（`52963`） fix(web): EPUB chapter titles keep only the matching branch of an epub:switch
- `2541e5a6a8`（`52949`） fix(web): long EPUB chapter and contents titles no longer end in half a flag or joined emoji
- `523011f0d9`（`53035`） fix(web): EPUB titles and contents keep parentheses around rtc ruby readings
- `d0b7e85296`（`52980`） fix(web): EPUB previews keep table frame and rules attributes
- `97878097f8`（`53622`） fix(web): a right-to-left EPUB chapter title keeps its opening words in the chapter picker
- `60ba45b13e`（`54856`） fix(web): right-to-left EPUB chapter titles read right to left in the chapter list
- `378fa75d64`（`55939`） perf(web): encode embedded EPUB fonts without a temporary binary string
- `0646e5f6a6`（`57016`） fix(web): EPUB chapter titles leave out SVG metadata and style sheets
- `2965537e1a`（`57102`） fix(web): EPUB chapter titles leave out SVG descriptions and scripts
- `7ca121038b`（`57228`） fix(web): keep xml:space on SVG text in EPUB pages
- `d07f940dcc`（`57351`） fix(web): normalize EPUB manifest MIME types case-insensitively
- `b77d8fd212`（`60165`） perf(web): EPUB preview skips absent SVG attributes before checking the allowlist
- `2a770ded18`（`61881`） refactor: move embedded HTML, CSS, and JavaScript into source files — EPUB の `epubPage.html`、`epubPage.css`、`previewHtml.ts` だけ
- `f60cb8061d`（`62493`） fix(web): open EPUB previews when archive paths have leading or trailing spaces
- `6d23e69975`（`64043`） fix(web): resolve EPUB spine references with surrounding whitespace
- `f97ca70f8a`（`64042`） fix(web): preserve nonbreaking spaces in EPUB chapter filenames

## 区切り 2

- `296266bc17`（`58486`） fix(web): use referenced EPUB chapter names in the picker
- `7817305181`（`61044`） fix(web): EPUB chapter picker leaves aria-hidden icon text out of titles
- `128473e421`（`63368`） fix(web): EPUB chapter titles keep hidden text inside a hidden label
- `c5e0e838d5`（`53077`） fix(web): EPUB chapter titles leave out MathML annotations
- `8f334493bf`（`59832`） fix(web): keep raised and lowered numbers in EPUB chapter titles
- `7b6c35c0d9`（`60559`） fix(web): keep MathML numbers raised in EPUB chapter titles
- `d3ee236d01`（`60654`） fix(web): keep MathML fractions and square roots in EPUB chapter titles
- `8f37b79b83`（`61646`） fix(web): keep the index of MathML roots in EPUB chapter titles
- `39bd4aec0f`（`62027`） fix(web): keep MathML spaces in EPUB chapter titles
- `689eeb7de9`（`62199`） fix(web): keep both MathML scripts of a number raised and lowered in EPUB chapter titles
- `857c1f11e9`（`62618`） fix(web): EPUB chapter titles no longer show gaps inside raised or lowered numbers
- `ce5940ef3e`（`62846`） fix(web): EPUB chapter titles keep a binomial's two numbers apart
- `b57ffe9b75`（`63173`） fix(web): EPUB chapter titles keep a matrix's rows and cells apart
- `cef4491dcc`（`62492`） refactor: one rule for raised and lowered numbers
- `c5867ba0b7`（`62077`） fix(shared): keep raised and lowered numbers when tags include surrounding spaces
- `2073cfb873`（`51489`） fix(web): EPUB previews keep embedded images and fonts whose data URLs declare a charset
- `70ac0f945e`（`52336`） fix(web): EPUB previews keep data URL fonts declared with older font types
- `6d47ef7bec`（`52513`） fix(web): EPUB previews keep data URL images declared as image/jpg
- `c0f6b79d5a`（`52797`） fix(web): show an EPUB object image given as a data URL
- `e0147e09d7`（`53602`） fix(web): EPUB previews keep data URL fonts and images labelled application/octet-stream
- `e683277d6f`（`55756`） perf(web): decode embedded EPUB assets directly into bytes
- `f0110ea0d6`（`61651`） fix(web): preserve EPUB embedded data URLs with fragments or percent-encoded base64

## 区切り 3

- `6c9b9de546`（`61774`） perf(web): speed up XML and EPUB document previews with a single-pass fast path — `xmlDocument.ts` は `packages/client-runtime` ではなく Web に置いた（共有すると、そのパッケージに依存が 1 つ増え、使うのは Web だけ）。名前空間の表はフォークのもの。速い経路と今の経路の結果が同じになるテストを、ODF と XHTML で足した

## 区切り 4

- `f22ff0003b`（`44015`） feat(epub): add captions and read-along narration — 字幕と読み上げの同期だけ。モバイルのページは見送り
- `9fe10dc6d2`（`44429`） fix(web): EPUB captions honor frame offsets
- `50e40fdc86`（`44602`） fix(web): EPUB captions honor TTML tick times
- `4f20375098`（`44786`） fix(web): EPUB video and audio previews load DFXP caption tracks
- `153f9cf707`（`44988`） fix(web): reset EPUB narration after playback errors
- `7a1afd031f`（`49202`） fix(web): use the last valid time fragment for EPUB media
- `69aa5061ac`（`51865`） fix(web): EPUB captions no longer show TTML metadata text
- `da702423d2`（`52377`） fix(web): map the October 2006 DFXP namespace for EPUB captions
- `8d604cdfa0`（`52436`） fix(web): EPUB captions skip cues with invalid or unsupported TTML times
- `7eab58cf6c`（`52637`） fix(web): show an EPUB video poster given as a data URL
- `7692aa8a2e`（`52962`） fix(web): play an EPUB audio or video whose source is a data URL
- `dca7dca53b`（`53501`） fix(web): keep the playback start of embedded EPUB clips
- `5ae735d02d`（`53518`） fix(web): play EPUB WAV sources labeled audio/wave

## 見送り

- `parse5` での読み直し（`0e08cf3404` の一部）: 新しい依存パッケージが要る。整形式でない XHTML の章は「無効な XML」と出し、ほかの章は読める。
- `0404f700e8`（`44008`） feat(files): unlock password-protected previews — パスワード付きの本。新しい依存パッケージ（`@noble/ciphers`）が要る
- `d8fc104e1c`（`46897`） fix(web): give EPUB media controls a readable name when the authored title is blank — モバイルの WebView だけで使う `EpubMediaDialog` の修正
- モバイル向けのページ `epub-preview.html`（`f22ff0003b` の一部）と、その名前の切り方 `5ff9f60f9f`（`48273`）: サーバーが配る入口が増えるので、別に決める。公式モバイルは、このページがないと「プレビューできない」と出す。今と同じ。
- `7c5298b96a`（`49470`） fix(preview): let users load oversized files — 大きいファイルを上限を超えて開く機能。EPUB だけの変更ではない
- `458c6bdc14`（`62915`）ほか、サーバーの EPUB の読み取り: エージェントが読む文が変わるので eval 待ち。

`5a287bbd84`（`62197`）など EPUB 以外のプレビューの変更は、[区切り 7](syy3-347-7.md) を見る。
