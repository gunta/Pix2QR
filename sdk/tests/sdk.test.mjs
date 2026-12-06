// Runs against the built package: npm test builds dist/ first.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { isMainThread, parentPort, Worker as NodeWorker, workerData } from 'node:worker_threads';
import { dist, FIXTURES, ispe, loadFixture, synthetic } from './helpers.mjs';

if (!isMainThread) {
  // A browser Worker in a Node thread: the module sees `self` and onmessage.
  globalThis.self = { postMessage: (message, transfers) => parentPort.postMessage(message, transfers) };
  await import(workerData);
  parentPort.on('message', data => self.onmessage({ data }));
}

if (isMainThread) {
  const sdk = await import(new URL('index.js', dist));
  const { CoreError, PAYLOAD_CAPACITY, PxStatus, decode, encode, payloadToQr, payloadToUrl,
    urlToPayload, urlToQr } = sdk;
  const LEVELS = ['L', 'M', 'Q', 'H'];
  const QV_IMAGE_HEADER = [0x51, 0x56, 2, 3];
  const avifdec = await promisify(execFile)('avifdec', ['--version']).then(() => true, () => false);

  test('each fixture fits every correction level and decodes to an AVIF of the reported size', async t => {
    const work = await mkdtemp(join(tmpdir(), 'pix2qr-'));
    t.after(() => rm(work, { recursive: true, force: true }));
    for (const name of FIXTURES) {
      const rgba = await loadFixture(name);
      for (const ecLevel of LEVELS) {
        const { payload, image, avif, qr, text } = await encode(rgba, { ecLevel, effort: 'fast' });
        const label = `${name} ${ecLevel}`;
        assert.ok(payload.length <= PAYLOAD_CAPACITY[ecLevel], label);
        assert.deepEqual([...payload.subarray(0, 4)], QV_IMAGE_HEADER, label);
        assert.equal(payload[4] | payload[5] << 8, image.bytes.length + 1);
        assert.equal(payload[6], 4);
        assert.deepEqual(payload.subarray(7), image.bytes);
        assert.equal(image.format, 4);
        assert.ok(['420', '444'].includes(image.chroma), label);
        assert.ok(Number.isInteger(image.quantizer) && image.quantizer >= 0 && image.quantizer <= 63);
        assert.ok(Number.isFinite(image.score), label);
        assert.ok(Math.max(image.width, image.height) <= 384 && image.width % 2 === 0, label);
        assert.equal(text, undefined);
        assert.deepEqual(qr, payloadToQr(payload, ecLevel));

        const decoded = await decode(payload);
        assert.deepEqual(decoded.sections, [{ type: 3, length: image.bytes.length + 1 }]);
        assert.equal(decoded.version, 2);
        assert.equal(decoded.image.format, 4);
        assert.equal(decoded.image.mime, 'image/avif');
        assert.deepEqual(decoded.image.file, avif);
        assert.deepEqual([decoded.image.width, decoded.image.height], [image.width, image.height]);
        assert.deepEqual(ispe(avif), { width: image.width, height: image.height }, label);

        if (avifdec && ecLevel === 'M') {
          // dav1d through libavif: the rewrapped file is a standard AVIF.
          const file = join(work, `${name}.avif`);
          await writeFile(file, avif);
          await promisify(execFile)('avifdec', [file, `${file}.png`]);
          const png = await readFile(`${file}.png`);
          assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [image.width, image.height]);
        }
      }
    }
  });

  test('grayscale encodes a 4:0:0 still', async () => {
    const { image, payload } = await encode(await loadFixture(FIXTURES[0]),
      { grayscale: true, effort: 'fast', ecLevel: 'Q' });
    assert.equal(image.chroma, '400');
    assert.ok(payload.length <= PAYLOAD_CAPACITY.Q);
    const decoded = await decode(payload);
    assert.deepEqual(ispe(decoded.image.file), { width: image.width, height: image.height });
  });

  test('maxBytes caps the payload and shrinks the QR version', async () => {
    const photo = await loadFixture(FIXTURES[0]);
    const full = await encode(photo, { effort: 'fast' });
    const capped = await encode(photo, { effort: 'fast', maxBytes: 1400 });
    assert.ok(capped.payload.length <= 1400);
    assert.ok(capped.qr.version < full.qr.version);
    const decoded = await decode(capped.payload);
    assert.deepEqual(ispe(decoded.image.file), { width: capped.image.width, height: capped.image.height });
    await assert.rejects(encode(photo, { maxBytes: 7 }), RangeError);
  });

  test('URL mode fits a mixed-segment QR and round trips byte for byte', async () => {
    const base = 'https://example.test/Pix2QR/';
    for (const ecLevel of ['M', 'H']) {
      const result = await encode(await loadFixture(FIXTURES[1]), { url: base, ecLevel, effort: 'fast' });
      assert.ok(result.text.startsWith(`${base}#`));
      assert.match(result.text.slice(base.length + 1), /^[0-9A-Z$*\-./:]+$/);
      assert.deepEqual(urlToPayload(result.text), result.payload);
      assert.deepEqual(urlToPayload(result.text.toLowerCase().replace('https://example.test/pix2qr/',
        base)), result.payload);
      assert.deepEqual((await decode(result.text)).payload, result.payload);
      assert.equal(payloadToUrl(result.payload, `${base}#old`), result.text);
      assert.deepEqual(result.qr, urlToQr(result.text, ecLevel));
      assert.equal(result.qr.ecLevel, ecLevel);
      assert.notDeepEqual(result.qr.modules, payloadToQr(result.payload, ecLevel).modules);
      // The URL budget is below the binary one, so the binary QR fits as well.
      assert.ok(result.payload.length < PAYLOAD_CAPACITY[ecLevel]);
    }
  });

  test('base42 fragments decode only to QV payloads', () => {
    const all = Uint8Array.from({ length: 258 }, (_, index) => index & 0xff);
    all.set([0x51, 0x56]);
    for (const payload of [all, all.subarray(0, 2), all.subarray(0, 3), all.subarray(0, 257)]) {
      const url = payloadToUrl(payload, 'https://a.test/');
      assert.equal(url.length, 'https://a.test/#'.length + 3 * Math.floor(payload.length / 2) +
        2 * (payload.length % 2));
      assert.deepEqual(urlToPayload(url), payload);
    }
    const qv = payloadToUrl(Uint8Array.of(0x51, 0x56, 2), 'x');
    assert.deepEqual(urlToPayload(qv), Uint8Array.of(0x51, 0x56, 2));
    for (const text of [
      'https://a.test/', // no fragment
      `${qv.slice(0, -2)}0`, // a single trailing character
      `${qv.slice(0, -2)}%20`, // outside the alphabet
      'x#:::', // 3-character group above 0xFFFF
      'x#::', // 2-character group above 0xFF
      payloadToUrl(Uint8Array.of(0x50, 0x56, 2), 'x'), // not QV
      'x#',
    ]) {
      assert.equal(urlToPayload(text), null, text);
    }
  });

  test('PAYLOAD_CAPACITY is the byte-mode limit of a version 40 symbol', () => {
    for (const ecLevel of LEVELS) {
      const capacity = PAYLOAD_CAPACITY[ecLevel];
      assert.equal(payloadToQr(new Uint8Array(capacity), ecLevel).version, 40);
      assert.throws(() => payloadToQr(new Uint8Array(capacity + 1), ecLevel), RangeError);
    }
    assert.deepEqual(PAYLOAD_CAPACITY, { L: 2953, M: 2331, Q: 1663, H: 1273 });
  });

  test('maxBytesFor gives the largest payload that keeps the printed module size', () => {
    const { maxBytesFor } = sdk;
    const url = 'https://gunta.github.io/Pix2QR/';
    // M02S, 576 dots: 4 dots per module last holds at version 29, or 31 without a printed quiet zone.
    assert.deepEqual(maxBytesFor({ widthDots: 576 }), { maxBytes: 1264, version: 29, dotsPerModule: 4 });
    assert.deepEqual(maxBytesFor({ widthDots: 576, url }), { maxBytes: 1192, version: 29, dotsPerModule: 4 });
    assert.deepEqual(maxBytesFor({ widthDots: 576, quietZoneModules: 0, url }),
      { maxBytes: 1375, version: 31, dotsPerModule: 4 });
    assert.equal(maxBytesFor({ widthDots: 576, url, ecLevel: 'L' }).maxBytes, 1546);
    assert.deepEqual(maxBytesFor({ widthDots: 384, minDotsPerModule: 3, maxVersion: 22, url }),
      { maxBytes: 722, version: 22, dotsPerModule: 3 });
    assert.throws(() => maxBytesFor({ widthDots: 20 }), RangeError);

    for (const ecLevel of LEVELS) {
      for (const spec of [{ widthDots: 576 }, { widthDots: 384, minDotsPerModule: 3 }]) {
        const { maxBytes, version } = maxBytesFor({ ...spec, ecLevel });
        assert.equal(payloadToQr(new Uint8Array(maxBytes), ecLevel).version, version);
        assert.equal(payloadToQr(new Uint8Array(maxBytes + 1), ecLevel).version, version + 1);
        const fits = maxBytesFor({ ...spec, ecLevel, url });
        assert.equal(urlToQr(payloadToUrl(new Uint8Array(fits.maxBytes).fill(7), url), ecLevel).version, version);
        assert.equal(urlToQr(payloadToUrl(new Uint8Array(fits.maxBytes + 1).fill(7), url), ecLevel).version,
          version + 1);
      }
    }
  });

  test('decode reports sections and keeps other image formats displayable', async () => {
    // Voice2QR v2 with one 1200 bps (6 byte) Codec2 frame.
    const voiceOnly = Uint8Array.of(0x51, 0x56, 2, 1, 10, 0, 0xb0, 4, 1, 0, 1, 2, 3, 4, 5, 6);
    assert.deepEqual(await decode(voiceOnly),
      { payload: voiceOnly, version: 2, sections: [{ type: 1, length: 10 }] });

    const { avif } = await encode(synthetic(), { effort: 'fast' });
    const legacy = Uint8Array.of(...voiceOnly, 3, ...[(avif.length + 1) & 0xff, (avif.length + 1) >> 8],
      3, ...avif, 0x7f, 0, 0);
    const decoded = await decode(legacy);
    assert.deepEqual(decoded.sections,
      [{ type: 1, length: 10 }, { type: 3, length: avif.length + 1 }, { type: 0x7f, length: 0 }]);
    assert.deepEqual(decoded.image, { format: 3, mime: 'image/avif', file: avif, ...ispe(avif) });

    for (const [format, mime] of [[1, 'image/webp'], [2, 'image/jpeg']]) {
      const { image } = await decode(Uint8Array.of(0x51, 0x56, 2, 3, 3, 0, format, 0xab, 0xcd));
      assert.deepEqual(image, { format, mime, file: Uint8Array.of(0xab, 0xcd) });
    }
  });

  test('decode rejects payloads that are not QV or are malformed', async () => {
    for (const [input, status] of [
      [new TextEncoder().encode('https://example.com/'), PxStatus.NotQv],
      ['https://example.com/#ABC', PxStatus.NotQv],
      [Uint8Array.of(0x51, 0x56, 1), PxStatus.BadVersion],
      [Uint8Array.of(0x51, 0x56, 2, 3, 2, 0, 3), PxStatus.Malformed],
      [Uint8Array.of(0x51, 0x56, 2, 3, 3, 0, 4, 1, 2), PxStatus.Malformed],
      [Uint8Array.of(0x51, 0x56, 2, 3, 2, 0, 9, 1), PxStatus.Malformed],
    ]) {
      await assert.rejects(decode(input), error => error instanceof CoreError && error.status === status);
    }
  });

  test('encode validates its input and honours an aborted signal', async () => {
    const rgba = synthetic(8, 8);
    for (const [input, options] of [
      [{ ...rgba, width: 9 }, {}],
      [{ ...rgba, data: [...rgba.data] }, {}],
      [rgba, { ecLevel: 'X' }],
      [rgba, { effort: 'slow' }],
      [rgba, { maxEdge: 0 }],
      [rgba, { maxEdge: 4097 }],
      [rgba, { url: `https://a.test/${'x'.repeat(3000)}` }],
    ]) {
      await assert.rejects(encode(input, options), RangeError);
    }
    const reason = new Error('stop');
    await assert.rejects(encode(rgba, { signal: AbortSignal.abort(reason) }), reason);
  });

  test('a photo that cannot fit is TooLarge', async () => {
    // A long URL leaves a few dozen bytes for the image at level H.
    const url = `https://a.test/${'x'.repeat(1240)}`;
    await assert.rejects(encode(await loadFixture(FIXTURES[0]), { url, ecLevel: 'H', effort: 'fast' }),
      error => error instanceof CoreError && error.status === PxStatus.TooLarge);
  });

  test('encodeInWorker runs encode() in a module worker and aborts by terminating it', async () => {
    const workers = [];
    globalThis.Worker = class {
      constructor(url, options) {
        assert.equal(options.type, 'module');
        this.worker = new NodeWorker(new URL(import.meta.url), { workerData: url.href });
        this.worker.on('message', data => this.onmessage?.({ data }));
        this.worker.on('error', error => this.onerror?.(error));
        workers.push(this);
      }

      postMessage(data, transfers) { this.worker.postMessage(data, transfers); }
      terminate() { this.terminated = true; void this.worker.terminate(); }
    };
    try {
      const { encodeInWorker } = await import(new URL('browser.js', dist));
      const rgba = await loadFixture(FIXTURES[2]);
      const options = { effort: 'fast', ecLevel: 'Q', url: 'https://a.test/' };
      const [inWorker, inThread] = await Promise.all([encodeInWorker(rgba, options), encode(rgba, options)]);
      assert.deepEqual(inWorker, inThread);
      assert.ok(workers[0].terminated);
      assert.equal(rgba.data.byteLength, rgba.width * rgba.height * 4, 'the caller keeps its pixels');

      const controller = new AbortController();
      const pending = encodeInWorker(rgba, { signal: controller.signal });
      controller.abort(new Error('cancelled'));
      await assert.rejects(pending, { message: 'cancelled' });
      assert.ok(workers[1].terminated);

      await assert.rejects(encodeInWorker(rgba, { url: `https://a.test/${'x'.repeat(1240)}`, ecLevel: 'H' }),
        error => error instanceof CoreError && error.status === PxStatus.TooLarge);
    } finally {
      delete globalThis.Worker;
    }
  });
}
