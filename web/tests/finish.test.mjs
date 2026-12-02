import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build, transform } from 'esbuild';

const web = new URL('../', import.meta.url);
const { outputFiles: [bundle] } = await build({
  stdin: {
    contents: `
      export { messages, translate } from './app/i18n.ts';
      export { payloadOf } from './app/library.ts';
      export { printWidthMm, qrDotLayout } from './app/print.ts';
    `,
    resolveDir: fileURLToPath(web),
  },
  bundle: true,
  format: 'esm',
  write: false,
});
const { messages, payloadOf, translate, printWidthMm, qrDotLayout } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.contents).toString('base64')}`
);

test('both dictionaries cover every UI key and use the same substitutions', async () => {
  const { ja, en } = messages;
  assert.deepEqual(Object.keys(ja).sort(), Object.keys(en).sort());
  const placeholders = value => [...value.matchAll(/\{\w+\}/g)].map(match => match[0]).sort();
  for (const key of Object.keys(ja)) {
    assert.ok(ja[key].trim() && en[key].trim(), key);
    assert.deepEqual(placeholders(ja[key]), placeholders(en[key]), key);
  }
  for (const page of ['index.html', 'app.html', 'guide.html']) {
    const html = await readFile(new URL(page, web), 'utf8');
    for (const [, key] of html.matchAll(/\bdata-i18n(?:-label|-alt)?="([^"]+)"/g)) {
      assert.ok(Object.hasOwn(ja, key), `${page}: ${key}`);
    }
  }
  assert.equal(translate('ja', 'byteCount', { used: 5, max: 10 }), '5 / 10 バイト');
  assert.equal(translate('en', 'byteCount', { used: 5, max: 10 }), '5 / 10 bytes');
});

test('read QR codes dispatch on content: QV bytes as is, otherwise a Pix2QR link', () => {
  const qv = Uint8Array.of(0x51, 0x56, 2);
  const linked = Uint8Array.of(0x51, 0x56, 2, 3);
  const lib = { urlToPayload: text => (text === 'https://app.test/#LINK' ? linked : null) };
  assert.deepEqual(payloadOf(lib, { bytes: qv, text: 'QV\u0002' }), { payload: qv });
  const url = 'https://app.test/#LINK';
  assert.deepEqual(payloadOf(lib, { bytes: new TextEncoder().encode(url), text: url }),
    { payload: linked, url });
  assert.equal(payloadOf(lib, { bytes: new TextEncoder().encode('hello'), text: 'hello' }), null);
});

test('print layout uses printer DPI and preserves four quiet modules through QR version 40', () => {
  assert.ok(Math.abs(printWidthMm(576) - 48.768) < 0.001);
  assert.ok(Math.abs(printWidthMm(384) - 48.0473) < 0.001);
  for (const [width, minDots, maxQrDots] of [[384, 2, 370], [576, 3, 555]]) {
    for (let version = 1; version <= 40; version++) {
      const size = 17 + 4 * version;
      const { dots, offset } = qrDotLayout(size, width);
      const endMargin = width - offset - size * dots;
      assert.ok(Number.isInteger(dots) && dots >= minDots);
      assert.ok((size + 8) * (dots + 1) > width, 'draws at the largest integer scale');
      assert.ok(offset >= 4 * dots && endMargin >= 4 * dots);
      assert.ok(Math.abs(offset - endMargin) <= 1, 'centers the QR');
    }
    assert.equal((177 + 8) * qrDotLayout(177, width).dots, maxQrDots);
  }
});

test('manifest defines a scoped standalone app with matching theme and icon dimensions', async () => {
  const url = new URL('public/manifest.webmanifest', web);
  const manifest = JSON.parse(await readFile(url, 'utf8'));
  assert.equal(manifest.name, messages.en.appName);
  assert.equal(manifest.short_name, messages.en.appName);
  assert.equal(manifest.id, './');
  assert.equal(manifest.start_url, './app.html');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.display, 'standalone');
  assert.match(manifest.background_color, /^#[\da-f]{6}$/i);
  assert.match(manifest.theme_color, /^#[\da-f]{6}$/i);
  for (const page of ['index.html', 'app.html']) {
    const html = await readFile(new URL(page, web), 'utf8');
    assert.ok(html.includes('rel="manifest" href="./manifest.webmanifest"'), page);
    assert.ok(html.includes(`name="theme-color" content="${manifest.theme_color}"`), page);
  }

  for (const size of [192, 512]) {
    const icon = manifest.icons.find(icon => icon.sizes === `${size}x${size}`);
    assert.ok(icon);
    assert.equal(icon.type, 'image/png');
    assert.match(icon.src, /^\.\/[^/]+\.png$/);
    const bytes = await readFile(new URL(icon.src, url));
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }
});

test('service worker precaches only listed assets and serves known routes under a subpath', async () => {
  const scope = 'https://example.test/Pix2QR/';
  const paths = ['index.html', 'app.html', 'guide.html', 'assets/app.js', 'lib/v0.1.0/pix2qr_core.wasm', 'manifest.webmanifest'];
  const urls = paths.map(path => new URL(path, scope).href);
  const { code } = await transform(await readFile(new URL('app/sw.ts', web), 'utf8'), {
    loader: 'ts',
    format: 'iife',
    define: { __PRECACHE_ASSETS__: JSON.stringify(paths), __CACHE_REVISION__: '"test"' },
  });
  const events = new Map();
  const stored = new Map();
  const cache = {
    async addAll(requests) {
      for (const request of requests) stored.set(request.url, new Response(request.url));
    },
    async match(url) { return stored.get(url)?.clone(); },
  };
  runInNewContext(code, {
    URL, Request,
    self: { registration: { scope }, addEventListener: (name, handler) => events.set(name, handler) },
    caches: { open: async () => cache },
  });
  let installed;
  events.get('install')({ waitUntil: promise => { installed = promise; } });
  await installed;
  assert.deepEqual([...stored.keys()], urls);

  function request(url, mode = 'cors', method = 'GET') {
    let response;
    events.get('fetch')({
      request: { url, mode, method },
      respondWith: promise => { response = promise; },
    });
    return response;
  }
  assert.equal(await (await request(scope, 'navigate')).text(), urls[0]);
  assert.equal(await (await request(`${scope}app.html`, 'navigate')).text(), urls[1]);
  assert.equal(await (await request(`${scope}#BXW0CB1J`, 'navigate')).text(), urls[0]);
  assert.equal(await (await request(`${scope}app.html?x=1#BXW0CB1J`, 'navigate')).text(), urls[1]);
  assert.equal(await (await request(`${scope}guide.html?from=app`, 'navigate')).text(), urls[2]);
  assert.equal(await (await request(urls[4])).text(), urls[4]);
  // A URL-mode link keeps its photo in the fragment, which the request URL includes.
  assert.equal(await (await request(`${scope}#BXW0CBFGC`, 'navigate')).text(), urls[0]);
  assert.equal(await (await request(`${scope}index.html#BXW0CBFGC`, 'navigate')).text(), urls[0]);
  assert.equal(request(scope, 'navigate', 'POST'), undefined);
  assert.equal(request('https://example.test/index.html', 'navigate'), undefined);
  assert.equal(request('https://other.test/Pix2QR/index.html', 'navigate'), undefined);
  assert.equal(request(`${scope}input.avif`), undefined);
  assert.equal(request(`blob:${scope}photo`), undefined);
  assert.equal(request('data:image/png;base64,AAAA'), undefined);
  assert.deepEqual([...stored.keys()], urls);
});
