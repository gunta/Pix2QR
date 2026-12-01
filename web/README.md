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

`vite build` は `npm run build:wasm` を呼び、`RUSTFLAGS="-C link-arg=--allow-undefined"` を付けてコアをリンクします。Vite はアプリと別に生成したライブラリを `dist/lib/v<version>/` に配置します。版番号は `package.json` の `version` を使います。アプリはそこから ES モジュールを相対 URL で読み込みます。ライブラリの Worker は同居する単一スレッド版 `avif_enc.wasm` を初期化してから `pix2qr_core.wasm` に接続します。

`npm run test:read` は配布用ビルドを生成してから読取テストを実行します。写真フィクスチャのデコードに FFmpeg が必要です。

## 生成と保存

写真の向きを補正し、長辺 384 px 以下に収めてから Worker に渡します。結果に表示する容量は QV ペイロードの実測値です。画質・解像度の自動調整はコアに渡した画像を基準に表示します。QR の下の写真は、コアが QV ペイロードから抽出した AVIF です。

「PNG を保存」「共有」「コピー」は設定した印刷幅と同じ PNG を使います。共有とコピーの可否はブラウザの対応状況によります。入力写真と QV は生成後に破棄され、画面に残る QR と確認用 AVIF もリセットやタブ移動で破棄されます。ブラウザ内に永続化するのは設定のみです。

同居ライブラリの `createPhotoQr(photo, options?)` は長辺 384 px 以下の RGBA を受け取り、QR 行列、QV ペイロード、抽出済みの AVIF、フィット結果を返します。処理の中断には `options.signal` を渡します。

サードパーティの出典とライセンスは [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES) に記載しています。
