// QR reading with zxing-wasm against the built package.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isMainThread, parentPort, Worker as NodeWorker, workerData } from 'node:worker_threads';
import { dist, FIXTURES, loadFixture, renderQr } from './helpers.mjs';

if (!isMainThread) {
  globalThis.self = { postMessage: (message, transfers) => parentPort.postMessage(message, transfers) };
  await import(workerData);
  parentPort.on('message', data => self.onmessage({ data }));
}

if (isMainThread) {
  const { decode, encode, payloadToQr, urlToPayload, urlToQr } = await import(new URL('index.js', dist));
  const { readQr } = await import(new URL('read.js', dist));
  const base = 'https://example.test/Pix2QR/';
  const photo = await encode(await loadFixture(FIXTURES[0]), { url: base, ecLevel: 'Q', effort: 'fast' });

  test('a binary QR reads back to the payload bytes and its correction level', async () => {
    for (const [ecLevel, width] of [['Q', 576], ['M', 384]]) {
      const qr = payloadToQr(photo.payload, ecLevel);
      const read = await readQr(renderQr(qr, width));
      assert.deepEqual(read.bytes, photo.payload);
      assert.equal(read.ecLevel, ecLevel);
      assert.deepEqual((await decode(read.bytes)).image.file, photo.avif);
      // The rescue QR, rebuilt at the read level, reads back the same.
      assert.deepEqual(await readQr(renderQr(payloadToQr(read.bytes, read.ecLevel), 576)), read);
    }
  });

  test('a URL-mode QR reads back as the URL text, which holds the payload', async () => {
    const read = await readQr(renderQr(photo.qr, 576));
    assert.equal(read.text, photo.text);
    assert.equal(read.ecLevel, 'Q');
    assert.deepEqual(urlToPayload(read.text), photo.payload);
    assert.deepEqual((await decode(read.text)).image.file, photo.avif);
    assert.deepEqual(await readQr(renderQr(urlToQr(read.text, read.ecLevel), 576)), read);
  });

  test('a frame without a QR reads as null and bad dimensions throw', async () => {
    const blank = { data: new Uint8ClampedArray(64 * 64 * 4).fill(255), width: 64, height: 64 };
    assert.equal(await readQr(blank), null);
    await assert.rejects(readQr({ ...blank, width: 63 }), RangeError);
  });

  test('createQrReader decodes frames in a worker until aborted', async () => {
    globalThis.Worker = class {
      constructor(url) {
        this.worker = new NodeWorker(new URL(import.meta.url), { workerData: url.href });
        this.worker.on('message', data => this.onmessage?.({ data }));
        this.worker.on('error', error => this.onerror?.(error));
      }

      postMessage(data, transfers) { this.worker.postMessage(data, transfers); }
      terminate() { void this.worker.terminate(); }
    };
    const controller = new AbortController();
    try {
      const { createQrReader } = await import(new URL('browser.js', dist));
      const read = createQrReader(controller.signal);
      assert.equal(await read({ data: new Uint8ClampedArray(32 * 32 * 4), width: 32, height: 32 }), null);
      const frame = renderQr(photo.qr, 576);
      const result = await read(frame);
      assert.equal(result.text, photo.text);
      assert.equal(frame.data.byteLength, 0, 'the frame buffer moves to the worker');
      controller.abort(new Error('done'));
      await assert.rejects(read(renderQr(photo.qr, 576)), { message: 'done' });
    } finally {
      controller.abort();
      delete globalThis.Worker;
    }
  });
}
