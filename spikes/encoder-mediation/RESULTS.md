# ユニット3 エンコーダ媒介スパイク

2026-12-01、ベースは `main` の `cc0aab8`。Node ハーネスと依存ロックを作成した。実機のネイティブ版コアに libavif／libaom を接続した参考検証では、両写真が EC-M に収まり、抽出 AVIF をデコードした寸法も結果構造体と一致した。Node でのコア WASM ＋ `@jsquash/avif` の実測は、依存取得とターゲット導入が止まったため未実施。

## 構成と再現手順

1. Voice2QR と同じ Cargo 手順で `core/target/wasm32-unknown-unknown/release/pix2qr_core.wasm` を作る。
2. `bench.mjs` が `@jsquash/avif` 2.1.1 の単一スレッド版 `avif_enc.wasm` を Node のファイル API で読み、`init({ wasmBinary })` で先に初期化する。
3. `core-bridge.mjs` が `env.avifenc_encode` を渡してコアを実体化する。コアの RGBA 領域を型付き配列で参照し、エンコーダの同期 `encode` がエンコーダ側に画素を取り込む。出力が容量内なら AVIF をコアの出力領域にコピーする。超過時は必要バイト数を `out_len` に書き、出力領域を保持して `PX_ERR_BUFFER_TOO_SMALL` を返す。
4. FFmpeg の Lanczos で各 PNG を 384×288 の RGBA に縮小する。元寸法は unagi が 1240×927、landscape が 1000×750。高さは FFmpeg の `scale=384:-2` で偶数に丸めるため、unagi も SVT 参照値と同じ 384×288 になる。
5. `px_encode_photo` は EC-M、画質優先、カラーで呼ぶ。QR バイトモード容量 2,331 B と QV の 7 B を検査し、`px_extract_image` の形式値・画像長を照合する。抽出したバイト列は FFmpeg でデコードし、幅と高さを `PxEncodeResult` と照合する。

Node.js 20 以降と AV1 のデコードが可能な FFmpeg を用意し、リポジトリのルートで実行する。

```sh
rustup target add wasm32-unknown-unknown
cargo build --locked --manifest-path core/Cargo.toml --target wasm32-unknown-unknown --release
npm --prefix spikes/encoder-mediation ci
npm --prefix spikes/encoder-mediation run --silent bench
```

JSON に、1 回の暖機後に計った 5 回の中央値を出す。全体は `px_encode_photo` の呼び出し時間で、コアによる縮小、各符号化、QV の組み立てを含む。単発は採用候補のエンコーダ呼び出し時間で、他の候補の単発中央値も `attempts` に出る。初期化、入力の縮小と転送、抽出、デコードは計測区間の外に置く。単体計測では 384×288 の入力に対して公開 `encode` を呼び、同条件で同期経路とバイト列が一致することも検査する。[jSquash の初期化と公開 encode](https://github.com/jamsinclair/jSquash/blob/b7fa9ac9ec02f224847ad23d19d115f9e296a368/packages/avif/encode.ts)

## 画質写像

抽象画質 `q`（0–100）を `libavif quality = round(q / 2)` で 0–50 に圧縮する。EC-M の小さい容量に合わせ、全段を libavif の圧縮寄りの範囲に置く初期案。libavif 1.0.1 が libaom に渡す量子化値は `round(63 × (100 − quality) / 100)`。カラーは 8 bit YUV420、グレーはコアが変換した画素を YUV400 で符号化する。速度は `speed=6`、`qualityAlpha=-1` で色と同じ画質を使う。他は 2.1.1 の既定値を使う。[jSquash の符号化設定](https://github.com/jamsinclair/jSquash/blob/b7fa9ac9ec02f224847ad23d19d115f9e296a368/packages/avif/codec/enc/avif_enc.cpp)・[libavif 1.0.1 の量子化値変換](https://github.com/AOMediaCodec/libavif/blob/v1.0.1/src/write.c#L848-L860)

| コアの画質段 | 85 | 75 | 65 | 55 | 45 | 35 | 25 |
|---|---:|---:|---:|---:|---:|---:|---:|
| libavif `quality` | 43 | 38 | 33 | 28 | 23 | 18 | 13 |
| libaom 量子化値 | 36 | 39 | 42 | 45 | 49 | 52 | 55 |

## 参考計測と SVT-AV1 との比較

同じ Rust コアのネイティブ release ビルドを、一時 C ドライバーから環境内の libavif 1.0.4／libaom 3.8.2（1 スレッド）に接続した。前処理、画質写像、速度、カラー設定は上記と同じ。ネイティブの単発時間は、RGBA からの色変換、符号化、容量判定と出力コピーを含む C コールバック 1 回の時間。ARM Cortex-A76、Rust 1.100.1、FFmpeg 9.0.2 で暖機 1 回と計測 5 回。双方で AVIF の抽出、デコード、寸法および YUV420 を確認した。以下の表はこのネイティブ構成の実測値。

| 写真 | 採用寸法 | コア画質段 | libavif 画質 | AVIF | QV | 符号化回数 | 全体中央値 | 採用回中央値 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| unagi | 200×150 | 45 | 23 | 2,033 B | 2,040 B | 25 | 1,721.79 ms | 35.55 ms |
| landscape | 200×150 | 35 | 18 | 2,143 B | 2,150 B | 30 | 1,959.29 ms | 31.04 ms |

単体符号化はいずれも 384×288。SVT 参照は unagi の CRF 52／56／60 で順に 2,767／2,039／1,394 B。差分は「ネイティブ libaom の AVIF − SVT-AV1 の AVIF」。

| コア画質段 | unagi | landscape | unagi と SVT CRF 52 の差 | CRF 56 の差 | CRF 60 の差 |
|---|---:|---:|---:|---:|---:|
| 85 | 8,971 B | 16,999 B | +6,204 B | +6,932 B | +7,577 B |
| 65 | 6,087 B | 11,181 B | +3,320 B | +4,048 B | +4,693 B |
| 45 | 3,860 B | 6,249 B | +1,093 B | +1,821 B | +2,466 B |
| 25 | 2,498 B | 3,572 B | −269 B | +459 B | +1,104 B |

384×288 の unagi は、ネイティブ libaom の画質段 25 で画像予算 2,324 B を 174 B 超えた。コア採用時の 200×150、2,033 B は、SVT の 384×288 に比べて CRF 52 より 734 B 小さく、CRF 56 より 6 B 小さく、CRF 60 より 639 B 大きかった。landscape の SVT 参照値は提示されていない。SVT の CRF と libaom 側の量子化値は尺度も符号化実装も異なり、採用候補は解像度も異なるため、サイズ差から同等画質は判断できない。SVT 側の時間は提示されておらず、速度差は未計測。

## 詰まった点と回避策

- 公開 `encode` は Promise を返し、コアの同期 import にはそのまま接続できない。初期化時に得た Embind モジュールの同期 `encode` を呼び、公開 API との出力比較をハーネスに組み込んだ。Node では `wasmBinary` を明示して URL の取得処理を避ける。
- コアの C ABI は呼び出し側がバッファを持つ。スパイクでは、コアが割り当てを始める前に `memory.grow` で別のページを一度確保する。Rust の現行 wasm アロケータはリンカーが定めた範囲と自身が拡張したページを使う。メモリ拡張で以前のビューは失効するので、C ABI の呼び出し後と import の入口で作り直す。wasm32 の C スタブを使い、メモリ拡張後の読み書き、容量超過時の出力保持、成功時の抽出、失敗時のステータスを Node 20.20.2 で確認した。[dlmalloc の wasm 実装](https://github.com/alexcrichton/dlmalloc-rs/blob/master/src/wasm.rs)
- `wasm32-unknown-unknown` が未導入で、`rustup target add` は読み取り専用の Rustup ディレクトリで失敗した。Rust の配布先と npm レジストリはいずれも名前解決に失敗し、npm のローカルキャッシュにも tarball がなかった。依存版と公開 integrity をロックに記録し、npm のオフラインのロック整合性確認、JS の構文検査、コアのネイティブテスト 18 件は通過した。
- `.git` が読み取り専用で `git switch -c codex/encoder-spike main` が `index.lock` を作成できなかった。作業ツリーは指定のチェックアウトを使用し、ブランチ作成とコミットは未実施。

## ユニット4への引き継ぎ

- 依存を取得できる環境で先に Node のベンチを通し、実 WASM の値で本表の参考値と画質写像を検証する。ブラウザと対象スマートフォンでも、入力縮小、初回の読み込み、各試行、QV の組み立てを分けて計測する。ネイティブで 25〜30 回を要したため、生成処理は Worker 上で実行し、画質写像やフィット探索の変更は実測と見た目を見て決める。
- Web の bridge では入力長の検証とバッファ所有権を明示する。スパイクのページ予約を移植する場合は Rust ツールチェーンに対する前提を確認する。汎用化する際は、Voice2QR のような確保・解放エクスポートの追加を検討する。
- 生成側で EXIF 向き補正と初期縮小を済ませ、表示には QV から抽出した AVIF をブラウザ標準機能で使う。比較は同じ入力画素を用意し、同じ寸法と同じ容量での見た目も記録する。

## 追記（2026-12-01、つむぎの検証ラン）

Codex のサンドボックスで止まっていた実 WASM 計測を、制限のない環境で実施した。wasm のリンクには未定義シンボル（avifenc_encode）の許可が必要： `RUSTFLAGS="-C link-arg=--allow-undefined"` を付けて `cargo build --target wasm32-unknown-unknown --release`（29,525 B の pix2qr_core.wasm が得られた）。`npm ci` で @jsquash/avif 2.1.1 を導入し、`bench` を完走した。

実 WASM（Node 20、Pi 上）の結果：

| 写真 | 採用寸法 | コア画質段 | AVIF | QV | 試行回数 | コア全体中央値 | 採用回 |
|---|---:|---:|---:|---:|---:|---:|---:|
| unagi | 200×150 | 45 | 1,995 B | 2,002 B | 25 | 6.90 s | 136 ms |
| landscape | 200×150 | 35 | 2,127 B | 2,134 B | 30 | 7.07 s | 106 ms |

単体符号化（384×288）はネイティブ参考値とほぼ一致し（unagi 画質段25： 実 WASM 2,517 B 対 ネイティブ 2,498 B）、媒介が素直に通っていることを確認した。所見： (1) libaom では 384×288 のままでは最下段でも予算を超え、採用解像度は 200×150 になる（SVT-AV1 は unagi を 384×288 で収めた）。(2) 全体時間の支配項は 25〜30 回の試行回数であり、unit 4 では Worker 化と合わせて、はしごの入り方（画質写像を含む）を実測で詰める余地がある。
