# Pix2QR Web

写真を 1 個の QR コードに変換する Web 版です。Chrome でファイル選択、ドラッグ＆ドロップ、カメラ撮影、画像の貼り付けに対応します。カメラとクリップボードのボタンには HTTPS または localhost が必要です。貼り付けはブラウザの貼り付け操作でも受け付けます。

## 開発とビルド

Node.js 20 以降と Rust の wasm32 ターゲットを用意し、リポジトリのルートから実行します。

```sh
rustup target add wasm32-unknown-unknown
cd web
npm ci
npm run typecheck
npm run build
npm run preview
```

`npm run dev` で開発サーバーを起動できます。開発・プレビューともに、Vite が表示する `/Pix2QR/` の URL を開きます。生成ライブラリのソースを編集したときは開発サーバーを再起動します。

`vite build` は `npm run build:wasm` を呼び、`RUSTFLAGS="-C link-arg=--allow-undefined"` を付けてコアをリンクします。Vite はアプリと別に生成したライブラリを `dist/lib/v<version>/` に配置します。版番号は `package.json` の `version` を使います。ライブラリの中身は `sdk/` の `pix2qr` SDK（`sdk/dist`）で、アプリはそこから ES モジュールを相対 URL で読み込みます。生成は Worker 上で動き、AV1 エンコーダ `p2q_av1.wasm` とコア `pix2qr_core.wasm` をつないで探索します。

`npm run test:read` は配布用ビルドを生成してから読取テストを実行します。

## 生成と保存

写真の向きを補正し、長辺 384 px 以下に収めてから Worker に渡します。結果に表示する容量は QV ペイロードの実測値です。画質・解像度の自動調整はコアに渡した画像を基準に表示します。QR の下の写真は、コアが QV ペイロードから取り出した AV1 を AVIF に包み直したもので、QR に入っている写真そのものです。

「PNG を保存」「共有」「コピー」は設定した印刷幅と同じ PNG を使います。共有とコピーの可否はブラウザの対応状況によります。入力写真と QV は生成後に破棄され、画面に残る QR と確認用の写真もリセットやタブ移動で破棄されます。ブラウザ内に永続化するのは設定のみです。

SDK の使い方（ブラウザ、Worker、Node、Deno、Bun、Cloudflare Workers）は [JS API リファレンス](../docs/api.md) を参照してください。

サードパーティの出典とライセンスは [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES) に記載しています。
