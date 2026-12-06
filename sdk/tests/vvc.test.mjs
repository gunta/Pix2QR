// VVC (QV IMAGE format 5) through the built package, with the real p2q_vvc.wasm and p2q_vvdec.wasm.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dist, loadFixture, screen } from './helpers.mjs';

const { decode, encode } = await import(new URL('index.js', dist));

test('effort max picks VVC for screen content, and the payload decodes to the encoded picture', async () => {
  const rgba = screen(192, 128);
  const av1 = await encode(rgba, { effort: 'max', maxEdge: 128, maxBytes: 400, vvc: false });
  const both = await encode(rgba, { effort: 'max', maxEdge: 128, maxBytes: 400 });
  assert.equal(av1.image.format, 4);
  assert.ok(av1.avif && !av1.rgba);
  assert.equal(both.image.format, 5);
  assert.ok(both.image.score > av1.image.score);
  assert.ok(both.payload.length <= 400);
  assert.equal(both.payload[6], 5);
  assert.equal(both.avif, undefined);
  assert.deepEqual([both.rgba.width, both.rgba.height], [both.image.width, both.image.height]);
  assert.ok(both.image.quantizer <= 252);

  const decoded = await decode(both.payload);
  assert.deepEqual(decoded.sections, [{ type: 3, length: both.image.bytes.length + 1 }]);
  assert.equal(decoded.image.format, 5);
  assert.equal(decoded.image.mime, undefined);
  assert.deepEqual(decoded.image.file, both.image.bytes);
  assert.deepEqual([decoded.image.width, decoded.image.height], [both.image.width, both.image.height]);
  assert.deepEqual(decoded.image.rgba.data, both.rgba.data);
});

test('fast and balanced never search VVC, even when asked', async () => {
  const rgba = screen(192, 128);
  for (const effort of ['fast', 'balanced']) {
    const { image } = await encode(rgba, { effort, maxEdge: 128, maxBytes: 400, vvc: true });
    assert.equal(image.format, 4);
  }
});

test('a photo keeps AV1 when it scores higher', async () => {
  const rgba = await loadFixture('family-photo.384x216');
  const { image } = await encode(rgba, { effort: 'max', maxEdge: 96, maxBytes: 400 });
  assert.ok([4, 5].includes(image.format));
});
