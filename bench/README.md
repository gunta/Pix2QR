# 画質ベンチマーク

同じバイト予算（訂正 M の画像上限 2,324 B）で、Pix2QR 1.0、Pix2QR 2.x、
WebP、JPEG XL を同じ方法で採点する。ランディングページの形式比較は、
ここで出した数値と画像をそのまま使う。

## 採点方法

- 参照画像： 元画像を長辺 384 px（アプリの作業サイズ）へ Lanczos で縮小したもの。
- 各形式の復号画像を参照と同じ寸法へ Lanczos で拡大し、次の 2 指標で比べる。
  - SSIMULACRA2（libjxl の `ssimulacra2`）： 高いほど良い。
  - Butteraugli 3-norm（`butteraugli_main`）： 低いほど良い。
- WebP と JPEG XL は、長辺 96〜384 px の各寸法で予算に収まる最良の画質を二分探索し、
  最も高い SSIMULACRA2 を採る。各形式にとって最も有利な条件で比べるためである。
  WebP の RIFF ヘッダ 20 B は復元できるので数えない。JPEG XL は素のコードストリーム。
  JPEG XL は VarDCT とモジュラーの両方を測る。
- Pix2QR は実際のライブラリをそのまま動かす（1.0 は Rust コア＋@jsquash/avif、
  2.x は SDK）。

## 必要なもの

Node.js 20 以上、`ffmpeg`／`ffprobe`、`avifdec`、`cwebp`／`dwebp`、`cjxl`／`djxl`、
`ssimulacra2`、`butteraugli_main`（任意）。macOS なら Homebrew の `ffmpeg libavif
webp jpeg-xl` で揃う。

## 実行

```sh
# WebP と JPEG XL
node bench/codecs.mjs out 2324 images/*.png

# Pix2QR 1.0.1（v1.0.1 のライブラリを Node 向けに束ねたディレクトリを渡す）
node bench/v1.mjs <v1lib> out images/*.png

# Pix2QR 2.x（SDK の入口と探索の強さ fast | balanced | max）
node bench/v2.mjs sdk/dist/index.js out max images/*.png
```

v1 のライブラリは、`v1.0.1` タグを別の作業ツリーに展開し、`web/` で
`npm ci && npm run build:wasm` を実行したうえで、`lib/bridge.ts` と
`lib/avif-encoder.ts` を esbuild で 1 ファイルの ESM（`v1.mjs`）に束ね、
`pix2qr_core.wasm` と `avif_enc.wasm` を同じディレクトリへ置いて作る。
