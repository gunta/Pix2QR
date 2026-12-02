// Builds the landing page assets in lp/assets/<id>/.
//
//   node scripts/lp-assets.mjs --src <dir of <id>.png originals>   display.avif + ref.png
//   node scripts/lp-assets.mjs [--sdk <module>] [--url-base <url>] [--scale <px per module>] [--effort fast|balanced|max]
//                                                                   qr.png, qr-url.png,
//                                                                   decoded.avif, meta.json
//
// The first step needs FFmpeg and avifenc; the originals stay outside the repository.
// The second step reads the committed ref.png files, so it runs without the originals.
// It needs FFmpeg and the Pix2QR SDK (default: ../sdk/dist/index.js). Without the SDK
// it keeps the files already there and gives any case without meta.json a placeholder.
// --placeholder marks meta.json as not made by the release engine (a stand-in encoder).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { crc32, deflateSync } from 'node:zlib';

const run = promisify(execFile);
const web = fileURLToPath(new URL('../', import.meta.url));
const assetsDir = join(web, 'lp/assets');
const DISPLAY_EDGE = 768;
const REF_EDGE = 384;
const QUIET_ZONE = 4;
const EC_LEVEL = 'M';

const { values: options } = parseArgs({
  options: {
    src: { type: 'string' },
    sdk: { type: 'string', default: fileURLToPath(new URL('../../sdk/dist/index.js', import.meta.url)) },
    'url-base': { type: 'string', default: 'https://gunta.github.io/Pix2QR/' },
    scale: { type: 'string', default: '4' },
    // The showcase uses the slowest, best search.
    effort: { type: 'string', default: 'max' },
    // Marks the output as not made by the release engine, e.g. a stand-in encoder.
    placeholder: { type: 'boolean', default: false },
  },
});

function scaleFilter(edge) {
  return `scale='if(gte(iw,ih),${edge},-2)':'if(gte(iw,ih),-2,${edge})'`
    + ':flags=lanczos+accurate_rnd+full_chroma_int';
}

async function resize(input, output, edge) {
  await run('ffmpeg', ['-v', 'error', '-y', '-i', input, '-vf', scaleFilter(edge),
    '-pix_fmt', 'rgb24', output]);
}

async function readRgba(png) {
  const header = await readFile(png);
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', png, '-f', 'rawvideo',
    '-pix_fmt', 'rgba', '-'], { encoding: 'buffer', maxBuffer: 64 << 20 });
  return { data: new Uint8Array(stdout), width, height };
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** 1-bit grayscale PNG with a 4-module quiet zone, each module scale x scale pixels. */
function qrPng({ size, modules }, scale) {
  const side = (size + 2 * QUIET_ZONE) * scale;
  const stride = Math.ceil(side / 8);
  const raw = Buffer.alloc((stride + 1) * side);
  for (let y = 0; y < side; y++) {
    const row = y * (stride + 1);
    const my = Math.floor(y / scale) - QUIET_ZONE;
    for (let x = 0; x < side; x++) {
      const mx = Math.floor(x / scale) - QUIET_ZONE;
      const dark = mx >= 0 && my >= 0 && mx < size && my < size && modules[my * size + mx] === 1;
      // Bit 1 is white in a 1-bit grayscale PNG.
      if (!dark) raw[row + 1 + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 1; // bit depth
  ihdr[9] = 0; // grayscale
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function hasCommand(command, args) {
  try {
    await run(command, args);
    return true;
  } catch {
    return false;
  }
}

async function caseIds() {
  const entries = await readdir(assetsDir, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
}

async function prepareOriginals(src) {
  const originals = (await readdir(src)).filter(name => name.endsWith('.png')).sort();
  if (!originals.length) throw new Error(`No .png originals in ${src}`);
  const avifenc = await hasCommand('avifenc', ['--version']);
  if (!avifenc) console.warn('avifenc not found: skipping display.avif');
  for (const name of originals) {
    const id = basename(name, '.png');
    const out = join(assetsDir, id);
    await mkdir(out, { recursive: true });
    await resize(join(src, name), join(out, 'ref.png'), REF_EDGE);
    if (avifenc) {
      const display = join(out, 'display.png');
      await resize(join(src, name), display, DISPLAY_EDGE);
      await run('avifenc', ['-q', '55', '-s', '4', '-j', 'all', '--ignore-exif', '--ignore-xmp',
        '--ignore-icc', display, join(out, 'display.avif')]);
      await rm(display);
    }
    console.log(`${id}: ref.png${avifenc ? ', display.avif' : ''}`);
  }
}

async function encodeCases(sdkPath) {
  const ids = (await caseIds()).filter(id => existsSync(join(assetsDir, id, 'ref.png')));
  if (!existsSync(sdkPath)) {
    console.warn(`Pix2QR SDK not found at ${sdkPath}: skipping the QR step.`);
    for (const id of ids) {
      const meta = join(assetsDir, id, 'meta.json');
      if (existsSync(meta)) continue;
      await writeFile(meta, `${JSON.stringify({ placeholder: true }, null, 2)}\n`);
      console.warn(`${id}: wrote a placeholder meta.json`);
    }
    return;
  }

  const { encode, init } = await import(pathToFileURL(sdkPath).href);
  await init();
  const scale = Number(options.scale);
  for (const id of ids) {
    const dir = join(assetsDir, id);
    const rgba = await readRgba(join(dir, 'ref.png'));
    const binary = await encode(rgba, { ecLevel: EC_LEVEL, effort: options.effort });
    const url = await encode(rgba, { ecLevel: EC_LEVEL, effort: options.effort, url: options['url-base'] });
    const { image, qr } = binary;
    const meta = {
      ...(options.placeholder ? { placeholder: true } : {}),
      bytes: image.bytes.length,
      width: image.width,
      height: image.height,
      chroma: image.chroma,
      score: Math.round(image.score * 100) / 100,
      qrVersion: qr.version,
      ecLevel: qr.ecLevel,
    };
    await Promise.all([
      writeFile(join(dir, 'qr.png'), qrPng(qr, scale)),
      writeFile(join(dir, 'qr-url.png'), qrPng(url.qr, scale)),
      writeFile(join(dir, 'decoded.avif'), binary.avif),
      writeFile(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`),
    ]);
    console.log(`${id}: ${meta.bytes} B, ${meta.width}x${meta.height} ${meta.chroma}, `
      + `SSIMULACRA2 ${meta.score}, QR v${meta.qrVersion}-${meta.ecLevel}, URL QR v${url.qr.version}`);
  }
}

/** The page loads everything under lp/ except ref.png, the encoder input. */
async function reportWeight() {
  let served = 0;
  let committed = 0;
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      const { size } = await stat(path);
      committed += size;
      if (entry.name !== 'ref.png') served += size;
    }
  }
  await walk(join(web, 'lp'));
  const kb = bytes => `${(bytes / 1024).toFixed(0)} KiB`;
  console.log(`lp/: ${kb(served)} served and precached, ${kb(committed)} committed`);
}

if (options.src) await prepareOriginals(options.src);
await encodeCases(options.sdk);
await reportWeight();
