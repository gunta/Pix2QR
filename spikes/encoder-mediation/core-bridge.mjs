import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

export const INITIAL_EDGE = 384;
const EC_M = 1;
const PAYLOAD_CAPACITY_M = 2331;
const QV_IMAGE_OVERHEAD = 7;
const PAGE_BYTES = 64 * 1024;
const PX_OK = 0;
const PX_ERR_ENCODER = 6;
const PX_ERR_BUFFER_TOO_SMALL = 8;
const PX_FORMAT_AVIF = 3;

export async function instantiateCore(wasm, encode) {
  let memory;
  let attempts = [];
  let encoderError;
  const { instance } = await WebAssembly.instantiate(wasm, {
    env: {
      avifenc_encode(rgba, width, height, quality, grayscale, out, outLen) {
        try {
          const view = new DataView(memory.buffer);
          const capacity = view.getUint32(outLen, true);
          const pixels = new Uint8Array(memory.buffer, rgba, width * height * 4);
          const start = performance.now();
          const encoded = encode(pixels, width, height, quality, grayscale);
          const encodeMs = performance.now() - start;
          if (!(encoded instanceof Uint8Array) || encoded.length === 0) {
            throw new Error('AVIF encoder returned no bytes');
          }

          attempts.push({ width, height, quality, encodedBytes: encoded.length, encodeMs });
          view.setUint32(outLen, encoded.length, true);
          if (encoded.length > capacity) return PX_ERR_BUFFER_TOO_SMALL;

          new Uint8Array(memory.buffer, out, encoded.length).set(encoded);
          return PX_OK;
        } catch (error) {
          encoderError = error;
          return PX_ERR_ENCODER;
        }
      },
    },
  });
  const core = instance.exports;
  memory = core.memory;
  const capacity = core.px_payload_capacity(EC_M);
  assert.equal(capacity, PAYLOAD_CAPACITY_M);

  // Reserve host-owned pages before any call that can allocate. The Rust wasm
  // allocator uses its linker-defined heap and pages it grows itself.
  const rgbaBytes = INITIAL_EDGE * INITIAL_EDGE * 4;
  const abiBytes = 8 + 4 + 20 + 1; // options, out_len, result, image format
  const pages = Math.ceil((rgbaBytes + abiBytes + 2 * capacity) / PAGE_BYTES);
  const rgba = memory.grow(pages) * PAGE_BYTES;
  const options = rgba + rgbaBytes;
  const outLen = options + 8;
  const result = outLen + 4;
  const format = result + 20;
  const payload = format + 1;
  const image = payload + capacity;

  return function encodePhoto({ pixels, width, height }) {
    assert.ok(width > 0 && height > 0 && Math.max(width, height) <= INITIAL_EDGE);
    assert.equal(pixels.length, width * height * 4);
    new Uint8Array(memory.buffer, rgba, pixels.length).set(pixels);

    // C ABI from px.h on wasm32: options at offsets 0/1/2/4, result at
    // offsets 0/4/8/12/16. Both structs align to four bytes.
    let view = new DataView(memory.buffer);
    view.setUint8(options, 0); // quality first
    view.setUint8(options + 1, 0); // color
    view.setUint8(options + 2, EC_M);
    view.setUint32(options + 4, INITIAL_EDGE, true);
    view.setUint32(outLen, capacity, true);
    attempts = [];
    encoderError = undefined;
    const start = performance.now();
    const status = core.px_encode_photo(rgba, width, height, options, payload, outLen, result);
    const coreMs = performance.now() - start;
    if (status !== PX_OK) {
      const tried = attempts.map(({ width, height, quality, encodedBytes }) =>
        `${width}x${height} q${quality}: ${encodedBytes} B`).join(', ');
      throw new Error(`px_encode_photo failed (status ${status}). Attempts: ${tried}`, {
        cause: encoderError,
      });
    }

    // The Rust allocator may have grown memory during px_encode_photo.
    view = new DataView(memory.buffer);
    const fitted = {
      width: view.getUint32(result, true),
      height: view.getUint32(result + 4, true),
      quality: view.getUint8(result + 8),
      encodedBytes: view.getUint32(result + 12, true),
      payloadBytes: view.getUint32(result + 16, true),
    };
    assert.equal(view.getUint32(outLen, true), fitted.payloadBytes);
    assert.ok(fitted.payloadBytes <= capacity);
    assert.ok(fitted.encodedBytes > 0 && fitted.encodedBytes <= capacity - QV_IMAGE_OVERHEAD);
    assert.equal(fitted.payloadBytes - fitted.encodedBytes, QV_IMAGE_OVERHEAD);

    const { encodeMs: selectedEncodeMs, ...selected } = attempts.at(-1);
    const { payloadBytes, ...selectedResult } = fitted;
    assert.deepEqual(selected, selectedResult);
    assert.ok(attempts.slice(0, -1).every(attempt =>
      attempt.encodedBytes > capacity - QV_IMAGE_OVERHEAD));

    view.setUint32(outLen, capacity, true);
    const extractStatus = core.px_extract_image(payload, payloadBytes, image, outLen, format);
    assert.equal(extractStatus, PX_OK, 'px_extract_image');
    view = new DataView(memory.buffer);
    assert.equal(view.getUint8(format), PX_FORMAT_AVIF);
    assert.equal(view.getUint32(outLen, true), fitted.encodedBytes);
    const avif = new Uint8Array(memory.buffer, image, fitted.encodedBytes).slice();
    return { fitted, avif, coreMs, selectedEncodeMs, attempts };
  };
}
