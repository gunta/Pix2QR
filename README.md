# Pix2QR-G

**写真そのものを、QRコードの中に記録する。**

> **Pix2QR-G (G Productions Edition)** — [tanep3/Pix2QR](https://github.com/tanep3/Pix2QR)（Tane Channel Technology）をベースにした、G Productions（[@gunta](https://github.com/gunta)）による超高圧縮・実験的フォークです。共通フォーマット「QV」との互換性を保ったまま、以下の独自拡張を搭載しています：
>
> - **VVC Format-5+4 エンジン**（10-bit H.266/VVC パラメータセット省略＋YCgCo / Catmull-Rom 探索、`p2q_vvc.wasm` / `p2q_vvdec.wasm`）
> - **Layered SVG v2**（QV セクション `0x04 v1`：鮮明な文字・32種アイコン・経路矢印＋背景自動インペイント＋対話エディタ＋`.svg` 出力）
> - **SPAN-ch48 ×4 AI 高解像度化**（WebGPU WGSL / Rust WASM SIMD128、外部ランタイム不要・0.81 MB gz・完全オフライン）
> - **SVG-Only + フィルタ圧縮**（QV Format 6：グラデーション・`<feGaussianBlur>`・ベクターパス＋SVG 最小化＋raw DEFLATE による純粋な `.svg` 出力）
> - **M02S 用紙余白クワイエットゾーン**（容量 +183 B）

Pix2QR-G は、写真やイラスト（ChatGPT 画像・地図・案内カード等）を QR コードに格納し、読み取ればネットワークなしでその場で表示できるアプリ／フォーマットです。

リンクでもサムネイルの URL でもありません。QR の中に入っているのは
写真そのものです。

## 何ができるか

- 1個の QR コードに、写真1枚を記録できます
- QR を印刷して紙に残せます。写真入りの手紙やカード、ノートに貼った
  写真が、スマホをかざすだけで蘇ります
- 記録も表示も、すべて手元の端末の中で完結します。サーバーも
  アカウントも要りません

## なぜ写真が QR に入るのか

写真の生データは QR には入りません。Pix2QR 2.0 は、写真を AV1 の静止画
（10 ビット、libaom 3.15.3 の `tune=iq`）で極限まで圧縮し、AVIF の
コンテナを外した AV1 の中身だけを QR に入れます（コンテナ分の約 275 B が
そのまま画質に回ります）。読み取ると標準の AVIF に包み直し、ブラウザ
内蔵のデコーダで表示します。

どの寸法・色形式（4:2:0／4:4:4）・量子化で記録するかは、候補ごとに
エンコーダの復元画像を SSIMULACRA2 で採点して選びます。デコーダは
要りません。

誤り訂正 M の QR 1 個（画像 2,324 B）での実測（[ベンチマーク](bench/README.md)、
11 枚、SSIMULACRA2 の平均、高いほど元画像に近い）：

| エンジン | 平均 | QR 1 個に入らない画像 |
| --- | ---: | ---: |
| Pix2QR 1.0.1（AVIF、libaom 3.7） | −42.4（入った 8 枚） | 3 枚 |
| WebP（最良条件） | −8.0 | 0 枚 |
| JPEG XL（最良条件） | −12.2 | 0 枚 |
| Pix2QR 2.0（探索 max） | +10.0 | 0 枚 |
| **Pix2QR 2.0**（探索 exhaustive） | **+10.2** | 0 枚 |

48 mm の感熱紙に印刷する QR は、スマートフォンが確実に読めるよう
1 モジュール 4 ドットを保てる 1,264 B（URL 形式は 1,192 B）に収めます
（[`maxBytesFor`](docs/api.md)）。

## SDK

生成・読取のエンジンは [`sdk/`](sdk/) の `pix2qr` パッケージとして、
ブラウザ、Web Worker、Node.js、Deno、Bun、Cloudflare Workers で同じ
コードのまま動きます（DOM 不要）。使い方は [JS API リファレンス](docs/api.md)
を参照してください。

```js
import { init, encode, decode } from 'pix2qr';
await init();
const { payload, qr, avif } = await encode({ data, width, height }, { ecLevel: 'M' });
const { image } = await decode(payload); // image.file は表示できる AVIF
```

`url` オプションを付けると、QR の中身が `https://…/Pix2QR/#<写真データ>`
の形になり、スマートフォン標準のカメラで読むだけで写真が開きます
（サイトを一度開いておけば圏外でも表示できます。写真データは `#` 以降に
あり、サーバーには送られません）。

## Voice2QR と同じ技術、統一フォーマット

Pix2QR は [Voice2QR](https://github.com/tanep3/Voice2QR) と同じ技術の
上に立つ、メディア別アプリのひとつです。全アプリが共通フォーマット
「QV」を使い、メディアの種類ごとにセクション（TLV）を分けて格納
します。

- どのアプリで作った QR でも、自分の担当するメディアのセクションは
  読み取れます（知らないセクションは読み飛ばす設計です）
- 1個の QR に、写真とテキストと短い声を一緒に入れることもできます

ファミリー構成：

- **Voice2QR** — 声
- **Pix2QR** — 静止画（本リポジトリ）
- **Video2QR** — 動画
- **Sound2QR** — 音・音楽
- **Media2QR** — 全部入りの統合アプリ

## GitHub Pages へのリリース

1. 開発中の版は `0.x` とし、初回公開は `1.0.0` とします。版を更新する際は `web/` で `npm version <version> --no-git-tag-version` を実行し、`package.json` と `package-lock.json` をそろえます。[JS API リファレンス](docs/api.md) の版と URL も更新します。
2. 変更を `main` に取り込み、CI の成功を確認します。初回は Tane がリポジトリの **Settings → Pages → Source** で **GitHub Actions** を選びます。
3. Tane がそのコミットに `v<version>` タグ（初回は `v1.0.0`）を付けて push します。Pages ワークフローはタグと `package.json` の一致を確認し、`web/dist` をデプロイします。
4. [公開 URL](https://tanep3.github.io/Pix2QR/) を開き、[M02S 実機確認手順](docs/verify-print-read.md) に沿って確認します。

## ライセンス

MIT License（`LICENSE` ファイル参照）

---

QR コードは株式会社デンソーウェーブの登録商標です。
