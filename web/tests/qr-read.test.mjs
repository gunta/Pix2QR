// Run npm run build before npm run test:read. FFmpeg decodes the fixture as in the encoder spike.
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isMainThread, parentPort, Worker as NodeWorker, workerData } from 'node:worker_threads';

if (!isMainThread) {
  globalThis.self = { postMessage: (message, transfers) => parentPort.postMessage(message, transfers) };
  await import(workerData);
  parentPort.on('message', data => self.onmessage({ data }));
}

function renderPixels({ size, modules }, width) {
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  const totalModules = size + 8;
  const dots = Math.floor(width / totalModules);
  const margin = Math.floor((width - totalModules * dots) / 2) + 4 * dots;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y * size + x]) continue;
      const left = margin + x * dots;
      const top = margin + y * dots;
      for (let dy = 0; dy < dots; dy++) {
        for (let dx = 0; dx < dots; dx++) {
          const offset = 4 * ((top + dy) * width + left + dx);
          pixels.fill(0, offset, offset + 3);
        }
      }
    }
  }
  return { data: pixels, width, height: width };
}

if (isMainThread) {
  // Load the deployed JS files and run their Web Worker handlers in Node threads.
  globalThis.Worker = class {
    constructor(url) {
      this.worker = new NodeWorker(new URL(import.meta.url), { workerData: url.href });
      this.worker.on('message', data => this.onmessage?.({ data }));
      this.worker.on('error', error => this.onerror?.(error));
      this.worker.on('messageerror', error => this.onmessageerror?.(error));
    }

    postMessage(data, transfers) { this.worker.postMessage(data, transfers); }
    terminate() { void this.worker.terminate(); }
  };

  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const libDir = new URL(`../dist/lib/v${version}/`, import.meta.url);
  const lib = await import(new URL('index.js', libDir));
  const { CoreError, PxStatus } = lib;
  // Voice2QR v2 with one 1200 bps (6 byte) Codec2 frame.
  const voiceOnly = Uint8Array.of(0x51, 0x56, 2, 1, 10, 0, 0xb0, 4, 1, 0, 1, 2, 3, 4, 5, 6);
  const invalid = [
    [new TextEncoder().encode('https://example.com/'), PxStatus.NotQv],
    [Uint8Array.of(0x51, 0x56, 1), PxStatus.BadVersion],
    [voiceOnly, PxStatus.NoImageSection],
    [Uint8Array.of(0x51, 0x56, 2, 3, 2, 0, 3), PxStatus.Malformed],
  ];

  test('a separate library origin uses a module worker wrapper and releases it on abort', async () => {
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const originalWorker = globalThis.Worker;
    Object.defineProperty(globalThis, 'location', {
      configurable: true, value: { origin: 'https://app.example.test' },
    });
    let entry;
    let terminated = false;
    globalThis.Worker = class {
      constructor(url, options) {
        entry = url;
        assert.equal(options.type, 'module');
      }
      terminate() { terminated = true; }
    };
    const controller = new AbortController();
    try {
      lib.createQrReader(controller.signal);
      assert.match(entry, /^blob:/);
      const source = await resolveObjectURL(entry).text();
      assert.equal(source, `import ${JSON.stringify(new URL('read-worker.js', libDir).href)};`);
    } finally {
      controller.abort();
      globalThis.Worker = originalWorker;
      if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation);
      else delete globalThis.location;
    }
    assert.ok(terminated);
    assert.equal(resolveObjectURL(entry), undefined);
  });

  test('the core bridge validates QV framing and preserves section order', async () => {
    assert.deepEqual(await lib.inspect(voiceOnly),
      { version: 2, sections: [{ type: 1, length: 10 }] });
    assert.deepEqual(await lib.inspect(Uint8Array.of(0x51, 0x56, 2)), { version: 2, sections: [] });
    for (const [payload, status] of invalid) {
      await assert.rejects(lib.extractImage(payload), { name: 'CoreError', status });
    }
    const combined = Uint8Array.of(...voiceOnly, 3, 2, 0, 3, 0xff, 0x7f, 0, 0);
    assert.deepEqual(await lib.inspect(combined), {
      version: 2, sections: [{ type: 1, length: 10 }, { type: 3, length: 2 }, { type: 0x7f, length: 0 }],
    });
    assert.deepEqual(await lib.extractImage(combined), Uint8Array.of(0xff));
  });

  test('unagi.png survives QR reading and rescue without changing an AVIF byte', async () => {
    const fixture = fileURLToPath(new URL('../../spikes/encoder-mediation/fixtures/unagi.png', import.meta.url));
    const width = lib.INITIAL_EDGE;
    const { stdout: data } = await promisify(execFile)('ffmpeg', [
      '-v', 'error', '-nostdin', '-i', fixture, '-vf', `scale=${width}:-2:flags=lanczos`,
      '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1',
    ], { encoding: 'buffer' });
    const photo = { data, width, height: data.length / (width * 4) };
    const controller = new AbortController();
    const read = lib.createQrReader(controller.signal);
    try {
      assert.equal(await read({ data: new Uint8ClampedArray(64 * 64 * 4).fill(255),
        width: 64, height: 64 }), null);
      for (const ecLevel of ['M', 'Q']) {
        const generated = await lib.createPhotoQr(photo, { ecLevel });
        const decoded = await read(renderPixels(generated.qr, 576));
        assert.ok(decoded);
        assert.deepEqual(decoded.payload, generated.payload);
        assert.equal(decoded.ecLevel, ecLevel);
        const avif = await lib.extractImage(decoded.payload);
        assert.deepEqual(avif, generated.avif);
        const rescue = lib.payloadToQr(decoded.payload, decoded.ecLevel);
        assert.deepEqual(await read(renderPixels(rescue, 384)), decoded);
        console.log(`EC ${ecLevel}, QR v${generated.qr.version}, AVIF ${avif.length} bytes`);
      }
      for (const [payload, status] of invalid) {
        const decoded = await read(renderPixels(lib.payloadToQr(payload), 384));
        assert.ok(decoded);
        await assert.rejects(lib.extractImage(decoded.payload),
          error => error instanceof CoreError && error.status === status);
      }
    } finally {
      controller.abort();
    }
  });
}
