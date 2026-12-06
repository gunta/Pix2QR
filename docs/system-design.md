# Pix2QR システム設計

Pix2QR 全体の構成と、各部の接続の設計。正本は要件文書
`docs/requirements.md`、データ形式は Voice2QR の `docs/format.md`
（QV フォーマット v2）が正本。本書はその下で「部品をどう組み、
データがどう流れ、どうビルドして配るか」を定める。

設計の参考は Voice2QR（`~/dev/Voice2QR`）である。あちらの
「コアは1つ、顔は薄く、重い部品（コーデック）は分離して差し替え
可能に」という設計思想をそのまま受け継ぐ。Media2QR は将来、
本プロジェクトのコアと SDK を部品として使う。

ステータス： 第2版（2026-12-02）。画像形式を AV1 静止画（QV 形式 4）に
改め、容量フィットを SSIMULACRA2 による探索に置き換え、URL 形式と
各実行環境で動く SDK（`sdk/`）を加えた。変更は版を上げて行う。

## 1. 全体像

```
  顔（利用者）
  ┌─────────────┬───────────┬────────────────┬──────────────┐
  │ Web アプリ   │ CLI       │ 他人のアプリ     │ Media2QR     │
  │ (TypeScript)│ (Node)    │ (JS、各実行環境) │ (将来・JS)    │
  └──────┬──────┴─────┬─────┴───────┬────────┘
         └─────────────┴─────────────┘
                      │ JS API（npm の pix2qr、版付き URL）
  ┌───────────────────┴──────────────────┐
  │ SDK (TypeScript、sdk/)                 │
  │ 高水準 API / 2 つの wasm の接続 /       │
  │ QR 生成・読取 / URL 形式 / Worker      │
  └───────────────────┬──────────────────┘
                      │ C ABI（wasm）
  ┌───────────────────┴──────────────────────────────────────┐
  │ 共通コア pix2qr-core (Rust)                              │
  │ qv 層 / av1 層（OBU 検証と AVIF 化）/ resize 層 /          │
  │ fit 層（探索と SSIMULACRA2 採点）/ engine 層（C ABI）       │
  └───────────────────────────┬──────────────────────────────┘
                              │ import（別ファイルの wasm を SDK が仲介）
  ┌───────────────────────────┴──────────────────────────────┐
  │ AV1 エンコーダ (別コンポーネント、差し替え可能)             │
  │ encoders/av1/p2q_av1.wasm（libaom 3.15.3、静止画専用）     │
  └──────────────────────────────────────────────────────────┘
```

設計の要点：

- コアは1つだけ。SDK がコア（C ABI）の上に乗り、Web アプリ・CLI・
  他人のアプリ・将来の Media2QR は SDK の公開 API に対して実装する。
  C ABI を直接使うのは SDK だけである。SDK は「顔」ではなく「層」である。
- QR の生成・読取と URL 形式はコアの外（§6）。コアの出入り口は RGBA
  ピクセル列と QV ペイロードバイト列のみ。
- AV1 エンコーダはコアに取り込まない。コアは §3.3 の符号化
  インターフェースを import し、実体は環境ごとに差し替える
  （Web と各 JS 実行環境は `p2q_av1.wasm`、テストは §2.2 の
  フェイクエンコーダ、将来のネイティブは libaom を直接リンク）。
  Codec2 を分離した Voice2QR と同じ形である。
- エンコーダは再構成画像（デコード結果と同じ画素）も返す。コアは
  それを採点するので、探索にデコーダを要しない。表示用のデコードは
  ブラウザ標準の AVIF デコードに任せ、コアは格納した OBU を標準の
  AVIF に包み直すところまでを担う。
- 公開版の Web アプリはサーバ処理を持たない（静的配信のみ）。
  HTTP API サーバは作らない。

## 2. コア（pix2qr-core, Rust）

### 2.1 層構成

- **qv 層**（`qv.rs`）： QV v2 の読み書き。ヘッダ検証、セクション走査
  （未知 type の読み飛ばし）、IMAGE セクションの構築と取り出し。
  形式バイト（1 WebP、2 JPEG、3 AVIF、4 AV1）の意味だけを知る。
- **av1 層**（`av1.rs`）： 形式 4 の厳格なパーサ（シーケンスヘッダ OBU と
  フレーム OBU の 2 個だけ、サイズ欄つき、拡張ヘッダなし、縮約した
  静止画ヘッダ）と、それを最小の AVIF（ftyp、meta：hdlr・pitm・iloc・
  iinf/infe av01・iprp/ipco：ispe・pixi・av1C・colr nclx、ipma、mdat）に
  包む処理。形式 3 の AVIF からは ispe の寸法を読む。
- **resize 層**（`resize.rs`）： sRGB 空間の分離型リサンプラ。縮小は
  Lanczos3、採点用の拡大は Catmull-Rom。入力の透明部分は白に合成する。
- **fit 層**（`fit.rs`）： 容量フィットの探索（§4）。§3.3 の符号化
  インターフェースを繰り返し呼び、再構成画像を fast-ssim2
  （`default-features = false`、WASM でも import なし）で採点する。
  エンコーダの種類は知らない。
- **engine 層**（`ffi.rs`）： 上記を束ねる公開面。入力検証、エラー種別への
  集約、C ABI（§3）の実装。

### 2.2 テストの置き方

- qv 層： 構築→走査の往復、壊れた入力（length 超過、magic 不一致、
  version 不一致、IMAGE なし）の構造テスト。
- av1 層： 実エンコーダ（`p2q_av1.wasm`）が出した 40×24 の OBU
  （4:2:0、4:4:4、4:0:0、8 ビット）をフィクスチャとしてコミットし
  （`core/tests/fixtures/`）、包み直した AVIF が検証済みの試作の出力と
  バイト単位で一致することを確かめる。拡張ヘッダ、時間区切り OBU、
  末尾のごみ、長さの超過、縮約でないヘッダなどは Malformed にする。
- resize 層： 同寸の恒等性、透明の合成、平坦な画像と傾斜の保存。
- fit 層： フェイクエンコーダ（寸法・量子化値・色の間引き・速度から
  決定的にサイズが決まり、再構成画像は入力に量子化値に応じた雑音を
  足したもの）に対して、容量内に収まること、選んだ量子化値がその速度で
  収まる最小値であること、候補の寸法（偶数、縦横比維持、拡大しない）、
  速さの段階ごとの仕上げ速度と候補数、グレー時は 4:0:0 だけを試すこと、
  予算が増えれば点数が下がらないこと、TooLarge と EncoderError を
  確かめる。実エンコーダのバイト列には依存しない。
- 実エンコーダとの結合は SDK のテスト（§6.3）が受け持つ。

## 3. コア API（C ABI、接頭辞 `px_`）

宣言は `core/include/px.h`。バッファ規約は Voice2QR の流儀（2段
バッファ： 不足時は必要サイズを返して再呼び出し、短いバッファには
書かない）に従う。

### 3.1 関数一覧

| 関数 | 役割 | 戻り値 |
| --- | --- | --- |
| `px_payload_capacity(ec_level)` | 誤り訂正レベル（0=L,1=M,2=Q,3=H）→ QR バイトモード容量 | 容量（バイト）。M は 2331 |
| `px_encode_photo(rgba, width, height, options, out, out_len, result)` | 写真を探索付きで符号化し、形式 4 の QV ペイロードを返す（§4） | 状態コード。あわせて結果情報（§3.2）を返す |
| `px_parse_payload(data, len, info)` | ペイロードの構造検証とセクション一覧の取得 | 状態コード |
| `px_image_file(data, len, out, out_len, info)` | 最初の IMAGE を表示できるファイルにして返す。形式 4 は AVIF に包み直し、1〜3 はそのまま写す | 状態コード。形式バイトと寸法（分かる場合）も返す |
| `px_alloc(len)` / `px_free(ptr, len)` | コアの線形メモリを共有するホスト（WASM）用のヒープ確保 | ポインタ / なし |

`options`（px_encode_photo）： 色モード（0=カラー、1=グレー）、
誤り訂正レベル（容量の決定用）、速さ（0=fast、1=balanced、2=max）、
基準の長辺 `max_edge`（1〜4096、既定 384）、ペイロード上限
`max_payload`（0 なら誤り訂正レベルの容量。URL 形式では SDK が
URL の QR に入る量を渡す）。

### 3.2 結果情報と状態コード

- 結果情報： 採用した幅・高さ・色の間引き（0=4:2:0、1=4:0:0、
  2=4:4:4）・量子化値（0〜63）・SSIMULACRA2 の点数（f32）・
  符号化バイト数・ペイロード長。アプリはこれを
  「192 × 108 px・4:2:0・SSIMULACRA2 20」の表示に使う（要件 §4.1）。
- 状態コード： `Ok` / `NotQv`（magic 不一致）/ `BadVersion` /
  `NoImageSection` / `Malformed`（構造破損、未知の形式、壊れた
  AV1）/ `TooLarge`（最小の候補を最粗の量子化値にしても容量超過。
  URL が長すぎる場合などに起きる）/ `EncoderError` /
  `InvalidArgument` / `BufferTooSmall`。
  利用者向けには NotQv／BadVersion／NoImageSection／Malformed を
  「読み取れませんでした」に一本化する（§5.6）。

### 3.3 符号化インターフェース（コアが import する側）

```
p2q_av1_encode(rgba, width, height, quantizer, speed, options,
               out, out_cap, recon) -> int
```

- `quantizer` は libaom の量子化値 0〜63（小さいほど高画質）、
  `speed` は libaom の cpu-used 0〜9。`options` は 1 = 4:0:0、
  2 = 4:4:4、どちらもなければ 4:2:0、4 を足すと 10 ビットで符号化
  する（コアは常に 10 ビットを使う）。
- 戻り値は OBU の長さ。`out_cap` を超えるときは −（必要な長さ）を
  返して `out` に書かない。失敗は 0。`recon` が NULL でなければ、
  失敗以外のとき再構成画像（RGBA）を書く。
- コアはこの関数以外でエンコーダと話さない。エンコーダの差し替え
  は、この1関数の実装を替えることに等しい。

## 4. 容量フィット（fit 層の探索）

入力： RGBA（向き補正は顔側で済ませたもの。大きさは問わない）、
色モード、速さ、基準の長辺、容量（＝ペイロード上限 − オーバーヘッド
7 バイト）。

1. **基準画像**： 入力を Lanczos3 で長辺 `max_edge` 以下に縮小する
   （拡大はしない）。グレー指定時は BT.601 の輝度に置き換える。
   SSIMULACRA2 の参照側の計算はここで一度だけ行う。
2. **候補**： 長辺 96 px から基準の長辺まで 16 px 刻み、それに基準の
   長辺そのものを加える。縦横比を保ち、各辺は偶数に丸め、16 px 未満に
   しない（基準がそれより小さいときは基準の大きさ）。これに色の
   間引き {4:2:0, 4:4:4}（グレーは {4:0:0}）を掛ける。候補の画素は
   基準画像から Lanczos3 で作る。
3. **第1段（順位づけ）**： 速度 8 で、各候補について容量に収まる最小の
   量子化値を探す。直前の候補の値から始めて、収まる・収まらないの
   境界を挟むまで歩幅を倍にして進み、挟んだら二分する（サイズは
   量子化値に対して単調に減ると仮定する）。収まった符号化の再構成
   画像を Catmull-Rom で基準の大きさに拡大し、SSIMULACRA2 で採点
   する。ある大きさが量子化値 63 でも収まらなければ、それより大きい
   候補は試さない。
4. **第2段（仕上げ）**： 点数の上位 K 個を、速さに応じた速度で符号化し
   直す。量子化値は第1段の値から探し直す（遅い速度は同じ量子化値で
   わずかに大きくなる）。速さの段階は fast＝速度 6・K 1、balanced＝
   速度 1・K 2、max＝速度 0・K 3。
5. 第1段と第2段で採点したすべての符号化のうち、最高点を採用する。
   1 つも収まらなければ TooLarge（見た中で最小の必要長を返す）。

候補の刻み、第1段の速度、第2段の速度と K は `core/src/fit.rs` の
先頭の定数にまとめてあり、`sdk` の `npm run bench` で調整する。
所要時間の目安（Node、Apple シリコン、基準 384 px）は fast 約 2.5 秒、
balanced 約 4 秒、max 約 9〜15 秒。fast の内訳は速度 8 の符号化
約 130 回で約 1.4 秒、縮小と採点で約 1.2 秒。

## 5. Web アプリ（最初の顔）

### 5.1 技術構成

- 言語： TypeScript（素の DOM 操作。フレームワークは使わない —
  Voice2QR と同じ理由）
- ビルド： Vite
- 配置： 静的ファイル一式。公式ビルドは GitHub Pages。同じサイト
  に、アプリ本体・SDK（§6）・使い方の案内ページを同居させる
- アプリは SDK を**バンドルに取り込まず**、同居する版付きの SDK
  （`lib/v<SDK の版>/`）を相対パスで実行時に読み込む（Voice2QR と同じ）

### 5.2 モジュール構成

```
sdk/                   SDK（§6）。生成の中心経路は DOM に依存しない
  src/index.ts         公開 API（init、encode、decode、URL 形式、QR）
  src/engine.ts        2 つの wasm の実体化と接続、C ABI の射影
  src/wasm-source.ts   URL／バイト列／Module／Response からの wasm 読込
  src/url.ts           base42 と URL 形式
  src/qr.ts            ペイロード／URL → モジュール行列（Nayuki qrcodegen）
  src/read.ts          ピクセル列 → QR の中身（zxing-wasm）。pix2qr/read
  src/browser.ts       Worker での encode と読取セッション。pix2qr/browser
web/
  app/                 Web アプリ本体（DOM を使う側）
    main.ts            起動、画面遷移（つくる / よむ）、# からの写真表示
    library.ts         同居 SDK の読み込み、読んだ QR の振り分け
    photo-import.ts    ファイル選択・ドラッグ＆ドロップ・カメラ撮影、
                       EXIF 向き補正、長辺 1536 px までの縮小
    qr-import.ts       QR の読取（画像・貼り付け・カメラ）、救出 QR
    viewer.ts          ペイロードから得た写真の表示
    print.ts           印刷レイアウト（QR のみ、固定物理サイズ）
    settings.ts        言語、印刷幅、URL 形式、隠し設定（グレー／誤り訂正）
    i18n.ts            日英の文言辞書と切替
    sw.ts              Service Worker（PWA： 資産のキャッシュ）
```

### 5.3 WASM の接続（エンコーダ分離の実装形）

部品は 2 つの wasm ファイルになる（Voice2QR の Codec2 分離と同じ形）。

- `pix2qr_core.wasm`： コア（約 256 KB）。C ABI（`px_*`）を export し、
  符号化インターフェース（`env.p2q_av1_encode`）だけを import する。
- `p2q_av1.wasm`： `encoders/av1` で自前ビルドした静止画 AV1
  エンコーダ（約 5.7 MB、gzip で約 1.25 MB）。import は WASI と
  Emscripten の空実装 5 個だけで、JS のグルーを持たない。

接続は SDK の `engine.ts` が行う： エンコーダを先に実体化し、コアの
import に仲介関数を渡す。仲介関数はコアのメモリにある画素を
エンコーダのメモリに写し、符号化後に OBU と再構成画像を書き戻す。
写すのは 1 回あたり数百 KB で、符号化の費用に比べて無視できる。
コア側の作業領域は `px_alloc` で確保し、使い終わったら 0 で埋めて
返す。この形により「エンコーダは別コンポーネント」がファイル単位で
そのまま成立する。

表示側の AVIF デコードはブラウザ標準機能を使うため、デコーダの
wasm は持たない。

### 5.4 データの流れ

生成：
写真 → photo-import（EXIF 向き補正 → アスペクト維持で長辺 1536 px
以下へ縮小）→ SDK の `encodeInWorker`（Worker 内でコアの
`px_encode_photo` が探索し、エンコーダを繰り返し呼ぶ）→ 結果情報で
容量メーターと寸法・色の間引き・点数を表示 → ペイロード（URL 形式
なら `<アプリの URL>#<base42>`）→ QR 描画 / PNG 保存（プリンタ幅
384／576、整数ドット、センタリング）/ 印刷。変換後の写真の確認表示は、
必ずペイロードから包み直した AVIF で行う（入力写真そのものは表示
しない。要件 §4.1）。

読取：
画像 / カメラ → zxing（Worker）→ 中身のバイト列と文字列 → 先頭が
"QV" ならそのまま、そうでなければ URL の `#` 以降を base42 として
戻す → `decode`（`px_parse_payload` と `px_image_file`）→ 表示できる
ファイル → viewer（ブラウザ標準デコードで表示）＋写真の保存＋救出 QR
（元の誤り訂正レベルで再エンコード。URL 形式なら URL の QR として
作り直す）。

URL から開く：
スマートフォンの標準カメラが `<アプリの URL>#<base42>` を開く →
Service Worker がキャッシュから index.html と SDK を返す（`#` 以降は
サーバに送られない。Worker はリクエスト URL の `#` 以降を無視して
照合する）→ 起動時に `location.hash` から写真を取り出し、「よむ」の
結果として表示する。アプリを開いたまま別のリンクを開いた場合は
`hashchange` で同じ処理をする。

### 5.5 データを保持しないことの担保

- 入力写真・RGBA・ペイロードはメモリ上のセッションオブジェクト
  だけが持ち、画面遷移・完了・リセットで破棄する。コアの作業領域は
  使い終わるたびに 0 で埋める。
- 永続化するのは設定（言語、印刷幅、URL 形式、隠し設定）のみ
  （localStorage）。写真とペイロードはストレージに書かない。
- Service Worker がキャッシュするのはコード資産だけである。URL 形式の
  リンクに含まれる写真はブラウザの履歴に残りうる（リンクとして開いた
  以上、避けられない）。

### 5.6 エラー処理

- NotQv / BadVersion / NoImageSection / Malformed は利用者には
  「読み取れませんでした」として一本化する。
- カメラ読取で QR が見つからない間はエラーにせず走査を続ける。
  ファイル読取で見つからない場合は「読み取れませんでした」。
- TooLarge は「この写真は QR に収まりませんでした」とし、グレー
  変換（隠し設定）の案内を添える。
- 文言はすべて i18n 辞書を通す。

### 5.7 PWA と印刷

- PWA： manifest と Service Worker でオフライン動作。
  SDK の js と 3 つの wasm も事前キャッシュするので、URL 形式の
  リンクも通信なしで開ける。レスポンシブデザインとし、
  スマートフォンのブラウザでも使える。
- 印刷： 印刷専用レイアウトで QR のみを固定物理サイズで配置
  する。保存 PNG のプリンタ最適化（384／576、整数ドット）は
  Voice2QR v1.4.0 の規則と同一（要件 §4.2）。

## 6. SDK（層）と CLI（顔）

### 6.1 公開の形

- npm パッケージ `pix2qr`（ESM のみ、型定義つき）。入口は
  `pix2qr`（生成・デコード・URL 形式・QR 生成）、`pix2qr/read`
  （zxing-wasm による QR 読取）、`pix2qr/browser`（専用 Worker での
  `encode` と、カメラ用の読取セッション）の 3 つ。
- 同じ `dist/` を GitHub Pages の版付き URL（`lib/v<版>/`）でも配る。
- `init()` は各 wasm を URL（http/https は fetch、file: は読み込み）、
  バイト列、`WebAssembly.Module`（Cloudflare Workers の
  `import m from './x.wasm'`）、`Response` のいずれからでも受け取る。
  既定は自分の隣の `pix2qr_core.wasm` と `p2q_av1.wasm`。
- 生成の中心経路（`init`、`encode`、`decode`）は DOM を使わず、
  ブラウザ、Web Worker、Node 20 以降、Deno、Bun、Cloudflare Workers で
  そのまま動く。
- この公開面が、将来 Media2QR がエンジンを使うときの契約になる。
  自分の Web アプリは、この SDK の**最初の利用者**である。
- CLI は SDK を Node から呼ぶ薄い殻とし、フェーズ2を待たずに
  前倒ししてよい（Voice2QR と同じ）。

### 6.2 URL 形式

- QV のバイト列を base42（`0-9 A-Z $ * - . / :`。2 バイトを 3 文字、
  末尾の 1 バイトを 2 文字）にし、`<基点 URL>#<base42>` とする。
- QR は「基点 URL と `#`」をバイトモード、base42 を英数字モードの
  2 セグメントで作る。探索の予算は、この QR がバージョン 40 に収まる
  ペイロードの最大長（基点 URL の長さで変わる）に絞る。
- 読み手は最初の `#` 以降を大文字にして戻し、先頭が "QV" のときだけ
  受け付ける。

### 6.3 テスト

- `sdk` の `npm test` は `dist/` を作ってから Node の `node --test` で
  実行する。コミットした 3 枚の写真（`sdk/tests/fixtures/`、長辺
  384 px の RGBA を gzip したもの）で、全誤り訂正レベルの容量、
  ペイロードの形、ispe の寸法（コアと独立に読む）、avifdec が
  あればそのデコード寸法、URL 形式の往復、QR の読み戻し、
  `init()` に渡せるすべての種類、Worker の経路を確かめる。Deno と
  Bun があれば同じ API で煙試験をする。Miniflare があれば（環境変数
  `MINIFLARE` でパスを指定できる）workerd の上で、wasm をモジュールとして
  import する Cloudflare Workers の経路を確かめる（無ければ飛ばす）。
- `web` の `npm run test:read` は配置したライブラリそのもので、
  印刷幅 576／384 の QR の読み戻し、URL 形式、Service Worker の
  事前キャッシュ一覧を確かめる。

## 7. リポジトリ構成

```
core/                 Rust クレート pix2qr-core（include/px.h、tests/fixtures を含む）
sdk/                  SDK（npm パッケージ pix2qr）と THIRD_PARTY_NOTICES
web/                  Web アプリ（TypeScript + Vite）
encoders/av1/         AV1 エンコーダの C ラッパー、版固定のビルドスクリプト、wasm
docs/                 要件・形式（参照）・API・本書
fixtures/             構造テスト用データ（合成画像と期待値のテキスト）
tools/                CLI（Node 製、SDK を呼ぶ。後段）
.github/workflows/    CI（§8）
```

## 8. ビルドと CI、リリース

- エンコーダの版を固定する： `encoders/av1/build.sh` が libaom の
  タグとコミット、Emscripten の版を固定し、生成した wasm を
  コミットする。上げる場合は意図的に行い、bench で前後を比べる
  （構造テストはバイト列に依存しないが、探索の定数の効きは
  エンコーダで変わるため）。
- コアの wasm は SDK のビルドが作る（`--allow-undefined` で
  エンコーダの import を残し、`+simd128` を有効にする）。
- CI（GitHub Actions、Node 20）：
  - コア： `cargo test --locked`。
  - SDK： 型検査と `npm test`。
  - Web： 型検査、単体テスト、配置ライブラリのテスト、ビルド。
- リリース： バージョンタグ（SemVer）で起動し、Web バンドル（SDK を
  含む）を GitHub Pages へ配置する。
- 秘密情報はリポジトリに置かない。

## 9. 実装の順序

第1版（1〜7）は完了。第2版は次の順に積んだ。

1. エンコーダ： libaom の静止画専用 wasm（再構成画像つき）
2. コア： 形式 4、OBU の検証と AVIF 化、Lanczos3、探索と採点
3. SDK： `web/lib` から `sdk/` へ移し、公開 API と URL 形式、テスト
4. Web： SDK への載せ替え、URL 形式の設定、`#` からの表示
5. 文書と CI

## 10. 未決・宿題

要件 §8 の検証項目に加えて、本書時点の未決は次の通り。

- 探索の定数（刻み、第1段の速度、第2段の速度と K）の最終値
  （bench で実測して決める）。
- スマートフォンでの所要時間と、必要なら速さの既定値の見直し。
- Cloudflare Workers への実デプロイでの確認（workerd 上の動作は
  Miniflare で確認済み。`p2q_av1.wasm` は gzip で約 1.25 MB）。
- `pix2qr/read` は zxing の wasm を自分の隣から読むだけで、`init()` の
  ような差し替え口を持たない（Cloudflare Workers では QR 画像の読取が
  使えない）。
- Android ネイティブアプリは未定（要件 §8）。コア契約とデータ
  形式は、将来のネイティブ顔を壊さない形に保つ。
