// Turn benchmark output into the landing page comparison (web/lp/compare/).
// Run codecs.mjs, v1.mjs and v2.mjs into <bench-out> first.
// Usage: node bench/lp-compare.mjs <bench-out> <web/lp/compare> [effort]
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [benchOut, outDir, effort = 'max'] = process.argv.slice(2);
// The landing page use cases, in page order.
const IDS = ['hanabi-map', 'timetable', 'venue-floor', 'hotel-card', 'evacuation', 'trail-map',
  'medical-card', 'family-photo', 'lost-pet'];
const CODECS = [
  { id: 'pix2qr-1.0', label: 'Pix2QR 1.0.1 (AVIF, libaom 3.7 speed 6, nearest-neighbour resize)' },
  { id: 'pix2qr-2.0', label: `Pix2QR 2.0 (AV1 10-bit, libaom 3.15.3 tune=iq, no container, SSIMULACRA2 search, effort ${effort})` },
  { id: 'webp', label: 'WebP (libwebp -m 6 -sharp_yuv, best size and quality)' },
  { id: 'jxl', label: 'JPEG XL (libjxl 0.13 e9, best of VarDCT and modular)' },
];

const read = async name => JSON.parse(await readFile(join(benchOut, name), 'utf8'));
const rows = [
  ...await read('pix2qr-1.0.json'),
  ...(await read(`pix2qr-2.0-${effort}.json`)).map(row => ({ ...row, codec: 'pix2qr-2.0', source: `pix2qr-2.0-${effort}` })),
  ...await read('codecs.json'),
];
const find = (id, codec) => rows.find(row => row.id === id && row.codec === codec);

await rm(outDir, { recursive: true, force: true });
const images = [];
for (const id of IDS) {
  await mkdir(join(outDir, id), { recursive: true });
  const results = {};
  const noFit = [];
  const add = async (codec, row, ext, fallback) => {
    if (!row || row.failed) {
      noFit.push(codec);
      return;
    }
    const file = `${id}/${codec}.${ext}`;
    await copyFile(join(benchOut, id, `${row.source ?? row.codec}.${ext}`), join(outDir, file));
    const entry = { width: row.width, height: row.height, bytes: row.bytes,
      ssim2: Number(row.ssim2.toFixed(2)), butteraugli: Number(row.butteraugli.toFixed(3)), file };
    if (fallback) {
      entry.fallback = `${id}/${codec}.png`;
      await copyFile(join(benchOut, id, `${row.codec}.dec.png`), join(outDir, entry.fallback));
    }
    results[codec] = entry;
  };
  await add('pix2qr-1.0', find(id, 'pix2qr-1.0'), 'avif');
  await add('pix2qr-2.0', find(id, 'pix2qr-2.0'), 'avif');
  await add('webp', find(id, 'webp'), 'webp');
  const jxl = [find(id, 'jxl-vardct'), find(id, 'jxl-modular')].filter(row => row && !row.failed)
    .sort((a, b) => b.ssim2 - a.ssim2)[0];
  await add('jxl', jxl && { ...jxl, source: jxl.codec }, 'jxl', true);
  images.push({ id, results, ...(noFit.length ? { noFit } : {}) });
}

await writeFile(join(outDir, 'results.json'), `${JSON.stringify({
  budget: 2324,
  ecLevel: 'M',
  metric: 'SSIMULACRA2 (higher is better), Butteraugli 3-norm (lower is better)',
  codecs: CODECS,
  images,
}, null, 2)}\n`);
console.log(`wrote ${images.length} images to ${outDir}`);
