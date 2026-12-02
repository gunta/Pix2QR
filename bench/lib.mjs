// Shared helpers: every codec is scored the same way. The reference is the
// source scaled (Lanczos) to a 384 px long edge, the app's working size. Each
// decoded image is scaled back up to the reference size (Lanczos) and scored
// with SSIMULACRA2 (higher is better) and Butteraugli 3-norm (lower is better).
import { execFile } from 'node:child_process';
import { cpus } from 'node:os';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const REF_EDGE = 384;

let active = 0;
const waiting = [];
const LIMIT = Math.max(2, cpus().length - 1);

/** Run a command with bounded concurrency across the whole process. */
export async function sh(cmd, args) {
  if (active >= LIMIT) await new Promise(resolve => waiting.push(resolve));
  active++;
  try {
    return await exec(cmd, args, { maxBuffer: 1 << 26 });
  } finally {
    active--;
    waiting.shift()?.();
  }
}

export async function scale(src, dst, width, height, filter = 'lanczos') {
  await sh('ffmpeg', ['-v', 'error', '-y', '-i', src, '-vf',
    `scale=${width}:${height}:flags=${filter}+accurate_rnd+full_chroma_int`, '-pix_fmt', 'rgb24', dst]);
}

export async function dims(file) {
  const { stdout } = await sh('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]);
  const [width, height] = stdout.trim().split(',').map(Number);
  return { width, height };
}

export async function toRgba(png) {
  const { width, height } = await dims(png);
  const { stdout } = await exec('ffmpeg', ['-v', 'error', '-i', png, '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'],
    { encoding: 'buffer', maxBuffer: 1 << 26 });
  return { data: new Uint8Array(stdout), width, height };
}

/** Scale a source image to the reference size. Returns the reference dimensions. */
export async function makeReference(src, ref) {
  const source = await dims(src);
  const k = REF_EDGE / Math.max(source.width, source.height);
  const size = { width: Math.round(source.width * k), height: Math.round(source.height * k) };
  await scale(src, ref, size.width, size.height);
  return size;
}

/** Score a decoded PNG against the reference. */
export async function score(ref, refSize, decodedPng, upscaled) {
  await scale(decodedPng, upscaled, refSize.width, refSize.height);
  const { stdout } = await sh('ssimulacra2', [ref, upscaled]);
  const ssim2 = Number(stdout.trim());
  let butteraugli = null;
  try {
    const result = await sh('butteraugli_main', [ref, upscaled, '--pnorm', '3']);
    const match = result.stdout.match(/3-norm:\s*([\d.]+)/);
    butteraugli = match ? Number(match[1]) : null;
  } catch {
    // butteraugli_main is optional.
  }
  return { ssim2, butteraugli };
}
