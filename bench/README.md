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

# Pix2QR 2.x（SDK の入口と探索の強さ fast | balanced | max | exhaustive）
# --max-bytes=1407 で画像 1,400 B（QV の 7 B を足した上限）
node bench/v2.mjs sdk/dist/index.js out max images/*.png
```

v1 のライブラリは、`v1.0.1` タグを別の作業ツリーに展開し、`web/` で
`npm ci && npm run build:wasm` を実行したうえで、`lib/bridge.ts` と
`lib/avif-encoder.ts` を esbuild で 1 ファイルの ESM（`v1.mjs`）に束ね、
`pix2qr_core.wasm` と `avif_enc.wasm` を同じディレクトリへ置いて作る。

## 印刷と読み取りのシミュレーション

実機（感熱プリンタとスマートフォンのカメラ）の代わりに、`bench/print_scan.py`
で印刷と撮影を模擬し、zxing-cpp（アプリと同じ読取ライブラリ）で読めるかを
測る。印刷は 1 モジュールあたりのドット数で描き、横方向のにじみ、ドット抜け、
ヘッドの擦れによる白筋を加える。撮影は傾き（0／15／30 度）、ピンぼけ、照明の
むら、センサーノイズ、JPEG 圧縮を加え、カメラ側の 1 モジュールあたりの画素数を
変えて読み取り率を出す。

```sh
pip install opencv-python-headless numpy zxing-cpp
python bench/print_scan.py out.json web/lp/assets/*/qr.png web/lp/assets/*/qr-url.png
```

2026-12-03 の結果（ランディングページの QR 18 個、条件ごとに 24 回、読取率）：

| プリンタ | カメラの画素／モジュール 1.5 | 2 | 2.5 | 3 | 4 |
| --- | ---: | ---: | ---: | ---: | ---: |
| M02S（300 dpi、3 ドット） | 4% | 31% | 68% | 86% | 96% |
| T02（203 dpi、2 ドット） | 3% | 11% | 57% | 62% | 61% |

- M02S では、カメラ側で 1 モジュール 4 画素以上あればほぼ確実に読める。
  1080p の映像でこれを満たすには QR に約 10 cm まで近づく必要があり、多くの
  スマートフォンはそこで焦点が合わない。読取カメラは 4K を要求する。
- T02 の 2 ドット／モジュールは、にじみでモジュールそのものが崩れ、撮影条件を
  良くしても 6 割前後で頭打ちになる。T02 では誤り訂正を上げて QR を小さくする
  か、M02S を使う。
- URL 形式の QR も読取率は同じだった。
- これは模擬であり、実機での確認（`docs/verify-print-read.md`）の代わりにはならない。

## 探索の強さと時間

2.0 の `effort` ごとの実測（11 枚、Node、Apple M5 Pro、SSIMULACRA2 の平均と中央値の時間）：
`fast` 3.2／3.4 s、`balanced` 7.7／5.1 s、`max` 9.6／9.9 s。1 段目の探索を遅い
速度（6 や 4）にすると `balanced` は 8.8／8.9 s、9.4／30 s になり、同じ時間なら
`max` の方が高い。1 段目は速度 8 のままにしている。

`max` が仕上げ直す候補を 3 個から 6 個に増やし、全候補を速度 0 で仕上げ直す
`exhaustive` を加えた（2026-12-03）。SSIMULACRA2 の平均は画像 1,400 B で
`max` −15.4、`exhaustive` −15.0（3 個のときは −16.1）、2,324 B で 10.0、10.2
（同 9.6）。下がった画像は `max` で 0 枚。`exhaustive` は 2,324 B の時刻表 1 枚で、
エンジン内の採点（CatmullRom 拡大）では上だがベンチの採点（avifdec と Lanczos）
では下になった。時間の中央値は `max` 22〜32 s、`exhaustive` 約 5 分（ほかの
計測と並行した高負荷の機械での値で、上限の目安）。
