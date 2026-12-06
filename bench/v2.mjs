// Score the Pix2QR 2.x SDK with the same harness as the other codecs.
// Usage: node bench/v2.mjs [--max-bytes=N] <sdk-entry.js> <out-dir> <effort> <image.png ...>
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { makeReference, score, toRgba } from './lib.mjs';

const exec = promisify(execFile);
let args = process.argv.slice(2);
const budgetFlag = args.find((arg) => arg.startsWith('--max-bytes='));
const maxBytes = budgetFlag ? Number(budgetFlag.split('=')[1]) : undefined;
args = args.filter((arg) => arg !== budgetFlag);
const [entry, outDir, effort, ...images] = args;
const sdk = await import(pathToFileURL(resolve(entry)).href);
await sdk.init();
const codec = `pix2qr-2.0-${effort}${maxBytes ? `-${maxBytes}` : ''}`;

const rows = [];
for (const image of images) {
  const id = basename(image, '.png');
  const dir = join(outDir, id);
  await mkdir(dir, { recursive: true });
  const ref = join(dir, 'ref.png');
  const refSize = await makeReference(image, ref);
  const started = performance.now();
  const result = await sdk.encode(await toRgba(ref), { ecLevel: 'M', effort, maxBytes });
  const ms = performance.now() - started;
  const decoded = join(dir, `${codec}.dec.png`);
  if (result.avif) {
    const file = join(dir, `${codec}.avif`);
    await writeFile(file, result.avif);
    await exec('avifdec', [file, decoded]);
  } else {
    // Format 5 (VVC): the SDK decoded it with p2q_vvdec.wasm, as a reader does.
    const { data, width, height } = result.rgba;
    const raw = join(dir, `${codec}.rgba`);
    await writeFile(raw, data);
    await exec('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`,
      '-i', raw, decoded]);
  }
  const metrics = await score(ref, refSize, decoded, join(dir, `${codec}.up.png`));
  const { format, width, height, chroma, quantizer, bytes, score: internal } = result.image;
  const row = { id, codec, format, width, height, chroma, quantizer, bytes: bytes.length,
    payloadBytes: result.payload.length, internalScore: internal, ms: Math.round(ms), ...metrics };
  rows.push(row);
  console.log(JSON.stringify(row));
}
await writeFile(join(outDir, `${codec}.json`), JSON.stringify(rows, null, 2));
