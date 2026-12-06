import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decode, decodeSvgFormat6, encode, encodeSvg, ICON_ID, ICON_STYLE, init,
  minifySvg, packSvgFormat6, SVG_FORMAT,
} from '../dist/index.js';

function makeGraphicCard(width = 160, height = 100) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      let r = 255, g = 255, b = 255;
      if (y < 24) { r = 204; g = 0; b = 0; }
      else if (x >= 12 && x < 56 && y >= 34 && y < 86) { r = 51; g = 102; b = 204; }
      else if (x >= 68 && x < 146 && y >= 42 && y < 58) { r = 34; g = 153; b = 68; }
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

function makeSmoothPhoto(width = 128, height = 96) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const nx = x / width;
      const ny = y / height;
      const dist = Math.hypot(nx - 0.55, ny - 0.45);
      data[i] = Math.round(Math.min(255, 60 + 180 * Math.exp(-dist * dist * 8) + 40 * nx));
      data[i + 1] = Math.round(Math.min(255, 80 + 110 * (1 - ny) + 50 * Math.exp(-dist * dist * 5)));
      data[i + 2] = Math.round(Math.min(255, 190 * (1 - ny * 0.7) + 30 * nx));
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

test('minifySvg and packSvgFormat6 / decodeSvgFormat6 round-trip cleanly', async () => {
  const raw = '<?xml version="1.0"?><!-- hi --><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"> <rect width="100" height="50" fill="#ff00aa" opacity="0.5"/> <path fill="#112233" d="M 10 10 L 20 20 L -5 10 Z"/> </svg>';
  const min = minifySvg(raw, { stripXmlns: true });
  assert.ok(!min.includes('xmlns='));
  assert.ok(min.includes('#f0a'));
  assert.ok(min.includes('".5"'));
  assert.ok(!min.includes('<!--'));

  const packed = await packSvgFormat6(raw, { stripXmlns: true });
  assert.equal((packed.bytes[0] & 2) !== 0, true);
  const decoded = await decodeSvgFormat6(packed.bytes);
  assert.ok(decoded.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.equal(decoded.width, 100);
  assert.equal(decoded.height, 50);

  await assert.rejects(() => decodeSvgFormat6(new Uint8Array([0])), /Malformed|decodeSvg/);
  await assert.rejects(() => decodeSvgFormat6(new Uint8Array([4, 60])), /Malformed|decodeSvg/);
});

test('encodeSvg fits graphics with real <text>, icons, routes and round-trips through decode()', async () => {
  await init();
  const card = makeGraphicCard();
  const overlay = {
    runs: [
      { text: '緊急医療情報', box: [0.1, 0.04, 0.8, 0.18], rgb: [255, 255, 255], weight: 800 },
      { text: '血液型 A', box: [0.42, 0.44, 0.45, 0.14], rgb: [17, 17, 17], weight: 700 },
    ],
    icons: [
      { iconId: ICON_ID.first_aid, cx: 0.22, cy: 0.6, size: 0.22, rgb: [204, 0, 0], style: ICON_STYLE.WHITE_BADGE },
    ],
    routes: [
      { rgb: [204, 0, 0], width: 0.04, pts: [[0.42, 0.72], [0.65, 0.72], [0.88, 0.78]] },
    ],
  };

  const url = 'https://gunta.github.io/Pix2QR/';
  const res = await encodeSvg(card, { maxBytes: 1192, url, effort: 'fast', mode: 'trace', overlay });
  assert.equal(res.image.format, SVG_FORMAT);
  assert.ok(res.payload.length <= 1192, `payload ${res.payload.length} exceeded 1192`);
  assert.ok(res.svg?.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(res.svg?.includes('緊急医療情報'));
  assert.ok(res.svg?.includes('血液型 A'));
  assert.ok(res.svg?.includes('<symbol id="i'));
  assert.ok(res.text?.startsWith(`${url}#`));

  const decBin = await decode(res.payload);
  assert.equal(decBin.image?.format, SVG_FORMAT);
  assert.equal(decBin.image?.mime, 'image/svg+xml');
  assert.equal(decBin.image?.svg, res.svg);

  const decUrl = await decode(res.text);
  assert.equal(decUrl.image?.format, SVG_FORMAT);
  assert.equal(decUrl.image?.svg, res.svg);
});

test('encode({ svgOnly: true }) fits smooth photos with gradients and <feGaussianBlur>', async () => {
  await init();
  const photo = makeSmoothPhoto();
  const res = await encode(photo, { svgOnly: true, svgMode: 'primitives', maxBytes: 1185, effort: 'fast' });
  assert.equal(res.image.format, SVG_FORMAT);
  assert.ok(res.payload.length <= 1185, `payload ${res.payload.length} exceeded 1185`);
  assert.ok(res.svg?.includes('feGaussianBlur'));
  assert.ok(res.svg?.includes('Gradient'));

  const dec = await decode(res.payload);
  assert.equal(dec.image?.format, SVG_FORMAT);
  assert.equal(dec.image?.mime, 'image/svg+xml');
  assert.equal(dec.image?.svg, res.svg);
});
