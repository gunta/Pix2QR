import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

export const dist = new URL('../dist/', import.meta.url);
export const FIXTURES = ['family-photo.384x216', 'hanabi-map.384x256', 'hotel-card.256x384'];

/** Committed fixtures: corpus images downscaled (Lanczos) and stored as gzipped RGBA. */
export async function loadFixture(name) {
  const [, width, height] = name.match(/(\d+)x(\d+)$/).map(Number);
  const data = gunzipSync(await readFile(new URL(`fixtures/${name}.rgba.gz`, import.meta.url)));
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width, height };
}

/** A small synthetic photo: gradients with a few hard edges. */
export function synthetic(width = 64, height = 48) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = 4 * (y * width + x);
      data.set([x * 255 / width, y * 255 / height, (x >> 3 ^ y >> 3) & 1 ? 220 : 40, 255], at);
    }
  }
  return { data, width, height };
}

/** Draw a QR matrix as print does: four quiet modules, integer dots per module. */
export function renderQr({ size, modules }, width) {
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  const dots = Math.floor(width / (size + 8));
  const margin = Math.floor((width - (size + 8) * dots) / 2) + 4 * dots;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y * size + x]) continue;
      for (let dy = 0; dy < dots; dy++) {
        const row = 4 * ((margin + y * dots + dy) * width + margin + x * dots);
        data.fill(0, row, row + 4 * dots);
        for (let dx = 0; dx < dots; dx++) data[row + 4 * dx + 3] = 255;
      }
    }
  }
  return { data, width, height: width };
}

function boxes(bytes) {
  const found = new Map();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 0; at + 8 <= bytes.length;) {
    const size = view.getUint32(at) || bytes.length - at;
    found.set(String.fromCharCode(...bytes.subarray(at + 4, at + 8)), bytes.subarray(at + 8, at + size));
    at += size;
  }
  return found;
}

/** The ispe width and height of an AVIF, parsed independently of the core. */
export function ispe(avif) {
  const meta = boxes(avif).get('meta');
  const ipco = boxes(boxes(meta.subarray(4)).get('iprp')).get('ipco');
  const box = boxes(ipco).get('ispe');
  const view = new DataView(box.buffer, box.byteOffset + 4, 8);
  return { width: view.getUint32(0), height: view.getUint32(4) };
}
