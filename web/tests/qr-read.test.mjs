// npm run test:read builds the site first, then exercises the library as deployed.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';

const { version } = JSON.parse(await readFile(new URL('../../sdk/package.json', import.meta.url), 'utf8'));
const site = new URL('../dist/', import.meta.url);
const libDir = new URL(`lib/v${version}/`, site);
const lib = await import(new URL('index.js', libDir));
const { readQr } = await import(new URL('read.js', libDir));
const APP_URL = 'https://tanep3.github.io/Pix2QR/';

function renderPixels({ size, modules }, width) {
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  const dots = Math.floor(width / (size + 8));
  const margin = Math.floor((width - (size + 8) * dots) / 2) + 4 * dots;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y * size + x]) continue;
      for (let dy = 0; dy < dots; dy++) {
        const row = 4 * ((margin + y * dots + dy) * width + margin + x * dots);
        for (let dx = 0; dx < dots; dx++) pixels.fill(0, row + 4 * dx, row + 4 * dx + 3);
      }
    }
  }
  return { data: pixels, width, height: width };
}

const fixture = new URL('../../sdk/tests/fixtures/hanabi-map.384x256.rgba.gz', import.meta.url);
const photo = { data: gunzipSync(await readFile(fixture)), width: 384, height: 256 };

test('binary QR codes print, read back and decode at both printer widths', async () => {
  for (const ecLevel of ['M', 'Q']) {
    const generated = await lib.encode(photo, { ecLevel, effort: 'fast' });
    for (const width of [576, 384]) {
      const read = await readQr(renderPixels(generated.qr, width));
      assert.deepEqual(read.bytes, generated.payload);
      assert.equal(read.ecLevel, ecLevel);
      const { image } = await lib.decode(read.bytes);
      assert.deepEqual(image.file, generated.avif);
      assert.deepEqual([image.width, image.height], [generated.image.width, generated.image.height]);
    }
    console.log(`EC ${ecLevel}, QR v${generated.qr.version}, ${generated.payload.length} bytes, ` +
      `${generated.image.width}x${generated.image.height} ${generated.image.chroma}, ` +
      `SSIMULACRA2 ${generated.image.score.toFixed(2)}`);
  }
});

test('a URL-mode QR opens the app link and decodes from its fragment', async () => {
  const generated = await lib.encode(photo, { ecLevel: 'M', effort: 'fast', url: APP_URL });
  const read = await readQr(renderPixels(generated.qr, 576));
  assert.equal(read.text, generated.text);
  assert.ok(read.text.startsWith(`${APP_URL}#`));
  const { payload, image } = await lib.decode(new URL(read.text).href);
  assert.deepEqual(payload, generated.payload);
  assert.deepEqual(image.file, generated.avif);
  console.log(`URL mode: QR v${generated.qr.version}, ${read.text.length} characters`);
});

test('a format-5 VVC URL-mode QR prints, reads back and decodes to identical pixels', async () => {
  const width = 128, height = 96;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const bar = ((x >> 4) + (y >> 4)) % 2 === 0;
      const stripe = (x % 8) < 2 && (y % 12) < 8;
      data[i] = stripe ? 20 : bar ? 245 : 30;
      data[i + 1] = stripe ? 40 : bar ? 245 : 150;
      data[i + 2] = stripe ? 60 : bar ? 245 : 220;
      data[i + 3] = 255;
    }
  }
  const generated = await lib.encode({ data, width, height },
    { ecLevel: 'M', effort: 'max', maxEdge: 128, maxBytes: 400, url: APP_URL });
  assert.equal(generated.image.format, 5);
  assert.ok(generated.rgba && !generated.avif);
  const read = await readQr(renderPixels(generated.qr, 576));
  assert.equal(read.text, generated.text);
  const { payload, image } = await lib.decode(new URL(read.text).href);
  assert.deepEqual(payload, generated.payload);
  assert.equal(image.format, 5);
  assert.deepEqual(image.rgba.data, generated.rgba.data);
  console.log(`VVC format 5 URL mode: QR v${generated.qr.version}, ${payload.length} B, ` +
    `${image.width}x${image.height}, SSIMULACRA2 ${generated.image.score.toFixed(2)}`);
});

test('a format-6 SVG-only URL-mode QR prints, reads back and decodes to identical SVG', async () => {
  const generated = await lib.encodeSvg(photo, {
    ecLevel: 'M',
    effort: 'fast',
    mode: 'trace',
    maxBytes: 1192,
    url: APP_URL,
    overlay: {
      runs: [{ text: '花火大会', box: [0.2, 0.05, 0.6, 0.12], rgb: [255, 255, 255], weight: 800 }],
    },
  });
  assert.equal(generated.image.format, 6);
  assert.ok(generated.svg?.includes('花火大会'));
  const read = await readQr(renderPixels(generated.qr, 576));
  assert.equal(read.text, generated.text);
  const { payload, image } = await lib.decode(new URL(read.text).href);
  assert.deepEqual(payload, generated.payload);
  assert.equal(image.format, 6);
  assert.equal(image.mime, 'image/svg+xml');
  assert.equal(image.svg, generated.svg);
  console.log(`SVG format 6 URL mode: QR v${generated.qr.version}, ${payload.length} B, ` +
    `${generated.svg.length} B raw SVG`);
});

test('the service worker precaches the whole library for offline links', async () => {
  const source = await readFile(new URL('sw.js', site), 'utf8');
  // The build inlines the precache list as a JSON array of site-relative paths.
  const assets = JSON.parse(source.match(/\[("[^\]]*")\]/)[0]);
  for (const name of ['index.js', 'browser.js', 'read.js', 'encode-worker.js', 'read-worker.js',
    'pix2qr_core.wasm', 'p2q_av1.wasm', 'p2q_vvc.wasm', 'p2q_vvdec.wasm', 'span_ch48_x4.f16', 'zxing_reader.wasm']) {
    assert.ok(assets.includes(`lib/v${version}/${name}`), name);
  }
  assert.ok(assets.includes('index.html'));
});
