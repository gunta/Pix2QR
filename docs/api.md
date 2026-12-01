# Pix2QR JS API v1.0.0

## 写真ファイルを QR に変換する

ブラウザの ES モジュールで使います。次の例の `file` はファイル選択などで取得した `File` です。

```js
import {
  INITIAL_EDGE, createPhotoQr, extractImage, inspect,
} from 'https://tanep3.github.io/Pix2QR/lib/v1.0.0/index.js';

export async function convertPhoto(file, signal) {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(1, INITIAL_EDGE / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas is unavailable');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    const { qr, payload, fitted } = await createPhotoQr(pixels, { ecLevel: 'M', signal });
    const info = await inspect(payload);
    const bytes = await extractImage(payload, signal);
    return { qr, fitted, info, photo: new Blob([bytes], { type: 'image/avif' }) };
  } finally {
    bitmap.close();
  }
}
```

`createPhotoQr` の戻り値にも抽出済みの `avif` が含まれます。上の例では、読み取ったペイロードにも使える `extractImage` を示しています。

## API 一覧

| 関数 | 入力 | 戻り値 |
| --- | --- | --- |
| `createPhotoQr(photo, options?)` | 写真の RGBA と変換オプション | `Promise<PhotoQr>` |
| `extractImage(payload, signal?)` | QV ペイロードと任意の `AbortSignal` | `Promise<Uint8Array<ArrayBuffer>>`（AVIF） |
| `inspect(payload)` | QV ペイロード | `Promise<PayloadInfo>` |
| `payloadToQr(payload, ecLevel?)` | QR に入れるバイト列と任意の誤り訂正レベル | `QrMatrix` |
| `createQrReader(signal)` | 読取セッション用の `AbortSignal` | `(pixels: QrPixels) => Promise<QrReadResult \| null>` |

## 写真の変換

`PhotoPixels` は `{ data, width, height }` です。`data` は `Uint8Array` または `Uint8ClampedArray` で、左上から行優先、1 画素 4 バイトの RGBA を詰めます。向きを補正し、縦横比を保って長辺を `INITIAL_EDGE`（384 px）以下に収めてください。`ImageData` もそのまま渡せます。呼び出し元のバッファは変換後も使えます。

| `options` | 値と既定値 |
| --- | --- |
| `strategy` | `'quality'`（既定）は画質優先、`'resolution'` は解像度優先 |
| `grayscale` | `true` でグレー変換。既定は `false` |
| `ecLevel` | `'L' \| 'M' \| 'Q' \| 'H'`。既定は `'M'` |
| `signal` | `AbortSignal`。中断時は `signal.reason` で reject |

`PhotoQr` は次の値を返します。

- `payload` と `avif` は、それぞれ QV v2 とそこから取り出した AVIF の `Uint8Array<ArrayBuffer>`。
- `qr` は描画用の `QrMatrix`。
- `fitted` は変換後の `width`、`height`、`quality`、調整の有無を示す `resolutionAdjusted` と `qualityAdjusted`、`grayscale`、AVIF の `encodedBytes`、QV 全体の `payloadBytes`、選択した訂正レベルの `capacity`。

寸法や RGBA の長さが不正な場合は `RangeError` で reject します。フィット失敗は `PhotoQrError` の `code === 'TooLarge'`、Worker 内のその他の処理失敗は `code === 'EncodeFailed'` です。Worker の生成やメッセージ送信がブラウザに拒否された場合はブラウザの例外が返ります。

## ペイロードの確認と AVIF 抽出

`inspect(payload: Uint8Array)` は QV v2 の構造を検証し、`{ version, sections }` を返します。`sections` は格納順の `{ type, length }[]` で、`length` はセクションの値のバイト数です。IMAGE（`type === 0x03`）の `length` には先頭の形式バイトも含まれます。IMAGE の有無にかかわらず構造を確認できます。

`extractImage(payload: Uint8Array, signal?)` は QV v2 の構造を検証し、最初の IMAGE セクションに含まれる AVIF のバイト列をコピーして返します。表示する場合は `image/avif` の `Blob` にするか、ブラウザの画像デコーダに渡してください。中断時は `signal.reason` で reject します。

QV の解析エラーは `CoreError.status` を `PxStatus` と比較して判定します。

| 状態 | 意味 |
| --- | --- |
| `NotQv` | QV の識別子がない |
| `BadVersion` | QV v2 以外 |
| `Malformed` | QV の構造が不正。抽出時は形式バイトが AVIF 以外、または AVIF のバイト列が空の場合も含む |
| `NoImageSection` | 抽出対象の IMAGE がない |

WASM ファイルの読込や初期化に失敗した場合は、通信や WebAssembly の例外で reject します。

## QR の読取と再生成

```js
import { createQrReader, extractImage, payloadToQr }
  from 'https://tanep3.github.io/Pix2QR/lib/v1.0.0/index.js';

export async function readPhotoQr(imageData) {
  const controller = new AbortController();
  try {
    const read = createQrReader(controller.signal);
    const result = await read(imageData);
    if (!result) return null;
    const { payload, ecLevel } = result;
    const avif = await extractImage(payload, controller.signal);
    const rescueQr = ecLevel ? payloadToQr(payload, ecLevel) : null;
    return { avif, rescueQr };
  } finally {
    controller.abort();
  }
}
```

- `createQrReader(signal)` の戻り値には、`QrPixels`（`{ data: Uint8ClampedArray<ArrayBuffer>, width, height }`）を 1 フレームずつ渡します。QR 画像は元の画素数を保ってください。読取時に `data.buffer` の所有権を Worker に渡すため、呼び出し元でも画素が必要な場合はコピーを渡します。
- QR を検出すると `{ payload, ecLevel }`、見つからないときは `null` を返します。元の訂正レベルを取得できないときは `ecLevel` が `null` になります。デコード失敗や処理中に次のフレームを渡した場合は `Error`、中断時は `signal.reason` で reject します。セッションの終了には `abort()` を使います。
- `payloadToQr` は `Uint8Array` を指定レベル（既定 `'M'`）のバイトモード QR にします。選択レベルの QR 最大容量を超えると `RangeError` を投げます。
- `QrMatrix` は `{ version, size, ecLevel, modules }` です。バージョンは 1〜40、`modules` は左上から行優先の `Uint8Array<ArrayBuffer>`（白 0、黒 1）です。描画時に周囲を白 4 モジュール以上で囲み、各モジュールを整数ピクセルで描いてください。

## 配布ファイル

`web/dist/lib/v1.0.0/` に `index.js`、`index.d.ts` と関連型定義、生成・読取の Worker、コアと AVIF エンコーダの `pix2qr_core.wasm` と `avif_enc.wasm`、QR 読取用の `zxing_reader.wasm`、`THIRD_PARTY_NOTICES` が揃います。自前で配信する場合は、このディレクトリをまとめて配置してください。別オリジンから読み込む場合は、配信元でモジュールと WASM の CORS を許可してください。利用側が CSP を設けている場合は、配信元からのスクリプト・WASM の取得と、Worker の起動に使う `blob:` を許可する必要があります。

© 2026 Tane Channel Technology

QR コードは株式会社デンソーウェーブの登録商標です
