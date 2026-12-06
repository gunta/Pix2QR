# Pix2QR-G SDK API v2.0.0

写真を 1 個の QR コードに収める SDK です（**Pix2QR-G by G Productions** — [tanep3/Pix2QR](https://github.com/tanep3/Pix2QR) フォーク）。npm パッケージ名は `pix2qr`
（ESM のみ、型定義つき）で、同じファイルを GitHub Pages の版付き URL
`https://gunta.github.io/Pix2QR/lib/v2.0.0/` でも配っています。
ブラウザ、Web Worker、Node 20 以降、Deno、Bun、Cloudflare Workers で
同じ API が動きます。生成とデコードの経路は DOM を使いません。

| 入口 | 中身 |
| --- | --- |
| `pix2qr` | `init`、`encode`、`encodeSvg`、`decode`、`upscaleSr`、`packOverlay`、`parseOverlay`、URL 形式、QR 行列の生成、`PAYLOAD_CAPACITY`、`maxBytesFor` |
| `pix2qr/read` | `readQr`：画像の RGBA から QR の中身を読む（zxing-wasm） |
| `pix2qr/browser` | `encodeInWorker`、`createQrReader`、`renderOverlaySvg`、`overlaySvgToBlob` |

## 写真を QR にする

```js
import { encode, decode } from 'pix2qr';

// rgba は向き補正済みの { data, width, height }（ImageData も可）。
// 大きさは問いません。SDK が長辺 384 px の基準へ Lanczos3 で縮小します。
const { payload, qr, avif, image } = await encode(rgba, { ecLevel: 'M' });
console.log(image.width, image.height, image.chroma, image.score);

const { image: photo } = await decode(payload);
const blob = new Blob([photo.file], { type: photo.mime });
```

`encode` は、解像度（長辺 96 px から基準まで 16 px 刻み）と色の間引き
（4:2:0／4:4:4、グレーは 4:0:0）の組ごとに容量へ収まる最小の量子化値を
探し、エンコーダの再構成画像を基準画像と SSIMULACRA2 で比べて、
最も点数の高いものを返します。QR に入るのは AV1 静止画の OBU だけで、
表示用には標準の AVIF に包み直したもの（`avif`）を返します。

### `init(sources?)`

```ts
type WasmSource =
  | URL | string                      // fetch（http/https）か読み込み（file:）
  | ArrayBuffer | ArrayBufferView     // wasm のバイト列
  | WebAssembly.Module                // Cloudflare Workers の import など
  | Response | Promise<Response>;

function init(sources?: {
  core?: WasmSource;
  av1?: WasmSource;
  vvc?: WasmSource;
  vvdec?: WasmSource;
}): Promise<void>;
```

コア（`pix2qr_core.wasm`）とエンコーダ（`p2q_av1.wasm`）を実体化します。
省略した方はモジュールの隣のファイルを使います。文字列はモジュールの
URL を基準に解決します。何度
呼んでも最初の 1 回だけが効き、`encode` と `decode` は必要なら自分で
`init()` を呼びます。初期化に失敗した場合は、次の呼び出しでやり直します。

Cloudflare Workers ではバイト列からのコンパイルが許されないため、
wasm をモジュールとして import して渡します。

```js
import core from 'pix2qr/pix2qr_core.wasm';
import av1 from 'pix2qr/p2q_av1.wasm';
import { init, encode } from 'pix2qr';

await init({ core, av1 });
```

### `encode(rgba, options?)`

| `options` | 値と既定値 |
| --- | --- |
| `ecLevel` | `'L' \| 'M' \| 'Q' \| 'H'`。既定は `'M'` |
| `grayscale` | `true` でグレー（4:0:0）。既定は `false` |
| `effort` | `'fast' \| 'balanced' \| 'max' \| 'exhaustive'`。既定は `'balanced'` |
| `maxEdge` | 基準画像の長辺（1〜4096）。既定は `384` |
| `url` | 指定すると URL 形式の QR を作る：`${url}#${base42(payload)}` |
| `maxBytes` | QV ペイロードの上限バイト数。小さくすると QR のバージョンが下がり、印刷したときの 1 モジュールが大きくなって読み取りやすくなる（例：`1400`）。`url` と併用すると小さい方の上限が効く |
| `vvc` | `max`・`exhaustive` で VVC（形式 5）も探索する。既定は `true`（`fast`・`balanced` では無効）。地図や文字入り画像で大きく伸びるが、表示に `p2q_vvdec.wasm` が必要。2.0 互換 QR を作る場合は `false` |
| `overlay` | Layered SVG v2 オーバーレイ（QV セクション `0x04`：`OverlayLayout` またはパック済みバイト列）。鮮明な `<text>`・32種アイコン・経路矢印を重ね、容量を背景画像から自動差し引きする（詳細：[overlay-format.md](overlay-format.md)） |
| `svgOnly` | `true` で純粋な SVG のみ＋グラデーション・`<feGaussianBlur>` フィルタ（QV 形式 6、`encodeSvg` へ委譲）で出力する。WASM デコーダ不要 |
| `svgMode` | `svgOnly` 時の生成方式：`'auto'`（既定）・`'trace'`（領域トレース）・`'primitives'`（ぼかしプリミティブ） |
| `signal` | `AbortSignal`。開始前と終了後に確認する（途中で止めたい場合は `encodeInWorker`） |

`effort` は仕上げの符号化の速度と、仕上げ直す候補の数を決めます。
目安（Node、Apple シリコン、基準 384 px）は fast 約 2.5 秒、
balanced 約 4 秒です。max は候補 6 個を最も遅い速度で仕上げ直し、
exhaustive は全候補を仕上げ直します（高負荷の機械で中央値 22〜32 秒と約 5 分）。

戻り値 `EncodeResult`：

| プロパティ | 中身 |
| --- | --- |
| `payload` | QV v2 のバイト列（IMAGE セクション 1 個、形式 4 または 5）。常に返る |
| `image` | `{ format, bytes, width, height, chroma, quantizer, score }`。`format` は 4（AV1）または 5（VVC）、`bytes` は QR に入る画像データ、`chroma` は `'420' \| '444' \| '400'`、`quantizer` は AV1 で 0〜63／VVC で 0〜252（0.25 刻み QP）、`score` は SSIMULACRA2 |
| `avif` | 形式 4（AV1）のとき、`<img>`・`Blob`・ファイル保存にそのまま使える AVIF |
| `rgba` | 形式 5（VVC）のとき、デコード済みの `{ data, width, height }`（ブラウザに VVC 表示機能がないため） |
| `svg` | 形式 6（SVG-Only）のとき、スタンドアロンでそのまま表示・保存できる UTF-8 SVG 文字列 |
| `overlay` | `options.overlay` を指定したときの展開済み `ParsedOverlay` |
| `qr` | 描画用の `QrMatrix`。URL 形式なら URL の QR、そうでなければバイトモードの QR |
| `text` | URL 形式の QR の文字列（`url` を指定したときだけ） |

RGBA の寸法や長さ、`ecLevel`、`effort`、`maxEdge` が不正な場合と、
`url` が長すぎて写真の入る余地がない場合は `RangeError` で reject
します。どの候補も容量に収まらない場合は `CoreError`（`status ===
PxStatus.TooLarge`）です。

### `decode(input)`

```ts
function decode(input: Uint8Array | string): Promise<Decoded>;

interface Decoded {
  payload: Uint8Array;
  version: number;
  sections: Array<{ type: number; length: number }>;
  image?: {
    format: number;                                  // 1 WebP、2 JPEG、3 AVIF、4 AV1、5 VVC、6 SVG
    mime?: 'image/avif' | 'image/webp' | 'image/jpeg' | 'image/svg+xml'; // 形式 5 は未定義
    file: Uint8Array;                                // 表示できるファイル（AV1 は AVIF、SVG は UTF-8 展開済み；形式 5 は格納バイト）
    rgba?: { data: Uint8Array | Uint8ClampedArray; width: number; height: number }; // 形式 5 のデコード結果
    svg?: string;                                    // 形式 6 の展開済み SVG 文字列
    width?: number; height?: number;                 // 形式 3・4・5・6 で分かる
  };
  overlay?: ParsedOverlay;                           // QV セクション 0x04（Layered SVG v2）がある場合
}
```

### `encodeSvg(rgba, options?)` & `upscaleSr(rgba, options?)`

- `encodeSvg(rgba, { ecLevel, effort, url, maxBytes, mode, overlay, deflateRaw, signal })` はラスター `<image>` を一切使わずに、グラデーション・`<feGaussianBlur>`・CIE Lab K-means 領域トレース・任意のリアル `<text>`/アイコン/経路・SVG 最小化・raw DEFLATE により QV 形式 6 の QR を生成します。
- `upscaleSr(rgba, { preferWebGpu })` は外部ランタイム不要の融合 `SPAN-ch48 ×4`（0.81 MB gz）を遅延読み込みし、WebGPU WGSL または `pix2qr_core.wasm` 内の WASM SIMD128 で画像を 4 倍に高解像度化します。

バイト列は QV ペイロードとして、文字列は URL 形式の QR の文字列（または
`#` 以降が base42 の QV である任意の URL）として扱います。QV v2 の構造を
検証し、格納順のセクション一覧を返します。`length` はセクションの値の
バイト数で、IMAGE（`type === 3`）には形式バイトも含みます。IMAGE が
無いペイロードは `image` を持ちません。

| `CoreError.status` | 意味 |
| --- | --- |
| `PxStatus.NotQv` | QV の識別子がない、または文字列が Pix2QR の URL でない |
| `PxStatus.BadVersion` | QV v2 以外 |
| `PxStatus.Malformed` | QV の構造が不正、画像が空、未知の形式、壊れた AV1 静止画 |

## URL 形式（カメラアプリで開ける QR）

```js
const { qr, text } = await encode(rgba, { url: 'https://tanep3.github.io/Pix2QR/' });
// text = 'https://tanep3.github.io/Pix2QR/#BXW0CBFGC…'
```

QV のバイト列を base42（`0-9 A-Z $ * - . / :`）にして `#` の後ろに
付けます。2 バイトを 3 文字（値 = c0×42² + c1×42 + c2）、末尾の 1 バイトを
2 文字にします。どの文字も QR の英数字モードに入り、URL の `#` 以降で
エスケープが要りません。QR は「URL と `#`」をバイトモード、base42 を
英数字モードの 2 セグメントで作り、`encode` はこの QR がバージョン 40
に収まる量まで予算を絞ります。スマートフォンの標準カメラで読むと
`url` のページが開くので、`url` には Pix2QR（または `decode` で `#` を
読むページ）を指定します。

| 関数 | 中身 |
| --- | --- |
| `payloadToUrl(payload, base)` | `${base}#${base42(payload)}`。`base` に `#` があれば置き換える |
| `urlToPayload(text)` | 最初の `#` 以降を大文字にして戻す。先頭が "QV" でなければ `null` |
| `urlToQr(text, ecLevel = 'M')` | URL の QR（バイトモードの前置部＋英数字モード） |

## QR 行列

- `payloadToQr(payload, ecLevel = 'M')` はバイト列を指定レベルの
  バイトモード QR にします。入らない場合は `RangeError` を投げます。
- `PAYLOAD_CAPACITY` はバイトモードの最大バイト数です：
  `{ L: 2953, M: 2331, Q: 1663, H: 1273 }`。
- `QrMatrix` は `{ size, modules, version, ecLevel }` です。`modules` は
  左上から行優先の `Uint8Array`（白 0、黒 1）です。描画時に周囲を白
  4 モジュール以上で囲み、各モジュールを整数ピクセルで描いてください。

### `maxBytesFor(spec)`：印刷して確実に読める容量

スマートフォンのカメラが読めるかどうかはバイト数ではなく、印刷した
1 モジュールの大きさで決まります。`maxBytesFor` は印刷幅から、1 モジュール
`minDotsPerModule` ドット以上を保てる最大のバージョンと、その容量を返します。
戻り値の `maxBytes` を `encode` の `maxBytes` に渡します。

```js
const { maxBytes } = maxBytesFor({ widthDots: 576, url }); // M02S：{ maxBytes: 1192, version: 29, dotsPerModule: 4 }
const result = await encode(rgba, { url, maxBytes });
```

| `spec` | 値と既定値 |
| --- | --- |
| `widthDots` | 印刷幅のドット数（M02S は 576、T02 は 384） |
| `minDotsPerModule` | 1 モジュールの最小ドット数。既定は `4` |
| `quietZoneModules` | 印刷する余白（モジュール数）。用紙の余白で足りるなら `0`。既定は `4` |
| `maxVersion` | バージョンの上限。既定は `40` |
| `ecLevel` | 既定は `'M'` |
| `url` | URL 形式の QR の基底 URL。省略するとバイトモード |

48 mm の感熱紙では、Pix2QR アプリの読取（Safari のカメラは 1080p）も
1 フレームあたり約 1.1 KB が上限なので、アプリはバイトモードでも同じ
上限を掛けます。標準カメラ（URL 形式）の目安。iPhone のカメラ画像を
模擬し、Apple の Vision の QR 検出器で読んだ結果です（実機では未確認）：

| 媒体 | `spec` | URL 形式の容量 |
| --- | --- | --- |
| M02S 48 mm | `{ widthDots: 576, minDotsPerModule: 4 }` | 1,192 B（v29） |
| M02S 48 mm、用紙の余白を使う | `{ widthDots: 576, minDotsPerModule: 4, quietZoneModules: 0 }` | 1,375 B（v31） |
| T02 48 mm | `{ widthDots: 384, minDotsPerModule: 3, maxVersion: 22 }` | 722 B（v22） |

画面に表示した QR や 60 mm 以上の印刷なら、Pix2QR アプリは最大容量
（EC-M 2,331 B）も読めます。

## QR の読取（`pix2qr/read`）

```js
import { readQr } from 'pix2qr/read';
import { decode } from 'pix2qr';

const read = await readQr(imageData);           // { data, width, height }
if (read) {
  const isBinary = read.bytes[0] === 0x51 && read.bytes[1] === 0x56; // "QV"
  const { image } = await decode(isBinary ? read.bytes : read.text);
}
```

`readQr(rgba)` は `{ bytes, text, ecLevel } | null` を返します。`bytes` は
QR の中身のバイト列（通常の QR では QV ペイロード）、`text` は文字列
（URL 形式の QR では URL）、`ecLevel` は読んだ QR の誤り訂正レベル
（分からなければ `null`）です。QR が見つからなければ `null` です。
QR 画像は元の画素数を保って渡してください。読取用の
`zxing_reader.wasm` はモジュールの隣から読み込みます。

## Worker（`pix2qr/browser`）

- `encodeInWorker(rgba, options?)` は `encode` と同じ引数・戻り値で、
  専用のモジュール Worker の中で実行します。呼び出し元の画素は
  コピーして渡すので、そのまま使い続けられます。`signal` を中断すると
  Worker を即座に止め、`signal.reason` で reject します。
- `createQrReader(signal)` はカメラ映像向けの読取セッションです。
  戻り値の関数に RGBA を 1 フレームずつ渡すと `readQr` と同じ結果を
  返します。フレームのバッファは Worker に移すので、呼び出し元でも
  使う場合はコピーを渡してください。処理中に次のフレームを渡すと
  `Error`、中断時は `signal.reason` で reject します。
- 別オリジンからライブラリを読み込む場合は、同一オリジンの `blob:`
  ラッパーから Worker を起動します。CSP を設けている場合は、配信元の
  スクリプトと wasm の取得、`blob:` の Worker を許可してください。

## 配布ファイル

`dist/`（npm）と `lib/v2.0.0/`（GitHub Pages）には `index.js`、
`read.js`、`browser.js`、Worker の `encode-worker.js` と
`read-worker.js`、共有チャンク、型定義、`pix2qr_core.wasm`、
`p2q_av1.wasm`、`zxing_reader.wasm`、`THIRD_PARTY_NOTICES` が揃います。
自前で配信する場合は、このディレクトリをまとめて配置してください。
別オリジンから読み込む場合は、配信元でモジュールと wasm の CORS を
許可してください。`p2q_av1.wasm` は WebAssembly の例外処理と SIMD を
使います（現行のブラウザ、Node 20 以降で動きます）。

## v1 からの移行

| v1 | v2 |
| --- | --- |
| `createPhotoQr(photo, options)` | `encodeInWorker(rgba, options)`（Worker）または `encode(rgba, options)` |
| `options.strategy` | 廃止。探索が解像度と画質を同時に選ぶ |
| `fitted.quality` | `image.quantizer`（libaom の 0〜63）と `image.score`（SSIMULACRA2） |
| `extractImage(payload)` | `decode(payload)` の `image.file`（形式 3 はそのまま、形式 4 は AVIF） |
| `inspect(payload)` | `decode(payload)` の `version` と `sections` |
| `INITIAL_EDGE` と 384 px 以下の制約 | 任意の大きさの RGBA を渡し、`maxEdge` で基準を指定 |
| 形式 3（AVIF） | 書くのは形式 4（AV1 静止画）。読むのは 1〜4 |

© 2026 Tane Channel Technology

QR コードは株式会社デンソーウェーブの登録商標です
