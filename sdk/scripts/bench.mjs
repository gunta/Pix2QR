// Encode the committed fixtures at each effort with the built SDK and print
// time, SSIMULACRA2 and what the search chose. Run `npm run build` first.
// Usage: node scripts/bench.mjs [effort,...] [ecLevel] [fixture-name-substring]
import { readdir, readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { decode, encode, init } from '../dist/index.js';

const fixtures = new URL('../tests/fixtures/', import.meta.url);
const [efforts = 'fast,balanced,max', ecLevel = 'M', filter = ''] = process.argv.slice(2);

await init();
const rows = [];
for (const name of (await readdir(fixtures)).filter(name => name.includes(filter)).sort()) {
  const [, width, height] = name.match(/\.(\d+)x(\d+)\.rgba\.gz$/).map(Number);
  const data = gunzipSync(await readFile(new URL(name, fixtures)));
  for (const effort of efforts.split(',')) {
    const start = performance.now();
    const { payload, image } = await encode({ data, width, height }, { effort, ecLevel });
    const ms = performance.now() - start;
    const decoded = await decode(payload);
    rows.push({
      fixture: name.split('.')[0], effort, ms: Math.round(ms), score: Number(image.score.toFixed(2)),
      size: `${image.width}x${image.height}`, chroma: image.chroma, q: image.quantizer,
      payload: payload.length, avif: decoded.image.file.length,
    });
    console.log(JSON.stringify(rows.at(-1)));
  }
}
console.table(rows);
