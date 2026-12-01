import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import encodeAvif, { init as initEncoder } from '@jsquash/avif/encode.js';
import { defaultOptions } from '@jsquash/avif/meta.js';
import { INITIAL_EDGE, instantiateCore } from './core-bridge.mjs';

const ROUNDS = 5;
const referenceCrfBytes = { 52: 2767, 56: 2039, 60: 1394 };
const coreWasm = new URL('../../core/target/wasm32-unknown-unknown/release/pix2qr_core.wasm',
  import.meta.url);
const encoderWasm = import.meta.resolve('@jsquash/avif/codec/enc/avif_enc.wasm');

function encoderOptions(quality, grayscale) {
  return {
    ...defaultOptions,
    quality: Math.round(quality / 2),
    subsample: grayscale ? 0 : 1, // YUV400 or YUV420
    speed: 6,
  };
}

function ffmpeg(args, input) {
  return execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], {
    input,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function loadPhoto(name) {
  const path = fileURLToPath(new URL(`./fixtures/${name}.png`, import.meta.url));
  // Both fixtures are landscape. Let FFmpeg round the height to an even value.
  const pixels = ffmpeg([
    '-i', path, '-vf', `scale=${INITIAL_EDGE}:-2:flags=lanczos`, '-frames:v', '1',
    '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1',
  ]);
  const height = pixels.length / (INITIAL_EDGE * 4);
  assert.ok(Number.isInteger(height) && height > 0 && height <= INITIAL_EDGE);
  return { pixels, width: INITIAL_EDGE, height };
}

function verifyDecodedDimensions(avif, { width, height }) {
  assert.equal(Buffer.from(avif.subarray(4, 12)).toString('ascii'), 'ftypavif');
  const decodedPng = ffmpeg([
    '-f', 'mov', '-i', 'pipe:0', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
  ], avif);
  assert.equal(decodedPng.toString('ascii', 12, 16), 'IHDR');
  assert.equal(decodedPng.readUInt32BE(16), width, 'decoded AVIF width');
  assert.equal(decodedPng.readUInt32BE(20), height, 'decoded AVIF height');
}

function medianMs(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  return Number(sorted[Math.floor(sorted.length / 2)].toFixed(2));
}

function svtDelta(encodedBytes) {
  return Object.fromEntries(Object.entries(referenceCrfBytes).map(([crf, bytes]) =>
    [`crf${crf}`, encodedBytes - bytes]));
}

// init() resolves to the Embind module. Its encode() is synchronous, so it
// can return a length and status while the core's wasm import is on the stack.
const encoder = await initEncoder({ wasmBinary: readFileSync(new URL(encoderWasm)) });
const encode = (pixels, width, height, quality, grayscale) =>
  encoder.encode(pixels, width, height, encoderOptions(quality, grayscale));
const encodePhoto = await instantiateCore(readFileSync(coreWasm), encode);

const photos = [];
for (const name of ['unagi', 'landscape']) {
  const photo = loadPhoto(name);
  const warmup = encodePhoto(photo);
  verifyDecodedDimensions(warmup.avif, warmup.fitted);
  const samples = Array.from({ length: ROUNDS }, () => encodePhoto(photo));
  for (const { fitted, avif } of samples) {
    assert.deepEqual(fitted, warmup.fitted);
    verifyDecodedDimensions(avif, fitted);
  }
  const attempts = warmup.attempts.map(({ encodeMs, ...candidate }, index) => {
    const times = samples.map(({ attempts }) => {
      const { encodeMs, ...measured } = attempts[index];
      assert.deepEqual(measured, candidate);
      return encodeMs;
    });
    return { ...candidate, encodeMedianMs: medianMs(times) };
  });

  const standalone = [];
  const imageData = {
    data: new Uint8ClampedArray(photo.pixels),
    width: photo.width,
    height: photo.height,
  };
  for (const quality of [85, 65, 45, 25]) {
    const options = encoderOptions(quality, false);
    const reference = new Uint8Array(await encodeAvif(imageData, options));
    const sync = encode(photo.pixels, photo.width, photo.height, quality, false);
    assert.deepEqual(reference, sync, 'public and synchronous encoder output');
    standalone.push({
      quality,
      avifQuality: options.quality,
      encodedBytes: reference.length,
      ...(name === 'unagi' && { svtDeltaBytes: svtDelta(reference.length) }),
    });
  }

  photos.push({
    name,
    input: { width: photo.width, height: photo.height },
    fitted: {
      ...warmup.fitted,
      avifQuality: encoderOptions(warmup.fitted.quality, false).quality,
      coreMedianMs: medianMs(samples.map(sample => sample.coreMs)),
      selectedEncodeMedianMs: medianMs(samples.map(sample => sample.selectedEncodeMs)),
      ...(name === 'unagi' && { svtDeltaBytes: svtDelta(warmup.fitted.encodedBytes) }),
    },
    attempts,
    standalone,
  });
}

console.log(JSON.stringify({ rounds: ROUNDS, photos }, null, 2));
