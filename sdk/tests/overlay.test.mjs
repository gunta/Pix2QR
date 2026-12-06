// QV section 0x04 Layered SVG v2 (text runs + vector icons + routes) through the built package.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dist, screen } from './helpers.mjs';

const {
  ICON_ID, ICON_STYLE, SECTION_OVERLAY, decode, encode, packOverlay, parseOverlay,
} = await import(new URL('index.js', dist));

const sampleOverlay = {
  runs: [
    { text: '避難所', box: [0.1, 0.08, 0.25, 0.07], rgb: [17, 17, 17], weight: 700, family: 0 },
    { text: '津波注意', box: [0.35, 0.85, 0.3, 0.08], rgb: [255, 255, 255], weight: 800, family: 1, spacing: true },
    { text: '国際通り', box: [0.18, 0.15, 0.06, 0.28], rgb: [0, 0, 0], weight: 600, vertical: true },
  ],
  icons: [
    { iconId: ICON_ID.shelter, cx: 0.22, cy: 0.12, size: 0.08, rgb: [0, 119, 51], style: ICON_STYLE.WHITE_BADGE },
    { iconId: ICON_ID.tsunami, cx: 0.3, cy: 0.89, size: 0.07, rgb: [204, 0, 0], style: ICON_STYLE.COLOR_BADGE },
    { iconId: ICON_ID.star, cx: 0.65, cy: 0.32, size: 0.06, rgb: [238, 17, 17], style: ICON_STYLE.HALO },
  ],
  routes: [
    {
      rgb: [221, 0, 0],
      width: 0.02,
      arrow: true,
      smooth: true,
      halo: true,
      dashed: false,
      pts: [[0.25, 0.8], [0.28, 0.55], [0.22, 0.35], [0.24, 0.18]],
    },
  ],
};

test('packOverlay and parseOverlay round-trip text runs, icons and routes compactly', async () => {
  const bytes = await packOverlay(sampleOverlay);
  assert.ok(bytes.length < 110, `expected compact overlay, got ${bytes.length} B`);
  const parsed = await parseOverlay(bytes);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.runs.length, 3);
  assert.equal(parsed.icons.length, 3);
  assert.equal(parsed.routes.length, 1);
  assert.deepEqual(parsed.runs.map(r => r.text), ['避難所', '津波注意', '国際通り']);
  assert.equal(parsed.runs[0].weight, 700);
  assert.equal(parsed.runs[1].family, 1);
  assert.equal(parsed.runs[1].spacing, true);
  assert.equal(parsed.runs[2].vertical, true);
  assert.equal(parsed.icons[0].iconId, ICON_ID.shelter);
  assert.equal(parsed.icons[0].style, ICON_STYLE.WHITE_BADGE);
  assert.equal(parsed.routes[0].arrow, true);
  assert.equal(parsed.routes[0].smooth, true);
  assert.equal(parsed.routes[0].halo, true);
  assert.equal(parsed.routes[0].pts.length, 4);
});

test('parseOverlay skips reserved versions and rejects truncated inputs', async () => {
  assert.equal(await parseOverlay(Uint8Array.of(0x02, 0x00)), null);
  assert.equal(await parseOverlay(Uint8Array.of(0x03, 0x00)), null);
  await assert.rejects(parseOverlay(Uint8Array.of()));
  await assert.rejects(parseOverlay(Uint8Array.of(0x41, 0x00)));
});

test('encode and decode preserve section 0x04 overlay strictly within maxBytes and URL mode', async () => {
  const rgba = screen(128, 96);
  const url = 'https://example.test/Pix2QR/';
  const generated = await encode(rgba, {
    effort: 'fast',
    maxEdge: 128,
    maxBytes: 600,
    url,
    overlay: sampleOverlay,
  });
  assert.ok(generated.payload.length <= 600, `payload ${generated.payload.length} exceeded 600`);
  assert.ok(generated.overlay);
  assert.equal(generated.overlay.runs.length, 3);
  assert.equal(generated.overlay.icons.length, 3);
  assert.equal(generated.overlay.routes.length, 1);

  const decoded = await decode(generated.text);
  assert.deepEqual(decoded.payload, generated.payload);
  assert.deepEqual(decoded.sections.map(s => s.type), [3, SECTION_OVERLAY]);
  assert.deepEqual(decoded.overlay, generated.overlay);
});
