# エンコーダの版固定

Pix2QR 2 の画像エンコーダは `encoders/av1/` の静止画 AV1 エンコーダである。
libaom を薄い C ラッパー（`p2q_av1.c`）で包み、Emscripten で単体の WASM
（`p2q_av1.wasm`）にしてコミットしている。CI とアプリのビルドはこの WASM を
そのまま使うため、C のツールチェーンを必要としない。

## 中身

- libaom v3.15.3（コミット `b141d9c45db236335351c8a4b2a14b3ade27c937`）、
  Emscripten 7.0.1。版は `av1/build.sh` に固定してある。
- 全イントラ、`tune=iq`、縮約した静止画シーケンスヘッダ、時間区切り OBU なし。
  出力はシーケンスヘッダ OBU とフレーム OBU の 2 個だけで、QV の IMAGE 形式 4
  としてそのまま格納する。色は sRGB 上の BT.601 フルレンジ（CICP 1/13/6）。
- `p2q_av1_encode(rgba, w, h, quantizer, speed, options, out, out_cap, recon)`：
  quantizer は 0〜63、speed は 0〜9。options は 1 = 4:0:0、2 = 4:4:4、
  どちらもなければ 4:2:0、4 を足すと 10 ビットで符号化する。recon には
  エンコーダ自身の再構成画像（RGBA）を書き出す。コアはこれを SSIMULACRA2 で
  採点するので、解像度選びにデコーダを使わない。
- import は `env.emscripten_notify_memory_growth` と
  `wasi_snapshot_preview1.{fd_write,fd_read,fd_close,fd_seek}` の 5 個だけで、
  SDK が空実装を渡す。setjmp/longjmp は WASM の例外処理で実装している
  （現行のブラウザ、Node 20 以降で動く）。
- ライセンスは libaom の BSD-2-Clause と AOMedia 特許ライセンス 1.0。
  全文は `sdk/THIRD_PARTY_NOTICES` にある。

## 版を上げるとき

1. `av1/build.sh` の `AOM_TAG`・`AOM_COMMIT`（または `EMSDK_VERSION`）を書き換え、
   スクリプトを実行して `p2q_av1.wasm` を作り直す。
2. `core/tests/fixtures/*.obu` を新しい WASM で作り直す必要はない（形式が
   変わらない限り、パーサと AVIF 化のテストはそのまま通る）。
3. 更新前後で `sdk/` の `npm test` と `npm run bench` を実行し、容量内に
   収まること、選ばれた寸法・色の間引き・量子化値、SSIMULACRA2、所要時間を
   比べる。探索の定数（`core/src/fit.rs` の先頭）はこの数字で調整する。
4. `sdk/THIRD_PARTY_NOTICES` の版と URL を更新する。
