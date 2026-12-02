// Score the shipped Pix2QR 1.0.1 pipeline: its Rust core (nearest-neighbour
// resize, 5x7 first-fit ladder) driving @jsquash/avif 2.1.1 (libaom 3.7, speed 6).
// Build the v1 library first (see bench/README.md) and pass its directory.
// Usage: node bench/v1.mjs <v1lib-dir> <out-dir> <image.png ...>
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { makeReference, score, toRgba } from './lib.mjs';

const exec = promisify(execFile);
const [libDir, outDir, ...images] = process.argv.slice(2);
const { loadCore, loadAvifEncoder } = await import(pathToFileURL(resolve(libDir, 'v1.mjs')).href);
const core = await loadCore(await loadAvifEncoder());

const rows = [];
for (const image of images) {
  const id = basename(image, '.png');
  const dir = join(outDir, id);
  await mkdir(dir, { recursive: true });
  const ref = join(dir, 'ref.png');
  const refSize = await makeReference(image, ref);
  const started = performance.now();
  let encoded;
  try {
    encoded = core.encodePhoto(await toRgba(ref), { ecLevel: 'M' });
  } catch (error) {
    // Status 5: no rung of the 1.0 ladder fits the QR.
    const row = { id, codec: 'pix2qr-1.0', failed: String(error.message ?? error) };
    rows.push(row);
    console.log(JSON.stringify(row));
    continue;
  }
  const { fitted, avif } = encoded;
  const ms = performance.now() - started;
  const file = join(dir, 'pix2qr-1.0.avif');
  await writeFile(file, avif);
  const decoded = join(dir, 'pix2qr-1.0.dec.png');
  await exec('avifdec', [file, decoded]);
  const metrics = await score(ref, refSize, decoded, join(dir, 'pix2qr-1.0.up.png'));
  const row = { id, codec: 'pix2qr-1.0', width: fitted.width, height: fitted.height,
    bytes: fitted.encodedBytes, payloadBytes: fitted.payloadBytes, ms: Math.round(ms), ...metrics };
  rows.push(row);
  console.log(JSON.stringify(row));
}
await writeFile(join(outDir, 'pix2qr-1.0.json'), JSON.stringify(rows, null, 2));
