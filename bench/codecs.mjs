// Best-case WebP and JPEG XL at the same byte budget, for comparison with
// Pix2QR. For each image and codec this searches every long edge on the ladder,
// bisects the quality setting for the best encode that fits, scores each fit,
// and keeps the best. The search is generous on purpose: these are the most
// favourable numbers each codec can reach with its reference CLI encoder.
// Usage: node bench/codecs.mjs <out-dir> <budget-bytes> <image.png ...>
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { REF_EDGE, makeReference, scale, score, sh } from './lib.mjs';

const [outDir, budgetArg, ...images] = process.argv.slice(2);
const BUDGET = Number(budgetArg);
const EDGES = [96, 112, 128, 144, 160, 176, 192, 208, 224, 256, 288, 320, 352, 384];

// stored(): bytes a QV IMAGE section would carry. WebP's 20-byte RIFF and VP8
// chunk headers are reconstructible, so they are not counted. JXL is a bare
// codestream already.
const CODECS = {
  webp: {
    ext: 'webp', lo: 0, hi: 100, integer: true, higherIsSmaller: false,
    encode: (src, dst, q) => ['cwebp', ['-q', String(q), '-m', '6', '-af', '-sharp_yuv',
      '-metadata', 'none', '-quiet', src, '-o', dst]],
    decode: (src, dst) => ['dwebp', [src, '-o', dst, '-quiet']],
    stored: bytes => bytes.length - 20,
  },
  'jxl-vardct': {
    ext: 'jxl', lo: 0.5, hi: 25, integer: false, higherIsSmaller: true,
    encode: (src, dst, d) => ['cjxl', [src, dst, '-d', d.toFixed(3), '-e', '9', '--container=0',
      '-x', 'strip=exif', '-x', 'strip=xmp', '-x', 'strip=jumbf', '--quiet']],
    decode: (src, dst) => ['djxl', [src, dst, '--quiet']],
    stored: bytes => bytes.length,
  },
  'jxl-modular': {
    ext: 'jxl', lo: 0.5, hi: 25, integer: false, higherIsSmaller: true,
    encode: (src, dst, d) => ['cjxl', [src, dst, '-d', d.toFixed(3), '-e', '9', '-m', '1',
      '--container=0', '-x', 'strip=exif', '-x', 'strip=xmp', '-x', 'strip=jumbf', '--quiet']],
    decode: (src, dst) => ['djxl', [src, dst, '--quiet']],
    stored: bytes => bytes.length,
  },
};

async function fit(codec, src, work, tag) {
  let lo = codec.lo, hi = codec.hi, best = null;
  const attempt = async q => {
    const file = join(work, `${tag}-${q}.${codec.ext}`);
    const [cmd, args] = codec.encode(src, file, q);
    await sh(cmd, args);
    const bytes = await readFile(file);
    return { q, file, bytes: bytes.length, stored: codec.stored(bytes) };
  };
  for (let i = 0; i < (codec.integer ? 8 : 12); i++) {
    if (codec.integer ? hi - lo <= 0 : hi - lo <= 0.02) break;
    const mid = codec.integer ? Math.ceil((lo + hi) / 2) : (lo + hi) / 2;
    const result = await attempt(mid);
    const fits = result.stored <= BUDGET;
    if (codec.higherIsSmaller) {
      if (fits) { best = result; hi = mid; } else lo = mid;
    } else if (fits) { best = result; lo = mid; } else hi = mid - 1;
  }
  if (!best) {
    const result = await attempt(codec.higherIsSmaller ? codec.hi : codec.lo);
    if (result.stored <= BUDGET) best = result;
  }
  return best;
}

async function bench(image, name) {
  const codec = CODECS[name];
  const id = basename(image, '.png');
  const dir = join(outDir, id);
  await mkdir(dir, { recursive: true });
  const work = await mkdtemp(join(tmpdir(), 'p2q-bench-'));
  try {
    const ref = join(work, 'ref.png');
    const refSize = await makeReference(image, ref);
    const ladder = await Promise.all(EDGES.map(async edge => {
      const k = edge / REF_EDGE;
      const width = Math.max(1, Math.round(refSize.width * k));
      const height = Math.max(1, Math.round(refSize.height * k));
      const src = join(work, `src-${edge}.png`);
      await scale(ref, src, width, height);
      const best = await fit(codec, src, work, `${name}-${edge}`);
      if (!best) return null;
      const decoded = join(work, `${name}-${edge}.dec.png`);
      const [cmd, args] = codec.decode(best.file, decoded);
      await sh(cmd, args);
      const metrics = await score(ref, refSize, decoded, join(work, `${name}-${edge}.up.png`));
      return { edge, width, height, q: best.q, bytes: best.stored, file: best.file, decoded, ...metrics };
    }));
    const fits = ladder.filter(Boolean);
    if (!fits.length) return { id, codec: name, failed: 'no fit' };
    const best = fits.reduce((a, b) => (b.ssim2 > a.ssim2 ? b : a));
    await copyFile(best.file, join(dir, `${name}.${codec.ext}`));
    await copyFile(best.decoded, join(dir, `${name}.dec.png`));
    const { file, decoded, ...row } = best;
    return { id, codec: name, ...row };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

const rows = await Promise.all(images.flatMap(image => Object.keys(CODECS).map(name => bench(image, name))));
for (const row of rows) console.log(JSON.stringify(row));
await writeFile(join(outDir, 'codecs.json'), JSON.stringify(rows, null, 2));
