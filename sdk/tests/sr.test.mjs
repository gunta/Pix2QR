// Zero-dependency fused SPAN-ch48 x4 super-resolution through the built package.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dist, synthetic } from './helpers.mjs';

const { upscaleSr } = await import(new URL('index.js', dist));

test('upscaleSr upscales RGBA 4x via WASM SIMD128 with valid opaque pixels', async () => {
  const input = synthetic(16, 12);
  const out = await upscaleSr(input, { preferWebGpu: false });
  assert.equal(out.backend, 'wasm');
  assert.equal(out.width, 64);
  assert.equal(out.height, 48);
  assert.equal(out.data.byteLength, 64 * 48 * 4);
  for (let i = 3; i < out.data.length; i += 4) assert.equal(out.data[i], 255);
});
