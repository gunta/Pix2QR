/**
 * Pure SVG-Only (+ Gradients + SVG Filters + Optional Real <text>/Icons/Routes)
 * Encoder, Micro-Minimizer, and Decoder for Pix2QR-G QV IMAGE Format 6.
 *
 * Wire format (QV section 0x03, image format byte = 6):
 *   byte 0: flags
 *     bit 0 (0x01): 1 = raw-DEFLATE compressed, 0 = raw UTF-8
 *     bit 1 (0x02): 1 = xmlns="http://www.w3.org/2000/svg" omitted (restored on decode)
 *     bits 2..7: reserved (must be 0)
 *   bytes 1..: minified UTF-8 SVG or raw-DEFLATE stream (inflated cap 256 KiB)
 */

import { CoreError, PxStatus } from './engine.js';
import {
  deflateRawAsync, ICON_STYLE, inflateRawAsync, type OverlayLayout, type Rgb, SECTION_IMAGE,
} from './overlay.js';
import { OVERLAY_FAMILIES } from './overlay-fonts.js';
import { ICON_NAMES, ICON_SVG } from './overlay-icons.js';

export const SVG_FORMAT = 6;
const MAX_INFLATED_SVG_BYTES = 256 * 1024;
const HEX = '0123456789abcdef';

export type SvgMode = 'auto' | 'trace' | 'primitives';

export interface SvgPackOptions {
  /** Omit xmlns="http://www.w3.org/2000/svg" on the wire and restore on decode. Default true. */
  stripXmlns?: boolean;
  /** 'auto' keeps whichever of raw UTF-8 or raw DEFLATE is smaller. Default 'auto'. */
  deflate?: boolean | 'auto';
  /** Optional custom raw-DEFLATE compressor (e.g., Zopfli in offline Node tooling). */
  deflateRaw?: (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>;
}

export interface PackedSvg {
  bytes: Uint8Array<ArrayBuffer>;
  minifiedSvg: string;
  compressed: boolean;
  strippedXmlns: boolean;
}

export interface DecodedSvg {
  file: Uint8Array<ArrayBuffer>;
  svg: string;
  width?: number;
  height?: number;
}

export interface SvgFitOptions {
  /** Maximum image payload bytes (excluding the 7-byte QV IMAGE header). */
  maxImageBytes: number;
  /** 'auto' (default) picks the best of region-tracing and blurred-primitives. */
  mode?: SvgMode;
  /** 'fast' | 'balanced' | 'max' | 'exhaustive'. Default 'balanced'. */
  effort?: 'fast' | 'balanced' | 'max' | 'exhaustive';
  /** Optional real <text>, icons, and routes embedded directly inside the standalone <svg>. */
  overlay?: OverlayLayout;
  /** Optional custom raw-DEFLATE compressor (e.g., Zopfli). */
  deflateRaw?: (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>;
  signal?: AbortSignal;
}

export interface SvgFitResult {
  bytes: Uint8Array<ArrayBuffer>;
  svg: string;
  width: number;
  height: number;
  /** Number of emitted vector paths/shapes (stored in EncodedImage.quantizer). */
  shapeCount: number;
  /** Negative perceptual MSE proxy (higher is better, scaled for readability). */
  score: number;
  method: 'trace' | 'primitives';
}

// --- Precomputed sRGB <-> linearRGB LUTs (IEC 61966-2-1) ---
const SRGB2LIN_U8 = new Float32Array(256);
const SRGB2LIN_4B = new Float32Array(16);
const LIN2SRGB_LUT = new Uint8Array(4097);
for (let i = 0; i < 256; i++) {
  const x = i / 255;
  SRGB2LIN_U8[i] = x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}
for (let i = 0; i < 16; i++) SRGB2LIN_4B[i] = SRGB2LIN_U8[i * 17];
for (let i = 0; i <= 4096; i++) {
  const x = i / 4096;
  const y = x <= 0.0031308 ? 12.92 * x : 1.055 * (x ** (1 / 2.4)) - 0.055;
  LIN2SRGB_LUT[i] = Math.max(0, Math.min(255, Math.round(y * 255)));
}

const linToSrgbF = (x: number): number =>
  x <= 0 ? 0 : x >= 1 ? 1 : LIN2SRGB_LUT[(x * 4096 + 0.5) | 0] / 255;
const to4b = (x: number): number =>
  x <= 0 ? 0 : x >= 1 ? 15 : Math.max(0, Math.min(15, Math.round(x * 15)));
const hex3 = (r4: number, g4: number, b4: number): string => `#${HEX[r4]}${HEX[g4]}${HEX[b4]}`;
const hex4 = (r4: number, g4: number, b4: number, a4: number): string =>
  a4 >= 15 ? hex3(r4, g4, b4) : `#${HEX[r4]}${HEX[g4]}${HEX[b4]}${HEX[a4]}`;
const rgbToHex3 = (r: number, g: number, b: number): string =>
  hex3(to4b(r / 255), to4b(g / 255), to4b(b / 255));

function fmtNum(n: number): string {
  if (Number.isInteger(n)) return String(n);
  let s = n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  if (s.startsWith('0.')) s = s.slice(1);
  if (s.startsWith('-0.')) s = `-${s.slice(2)}`;
  return s === '-0' ? '0' : s;
}

function joinDelta(nums: number[]): string {
  let out = '';
  for (let i = 0; i < nums.length; i++) {
    const s = fmtNum(nums[i]);
    if (i > 0 && s[0] !== '-') out += ' ';
    out += s;
  }
  return out;
}

function escXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function makeRng(seed = 0x2f6e2b1): () => number {
  let s = (seed | 0) || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/** Pix2QR-G SVG Micro-Minimizer (pure string pass, works everywhere). */
export function minifySvg(svgStr: string, { stripXmlns = false }: { stripXmlns?: boolean } = {}): string {
  let s = svgStr
    .replace(/<\?xml[^>]*\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .trim()
    .replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3\b/g, '#$1$2$3')
    .replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3([0-9a-fA-F])\4\b/g, '#$1$2$3$4')
    .replace(/="0(\.\d+)"/g, '="$1"')
    .replace(/="-0(\.\d+)"/g, '="-$1"')
    .replace(/(<path\b(?![^>]*stroke)[^>]*\bd="[^"]*?)[zZ](")/g, '$1$2')
    .replace(/\bd="([^"]+)"/g, (_, d: string) => `d="${d.replace(/ -/g, '-').replace(/([a-zA-Z]) /g, '$1')}"`);
  if (stripXmlns) s = s.replace(/\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, '');
  return s;
}

/** Pack an SVG string into QV IMAGE Format 6 bytes: [flag] + (deflateRaw | utf8). */
export async function packSvgFormat6(svgStr: string, options: SvgPackOptions = {}): Promise<PackedSvg> {
  const { stripXmlns = true, deflate = 'auto', deflateRaw } = options;
  const minifiedSvg = minifySvg(svgStr, { stripXmlns });
  const raw = new TextEncoder().encode(minifiedSvg);
  let body: Uint8Array = raw;
  let compressed = false;
  if (deflate === true || (deflate === 'auto' && (deflateRaw || typeof CompressionStream !== 'undefined'))) {
    const comp = deflateRaw ? await deflateRaw(raw) : await deflateRawAsync(raw);
    if (deflate === true || comp.byteLength < raw.byteLength) {
      body = comp;
      compressed = true;
    }
  }
  const flag = (compressed ? 1 : 0) | (stripXmlns ? 2 : 0);
  const bytes = new Uint8Array(new ArrayBuffer(1 + body.byteLength));
  bytes[0] = flag;
  bytes.set(body, 1);
  return { bytes, minifiedSvg, compressed, strippedXmlns: stripXmlns };
}

function parseSvgDimensions(svg: string): { width?: number; height?: number } {
  const vb = svg.match(/viewBox=["']?\s*[-\d.]+\s+[-\d.]+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/i);
  if (vb) {
    const w = Math.round(Number(vb[1]));
    const h = Math.round(Number(vb[2]));
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  const wm = svg.match(/<svg\b[^>]*\bwidth=["']?(\d+(?:\.\d+)?)/i);
  const hm = svg.match(/<svg\b[^>]*\bheight=["']?(\d+(?:\.\d+)?)/i);
  if (wm && hm) {
    const w = Math.round(Number(wm[1]));
    const h = Math.round(Number(hm[1]));
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  return {};
}

/** Decode QV IMAGE Format 6 stored bytes into a standalone UTF-8 image/svg+xml document. */
export async function decodeSvgFormat6(stored: Uint8Array): Promise<DecodedSvg> {
  if (stored.length < 2 || (stored[0] & ~3) !== 0) {
    throw new CoreError(PxStatus.Malformed, 'decodeSvg');
  }
  const flag = stored[0];
  const body = stored.subarray(1);
  const raw = (flag & 1) !== 0 ? await inflateRawAsync(body, MAX_INFLATED_SVG_BYTES) : body;
  let svg = new TextDecoder().decode(raw);
  const trimmed = svg.trimStart();
  if (!trimmed.startsWith('<svg')) {
    throw new CoreError(PxStatus.Malformed, 'decodeSvg');
  }
  if ((flag & 2) !== 0 && !trimmed.slice(0, trimmed.indexOf('>') + 1).includes('xmlns=')) {
    svg = svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  const encoded = new TextEncoder().encode(svg);
  const file = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  file.set(encoded);
  return { file, svg, ...parseSvgDimensions(svg) };
}

/** Build a minimal QV v2 payload containing one IMAGE section (format 6). */
export function buildQvImagePayload(format: number, imageBytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const sectionLen = 1 + imageBytes.byteLength;
  if (sectionLen > 0xffff) throw new CoreError(PxStatus.TooLarge, 'buildQvImagePayload');
  const out = new Uint8Array(new ArrayBuffer(7 + imageBytes.byteLength));
  out[0] = 0x51; // 'Q'
  out[1] = 0x56; // 'V'
  out[2] = 2;    // version 2
  out[3] = SECTION_IMAGE;
  out[4] = sectionLen & 0xff;
  out[5] = (sectionLen >> 8) & 0xff;
  out[6] = format;
  out.set(imageBytes, 7);
  return out;
}

// --- Image downscaling and perceptual error ---

function downscaleRgb(
  rgba: { data: Uint8Array | Uint8ClampedArray; width: number; height: number },
  dstW: number,
  dstH: number,
): Float32Array {
  const { data, width: sw, height: sh } = rgba;
  const out = new Float32Array(dstW * dstH * 3);
  const sx = sw / dstW;
  const sy = sh / dstH;
  for (let y = 0; y < dstH; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(sh, Math.ceil((y + 1) * sy)));
    for (let x = 0; x < dstW; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(sw, Math.ceil((x + 1) * sx)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * sw + xx) * 4;
          const a = data[i + 3] / 255;
          r += data[i] * a + 255 * (1 - a);
          g += data[i + 1] * a + 255 * (1 - a);
          b += data[i + 2] * a + 255 * (1 - a);
          n++;
        }
      }
      const o = (y * dstW + x) * 3;
      const inv = 1 / (255 * n);
      out[o] = r * inv;
      out[o + 1] = g * inv;
      out[o + 2] = b * inv;
    }
  }
  return out;
}

function pixelErr(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  const dY = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
  const dCb = -0.1146 * dr - 0.3854 * dg + 0.5 * db;
  const dCr = 0.5 * dr - 0.4542 * dg - 0.0458 * db;
  return dY * dY + 0.4 * dCb * dCb + 0.5 * dCr * dCr;
}

// --- Background Gradient Fitter (shared by Method A & Method B) ---

interface FittedBackground {
  mode: 0 | 1 | 2;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stops: [number[], number[], number[]];
  mse: number;
  bgSrgb: Float32Array;
}

function solve3Stop(tVals: Float32Array, target: Float32Array, indices: Int32Array | null, count: number): [number[], number[], number[]] {
  const A = [[1e-4, 0, 0], [0, 1e-4, 0], [0, 0, 1e-4]];
  const B = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let k = 0; k < count; k++) {
    const i = indices ? indices[k] : k;
    const rawT = tVals[i];
    const t = rawT < 0 ? 0 : rawT > 1 ? 1 : rawT;
    const b0 = t < 0.5 ? 1 - 2 * t : 0;
    const b1 = t < 0.5 ? 2 * t : 2 - 2 * t;
    const b2 = t > 0.5 ? 2 * t - 1 : 0;
    const b = [b0, b1, b2];
    const o = i * 3;
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) A[r][c] += b[r] * b[c];
      B[r][0] += b[r] * target[o];
      B[r][1] += b[r] * target[o + 1];
      B[r][2] += b[r] * target[o + 2];
    }
  }
  for (let col = 0; col < 3; col++) {
    const piv = A[col][col];
    for (let j = col; j < 3; j++) A[col][j] /= piv;
    for (let ch = 0; ch < 3; ch++) B[col][ch] /= piv;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = A[r][col];
      for (let j = col; j < 3; j++) A[r][j] -= f * A[col][j];
      for (let ch = 0; ch < 3; ch++) B[r][ch] -= f * B[col][ch];
    }
  }
  return [B[0].map(to4b), B[1].map(to4b), B[2].map(to4b)];
}

function evalBg(
  tVals: Float32Array,
  stops4: [number[], number[], number[]],
  target: Float32Array,
  indices: Int32Array | null,
  count: number,
  dst: Float32Array | null = null,
): number {
  const cf = stops4.map(s => s.map(v => (v * 17) / 255));
  let err = 0;
  for (let k = 0; k < count; k++) {
    const i = indices ? indices[k] : k;
    const rawT = tVals[i];
    const t = rawT < 0 ? 0 : rawT > 1 ? 1 : rawT;
    let r: number, g: number, b: number;
    if (t < 0.5) {
      const u = t * 2;
      r = cf[0][0] * (1 - u) + cf[1][0] * u;
      g = cf[0][1] * (1 - u) + cf[1][1] * u;
      b = cf[0][2] * (1 - u) + cf[1][2] * u;
    } else {
      const u = (t - 0.5) * 2;
      r = cf[1][0] * (1 - u) + cf[2][0] * u;
      g = cf[1][1] * (1 - u) + cf[2][1] * u;
      b = cf[1][2] * (1 - u) + cf[2][2] * u;
    }
    const o = i * 3;
    if (dst) {
      dst[o] = r;
      dst[o + 1] = g;
      dst[o + 2] = b;
    }
    err += pixelErr(r, g, b, target[o], target[o + 1], target[o + 2]);
  }
  return err / Math.max(1, count);
}

function fitBackground(
  target: Float32Array,
  W: number,
  H: number,
  maskIndices: Int32Array | null = null,
  linearGainThreshold = 0.95,
): FittedBackground {
  const N = W * H;
  const count = maskIndices ? maskIndices.length : N;
  const tVals = new Float32Array(N);
  let sr = 0, sg = 0, sb = 0;
  for (let k = 0; k < count; k++) {
    const i = maskIndices ? maskIndices[k] : k;
    sr += target[i * 3];
    sg += target[i * 3 + 1];
    sb += target[i * 3 + 2];
  }
  const sc = [to4b(sr / Math.max(1, count)), to4b(sg / Math.max(1, count)), to4b(sb / Math.max(1, count))];
  const solidStops: [number[], number[], number[]] = [sc, sc, sc];
  const solidMse = evalBg(tVals, solidStops, target, maskIndices, count);
  let best: Omit<FittedBackground, 'bgSrgb'> = { mode: 0, x1: 0, y1: 0, x2: 0, y2: 0, stops: solidStops, mse: solidMse };

  if (solidMse > 0.002 && count >= 32) {
    const dirs: Array<[number, number, number, number]> = [[0, 0, 0, 1], [0, 0, 1, 0], [0, 0, 1, 1], [1, 0, 0, 1]];
    for (const [x1, y1, x2, y2] of dirs) {
      const dx = x2 - x1;
      const dy = y2 - y1;
      const len2 = dx * dx + dy * dy;
      for (let y = 0; y < H; y++) {
        const ny = (y + 0.5) / H;
        for (let x = 0; x < W; x++) tVals[y * W + x] = (((x + 0.5) / W - x1) * dx + (ny - y1) * dy) / len2;
      }
      const stops = solve3Stop(tVals, target, maskIndices, count);
      const mse = evalBg(tVals, stops, target, maskIndices, count);
      if (mse < best.mse && (best.mode !== 0 || mse < solidMse * linearGainThreshold)) {
        best = { mode: 1, x1, y1, x2, y2, stops, mse };
      }
    }
    if (!maskIndices) {
      for (const [cx, cy, rad] of [[0.5, 0.5, 0.7], [0.5, 0.35, 0.8]] as Array<[number, number, number]>) {
        for (let y = 0; y < H; y++) {
          const ny = (y + 0.5) / H;
          for (let x = 0; x < W; x++) tVals[y * W + x] = Math.hypot((x + 0.5) / W - cx, ny - cy) / rad;
        }
        const stops = solve3Stop(tVals, target, null, N);
        const mse = evalBg(tVals, stops, target, null, N);
        if (mse < best.mse && (best.mode !== 0 || mse < solidMse * 0.93)) {
          best = { mode: 2, x1: cx, y1: cy, x2: rad, y2: 0, stops, mse };
        }
      }
    }
  }

  const bgSrgb = new Float32Array(N * 3);
  if (best.mode === 0) tVals.fill(0);
  else if (best.mode === 1) {
    const dx = best.x2 - best.x1;
    const dy = best.y2 - best.y1;
    const len2 = dx * dx + dy * dy;
    for (let y = 0; y < H; y++) {
      const ny = (y + 0.5) / H;
      for (let x = 0; x < W; x++) tVals[y * W + x] = (((x + 0.5) / W - best.x1) * dx + (ny - best.y1) * dy) / len2;
    }
  } else {
    for (let y = 0; y < H; y++) {
      const ny = (y + 0.5) / H;
      for (let x = 0; x < W; x++) tVals[y * W + x] = Math.hypot((x + 0.5) / W - best.x1, ny - best.y1) / best.x2;
    }
  }
  evalBg(tVals, best.stops, target, null, N, bgSrgb);
  return { ...best, bgSrgb };
}

function serializeBgDefs(bg: FittedBackground): { def: string; fill: string } {
  if (bg.mode === 0) {
    return { def: '', fill: hex3(bg.stops[0][0], bg.stops[0][1], bg.stops[0][2]) };
  }
  const c0 = hex3(bg.stops[0][0], bg.stops[0][1], bg.stops[0][2]);
  const c1 = hex3(bg.stops[1][0], bg.stops[1][1], bg.stops[1][2]);
  const c2 = hex3(bg.stops[2][0], bg.stops[2][1], bg.stops[2][2]);
  if (c0 === c1 && c1 === c2) return { def: '', fill: c0 };
  const mid = (c1 === c0 || c1 === c2) ? '' : `<stop offset=".5" stop-color="${c1}"/>`;
  if (bg.mode === 1) {
    const a: string[] = [];
    if (bg.x1 !== 0) a.push(`x1="${fmtNum(bg.x1)}"`);
    if (bg.y1 !== 0) a.push(`y1="${fmtNum(bg.y1)}"`);
    if (bg.x2 !== 1) a.push(`x2="${fmtNum(bg.x2)}"`);
    if (bg.y2 !== 0) a.push(`y2="${fmtNum(bg.y2)}"`);
    return {
      def: `<linearGradient id="g"${a.length ? ` ${a.join(' ')}` : ''}><stop stop-color="${c0}"/>${mid}<stop offset="1" stop-color="${c2}"/></linearGradient>`,
      fill: 'url(#g)',
    };
  }
  return {
    def: `<radialGradient id="g" cx="${fmtNum(bg.x1)}" cy="${fmtNum(bg.y1)}" r="${fmtNum(bg.x2)}"><stop stop-color="${c0}"/>${mid}<stop offset="1" stop-color="${c2}"/></radialGradient>`,
    fill: 'url(#g)',
  };
}

// --- Inline Standalone Overlay Serializer (real <text>, icons, routes inside Format 6 SVG) ---

function routePathD(pts: Array<[number, number]>, smooth: boolean): string {
  if (pts.length < 2) return '';
  if (!smooth || pts.length === 2) {
    return `M${fmtNum(pts[0][0])} ${fmtNum(pts[0][1])}${pts.slice(1).map(([x, y]) => `L${fmtNum(x)} ${fmtNum(y)}`).join('')}`;
  }
  let d = `M${fmtNum(pts[0][0])} ${fmtNum(pts[0][1])}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2;
    const my = (pts[i][1] + pts[i + 1][1]) / 2;
    d += `Q${fmtNum(pts[i][0])} ${fmtNum(pts[i][1])} ${fmtNum(mx)} ${fmtNum(my)}`;
  }
  const last = pts[pts.length - 1];
  return `${d}L${fmtNum(last[0])} ${fmtNum(last[1])}`;
}

function arrowHeadD(prev: [number, number], tip: [number, number], sw: number): string {
  const ang = Math.atan2(tip[1] - prev[1], tip[0] - prev[0]);
  const len = Math.max(sw * 2.2, 6);
  const spread = 0.55;
  const x1 = tip[0] - len * Math.cos(ang - spread);
  const y1 = tip[1] - len * Math.sin(ang - spread);
  const x2 = tip[0] - len * Math.cos(ang + spread);
  const y2 = tip[1] - len * Math.sin(ang + spread);
  return `M${fmtNum(x1)} ${fmtNum(y1)}L${fmtNum(tip[0])} ${fmtNum(tip[1])}L${fmtNum(x2)} ${fmtNum(y2)}Z`;
}

function serializeOverlayInline(
  overlay: OverlayLayout,
  W: number,
  H: number,
): { defs: string; style: string; body: string } {
  const runs = overlay.runs ?? [];
  const icons = overlay.icons ?? [];
  const routes = overlay.routes ?? [];
  const minDim = Math.min(W, H);
  const defs: string[] = [];
  const usedIcons = new Set<number>();
  for (const ic of icons) usedIcons.add(ic.iconId);
  for (const id of usedIcons) {
    const name = ICON_NAMES[id];
    const sym = name ? ICON_SVG[name] : undefined;
    if (sym) defs.push(`<symbol id="i${id}" viewBox="0 0 24 24">${sym}</symbol>`);
  }

  const usedFamilies = new Set<number>();
  for (const r of runs) usedFamilies.add(r.family ?? 0);
  const styleRules = ['text{dominant-baseline:central;text-anchor:middle;font-family:sans-serif}'];
  for (const fid of usedFamilies) {
    if (fid !== 0 && OVERLAY_FAMILIES[fid]) {
      styleRules.push(`.f${fid}{font-family:${OVERLAY_FAMILIES[fid]}}`);
    }
  }
  const style = runs.length ? `<style>${styleRules.join('')}</style>` : '';

  const parts: string[] = [];
  for (const rt of routes) {
    if (rt.pts.length < 2) continue;
    const pts: Array<[number, number]> = rt.pts.map(([px, py]) => [px * W, py * H]);
    const sw = Math.max(1.2, rt.width * minDim);
    const col = rgbToHex3(rt.rgb[0], rt.rgb[1], rt.rgb[2]);
    const d = routePathD(pts, rt.smooth ?? true);
    const dash = rt.dashed ? ` stroke-dasharray="${fmtNum(sw * 2)} ${fmtNum(sw * 1.4)}"` : '';
    if (rt.halo !== false) {
      parts.push(`<path d="${d}" fill="none" stroke="#fff" stroke-width="${fmtNum(sw * 1.9)}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`);
    }
    parts.push(`<path d="${d}" fill="none" stroke="${col}" stroke-width="${fmtNum(sw)}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`);
    if (rt.arrow !== false) {
      const head = arrowHeadD(pts[pts.length - 2], pts[pts.length - 1], sw);
      if (rt.halo !== false) parts.push(`<path d="${head}" fill="#fff" stroke="#fff" stroke-width="${fmtNum(sw * 0.7)}" stroke-linejoin="round"/>`);
      parts.push(`<path d="${head}" fill="${col}"/>`);
    }
  }

  for (const ic of icons) {
    const s = Math.max(4, ic.size * minDim);
    const x = ic.cx * W - s / 2;
    const y = ic.cy * H - s / 2;
    const col = rgbToHex3(ic.rgb[0], ic.rgb[1], ic.rgb[2]);
    const st = ic.style ?? ICON_STYLE.WHITE_BADGE;
    if (st === ICON_STYLE.WHITE_BADGE) {
      const p = s * 0.14;
      parts.push(`<rect x="${fmtNum(x)}" y="${fmtNum(y)}" width="${fmtNum(s)}" height="${fmtNum(s)}" rx="${fmtNum(s * 0.18)}" fill="#fff" stroke="#333" stroke-width="${fmtNum(Math.max(0.8, s * 0.04))}"/>`);
      parts.push(`<use href="#i${ic.iconId}" x="${fmtNum(x + p)}" y="${fmtNum(y + p)}" width="${fmtNum(s - 2 * p)}" height="${fmtNum(s - 2 * p)}" color="${col}"/>`);
    } else if (st === ICON_STYLE.COLOR_BADGE) {
      const p = s * 0.14;
      parts.push(`<rect x="${fmtNum(x)}" y="${fmtNum(y)}" width="${fmtNum(s)}" height="${fmtNum(s)}" rx="${fmtNum(s * 0.18)}" fill="${col}"/>`);
      parts.push(`<use href="#i${ic.iconId}" x="${fmtNum(x + p)}" y="${fmtNum(y + p)}" width="${fmtNum(s - 2 * p)}" height="${fmtNum(s - 2 * p)}" color="#fff"/>`);
    } else {
      parts.push(`<use href="#i${ic.iconId}" x="${fmtNum(x)}" y="${fmtNum(y)}" width="${fmtNum(s)}" height="${fmtNum(s)}" color="${col}"/>`);
    }
  }

  for (const r of runs) {
    const bx = r.box[0] * W;
    const by = r.box[1] * H;
    const bw = Math.max(2, r.box[2] * W);
    const bh = Math.max(2, r.box[3] * H);
    const cx = bx + bw / 2;
    const cy = by + bh / 2;
    const col = rgbToHex3(r.rgb[0], r.rgb[1], r.rgb[2]);
    const wt = r.weight !== undefined ? (r.weight >= 100 ? r.weight : 200 + r.weight * 100) : 700;
    const vertical = Boolean(r.vertical);
    const fs = vertical ? bw * 0.88 : bh * 0.88;
    const attrs = [
      `x="${fmtNum(cx)}"`,
      `y="${fmtNum(cy)}"`,
      `font-size="${fmtNum(fs)}"`,
      `fill="${col}"`,
    ];
    if (wt !== 400) attrs.push(`font-weight="${wt}"`);
    if (r.family && r.family !== 0) attrs.push(`class="f${r.family}"`);
    if (vertical) {
      attrs.push('writing-mode="tb"');
      attrs.push(`textLength="${fmtNum(bh)}"`, `lengthAdjust="${r.spacing ? 'spacing' : 'spacingAndGlyphs'}"`);
    } else {
      attrs.push(`textLength="${fmtNum(bw)}"`, `lengthAdjust="${r.spacing ? 'spacing' : 'spacingAndGlyphs'}"`);
    }
    parts.push(`<text ${attrs.join(' ')}>${escXml(r.text)}</text>`);
  }

  return { defs: defs.join(''), style, body: parts.join('') };
}

// --- Method B: Pure-TS CIE Lab K-Means Vector Region Tracer ---

function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const rl = SRGB2LIN_U8[Math.max(0, Math.min(255, Math.round(r * 255)))];
  const gl = SRGB2LIN_U8[Math.max(0, Math.min(255, Math.round(g * 255)))];
  const bl = SRGB2LIN_U8[Math.max(0, Math.min(255, Math.round(b * 255)))];
  let x = (rl * 0.4124564 + gl * 0.3575761 + bl * 0.1804375) / 0.95047;
  let y = rl * 0.2126729 + gl * 0.7151522 + bl * 0.072175;
  let z = (rl * 0.0193339 + gl * 0.119192 + bl * 0.9503041) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  x = f(x);
  y = f(y);
  z = f(z);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

function median3x3Rgb(src: Float32Array, W: number, H: number): Float32Array {
  const out = new Float32Array(src.length);
  const win = new Float32Array(9);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      for (let ch = 0; ch < 3; ch++) {
        let k = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy < 0 ? 0 : y + dy >= H ? H - 1 : y + dy;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx < 0 ? 0 : x + dx >= W ? W - 1 : x + dx;
            win[k++] = src[(yy * W + xx) * 3 + ch];
          }
        }
        win.sort();
        out[(y * W + x) * 3 + ch] = win[4];
      }
    }
  }
  return out;
}

function kMeansLab(lab: Float32Array, palLab: Float32Array, N: number, K: number): Uint8Array {
  const rng = makeRng(42);
  const centers = new Float32Array(K * 3);
  const first = Math.floor(rng() * N);
  centers[0] = palLab[first * 3];
  centers[1] = palLab[first * 3 + 1];
  centers[2] = palLab[first * 3 + 2];

  const minDist = new Float32Array(N);
  minDist.fill(Infinity);
  for (let c = 1; c < K; c++) {
    const prevL = centers[(c - 1) * 3];
    const prevA = centers[(c - 1) * 3 + 1];
    const prevB = centers[(c - 1) * 3 + 2];
    let total = 0;
    for (let i = 0; i < N; i++) {
      const o = i * 3;
      const dl = palLab[o] - prevL;
      const da = palLab[o + 1] - prevA;
      const db = palLab[o + 2] - prevB;
      const d = dl * dl + da * da + db * db;
      if (d < minDist[i]) minDist[i] = d;
      total += minDist[i];
    }
    let pick = 0;
    if (total > 0) {
      let r = rng() * total;
      for (let i = 0; i < N; i++) {
        r -= minDist[i];
        if (r <= 0) {
          pick = i;
          break;
        }
      }
    }
    centers[c * 3] = palLab[pick * 3];
    centers[c * 3 + 1] = palLab[pick * 3 + 1];
    centers[c * 3 + 2] = palLab[pick * 3 + 2];
  }

  const assign = new Uint8Array(N);
  const sum = new Float32Array(K * 3);
  const cnt = new Int32Array(K);
  for (let iter = 0; iter < 18; iter++) {
    sum.fill(0);
    cnt.fill(0);
    let moved = 0;
    for (let i = 0; i < N; i++) {
      const o = i * 3;
      const l = palLab[o];
      const a = palLab[o + 1];
      const b = palLab[o + 2];
      let bestK = 0;
      let bestD = Infinity;
      for (let c = 0; c < K; c++) {
        const co = c * 3;
        const dl = l - centers[co];
        const da = a - centers[co + 1];
        const db = b - centers[co + 2];
        const d = dl * dl + da * da + db * db;
        if (d < bestD) {
          bestD = d;
          bestK = c;
        }
      }
      if (assign[i] !== bestK) {
        assign[i] = bestK;
        moved++;
      }
      const so = bestK * 3;
      sum[so] += l;
      sum[so + 1] += a;
      sum[so + 2] += b;
      cnt[bestK]++;
    }
    for (let c = 0; c < K; c++) {
      if (cnt[c] > 0) {
        centers[c * 3] = sum[c * 3] / cnt[c];
        centers[c * 3 + 1] = sum[c * 3 + 1] / cnt[c];
        centers[c * 3 + 2] = sum[c * 3 + 2] / cnt[c];
      }
    }
    if (moved < N * 0.002) break;
  }

  // Final assignment using un-medianed Lab pixels so crisp thin lines stay accurate
  for (let i = 0; i < N; i++) {
    const o = i * 3;
    const l = lab[o];
    const a = lab[o + 1];
    const b = lab[o + 2];
    let bestK = 0;
    let bestD = Infinity;
    for (let c = 0; c < K; c++) {
      const co = c * 3;
      const dl = l - centers[co];
      const da = a - centers[co + 1];
      const db = b - centers[co + 2];
      const d = dl * dl + da * da + db * db;
      if (d < bestD) {
        bestD = d;
        bestK = c;
      }
    }
    assign[i] = bestK;
  }
  return assign;
}

/** Extract closed pixel-grid boundary loops for a binary mask (handles holes cleanly via evenodd). */
function extractMaskLoops(mask: Uint8Array, W: number, H: number): Array<Array<[number, number]>> {
  // Directed unit boundary edges on integer grid (0..W, 0..H) with interior on the right.
  const outEdges = new Map<number, number[]>();
  const key = (x: number, y: number) => (y * (W + 1)) + x;
  const addEdge = (x0: number, y0: number, x1: number, y1: number) => {
    const k0 = key(x0, y0);
    const k1 = key(x1, y1);
    const list = outEdges.get(k0);
    if (list) list.push(k1);
    else outEdges.set(k0, [k1]);
  };

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!mask[y * W + x]) continue;
      if (y === 0 || !mask[(y - 1) * W + x]) addEdge(x, y, x + 1, y);
      if (x === W - 1 || !mask[y * W + x + 1]) addEdge(x + 1, y, x + 1, y + 1);
      if (y === H - 1 || !mask[(y + 1) * W + x]) addEdge(x + 1, y + 1, x, y + 1);
      if (x === 0 || !mask[y * W + x - 1]) addEdge(x, y + 1, x, y);
    }
  }

  const loops: Array<Array<[number, number]>> = [];
  const stride = W + 1;
  for (const [start, nexts] of outEdges) {
    while (nexts.length > 0) {
      const loop: Array<[number, number]> = [];
      let cur = start;
      let prevDx = 0;
      let prevDy = 0;
      for (;;) {
        const list = outEdges.get(cur);
        if (!list || list.length === 0) break;
        // Prefer turning right/straight consistently on saddle vertices
        let pickIdx = 0;
        if (list.length > 1 && (prevDx !== 0 || prevDy !== 0)) {
          const cx = cur % stride;
          const cy = (cur / stride) | 0;
          for (let j = 0; j < list.length; j++) {
            const nx = list[j] % stride;
            const ny = (list[j] / stride) | 0;
            // Right turn in screen coords (y down): cross = prevDx*dy - prevDy*dx > 0
            if (prevDx * (ny - cy) - prevDy * (nx - cx) > 0) {
              pickIdx = j;
              break;
            }
          }
        }
        const next = list.splice(pickIdx, 1)[0];
        const cx = cur % stride;
        const cy = (cur / stride) | 0;
        const nx = next % stride;
        const ny = (next / stride) | 0;
        const dx = nx - cx;
        const dy = ny - cy;
        if (loop.length === 0 || dx !== prevDx || dy !== prevDy) {
          loop.push([cx, cy]);
        }
        prevDx = dx;
        prevDy = dy;
        cur = next;
        if (cur === start) break;
      }
      if (loop.length >= 3) loops.push(loop);
    }
  }
  return loops;
}

function rdpSimplifyClosed(pts: Array<[number, number]>, eps: number): Array<[number, number]> {
  const n = pts.length;
  if (n <= 4) return pts;
  const eps2 = eps * eps;
  const keep = new Uint8Array(n);
  // Split at the two farthest vertices so closed polygons simplify cleanly without seams
  let i0 = 0;
  let i1 = Math.floor(n / 2);
  let bestD = -1;
  for (let i = 1; i < n; i++) {
    const dx = pts[i][0] - pts[0][0];
    const dy = pts[i][1] - pts[0][1];
    const d = dx * dx + dy * dy;
    if (d > bestD) {
      bestD = d;
      i1 = i;
    }
  }
  keep[i0] = 1;
  keep[i1] = 1;

  const simplifySpan = (a: number, b: number) => {
    const stack: Array<[number, number]> = [[a, b]];
    while (stack.length > 0) {
      const [s, e] = stack.pop()!;
      const len = (e - s + n) % n;
      if (len <= 1) continue;
      const [x0, y0] = pts[s];
      const [x1, y1] = pts[e];
      const vx = x1 - x0;
      const vy = y1 - y0;
      const vlen2 = vx * vx + vy * vy;
      let maxD2 = -1;
      let maxIdx = -1;
      for (let step = 1; step < len; step++) {
        const idx = (s + step) % n;
        const px = pts[idx][0] - x0;
        const py = pts[idx][1] - y0;
        let d2: number;
        if (vlen2 < 1e-6) {
          d2 = px * px + py * py;
        } else {
          const t = Math.max(0, Math.min(1, (px * vx + py * vy) / vlen2));
          const dx = px - t * vx;
          const dy = py - t * vy;
          d2 = dx * dx + dy * dy;
        }
        if (d2 > maxD2) {
          maxD2 = d2;
          maxIdx = idx;
        }
      }
      if (maxD2 > eps2 && maxIdx >= 0) {
        keep[maxIdx] = 1;
        stack.push([s, maxIdx], [maxIdx, e]);
      }
    }
  };
  simplifySpan(i0, i1);
  simplifySpan(i1, i0);

  const out: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

function loopToSubpath(loop: Array<[number, number]>, eps: number, rectIou = 0.92): string {
  let area2 = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < loop.length; i++) {
    const [x0, y0] = loop[i];
    const [x1, y1] = loop[(i + 1) % loop.length];
    area2 += x0 * y1 - x1 * y0;
    if (x0 < minX) minX = x0;
    if (y0 < minY) minY = y0;
    if (x0 > maxX) maxX = x0;
    if (y0 > maxY) maxY = y0;
  }
  const area = Math.abs(area2) * 0.5;
  if (area < 1.5) return '';
  const bw = maxX - minX;
  const bh = maxY - minY;
  if (bw >= 2 && bh >= 2 && area / (bw * bh) >= rectIou) {
    return `M${minX} ${minY}h${bw}v${bh}h${-bw}Z`;
  }

  const simp = rdpSimplifyClosed(loop, eps).map(([x, y]): [number, number] => [x, y]);
  if (simp.length < 3) {
    return bw >= 1 && bh >= 1 ? `M${minX} ${minY}h${bw}v${bh}h${-bw}Z` : '';
  }

  // Snap near-horizontal/near-vertical edges (1px wobble on >=5px runs)
  if (simp.length >= 4) {
    for (let i = 0; i < simp.length; i++) {
      const nxt = (i + 1) % simp.length;
      const dx = simp[nxt][0] - simp[i][0];
      const dy = simp[nxt][1] - simp[i][1];
      if (Math.abs(dx) === 1 && Math.abs(dy) >= 5) simp[nxt][0] = simp[i][0];
      else if (Math.abs(dy) === 1 && Math.abs(dx) >= 5) simp[nxt][1] = simp[i][1];
    }
  }

  const clean: Array<[number, number]> = [];
  for (const p of simp) {
    if (!clean.length || clean[clean.length - 1][0] !== p[0] || clean[clean.length - 1][1] !== p[1]) clean.push(p);
  }
  if (clean.length >= 2 && clean[0][0] === clean[clean.length - 1][0] && clean[0][1] === clean[clean.length - 1][1]) {
    clean.pop();
  }
  if (clean.length < 3) return '';

  let cx = clean[0][0];
  let cy = clean[0][1];
  const parts = [`M${cx} ${cy}`];
  let mode = '';
  for (let i = 1; i < clean.length; i++) {
    const [nx, ny] = clean[i];
    const dx = nx - cx;
    const dy = ny - cy;
    if (dx === 0 && dy === 0) continue;
    if (dy === 0) {
      parts.push(`h${dx}`);
      mode = 'h';
    } else if (dx === 0) {
      parts.push(`v${dy}`);
      mode = 'v';
    } else if (mode === 'l') {
      parts.push((dx < 0 ? `${dx}` : ` ${dx}`) + (dy < 0 ? `${dy}` : ` ${dy}`));
    } else {
      parts.push(`l${joinDelta([dx, dy])}`);
      mode = 'l';
    }
    cx = nx;
    cy = ny;
  }
  parts.push('Z');
  return parts.join('');
}

interface TraceCandidate {
  svg: string;
  w: number;
  h: number;
  mse: number;
  shapeCount: number;
}

function traceRegionsSvg(
  rgba: { data: Uint8Array | Uint8ClampedArray; width: number; height: number },
  params: { vbLong: number; K: number; eps: number; minArea: number; dilate: boolean; blur: number },
  overlay?: OverlayLayout,
): TraceCandidate {
  const { vbLong, K, eps, minArea, dilate, blur } = params;
  const sc = vbLong / Math.max(rgba.width, rgba.height);
  const W = Math.max(16, Math.round(rgba.width * sc));
  const H = Math.max(16, Math.round(rgba.height * sc));
  const N = W * H;

  const rgb = downscaleRgb(rgba, W, H);
  const palRgb = median3x3Rgb(rgb, W, H);
  const lab = new Float32Array(N * 3);
  const palLab = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    const o = i * 3;
    const [l1, a1, b1] = rgbToLab(rgb[o], rgb[o + 1], rgb[o + 2]);
    lab[o] = l1;
    lab[o + 1] = a1;
    lab[o + 2] = b1;
    const [l2, a2, b2] = rgbToLab(palRgb[o], palRgb[o + 1], palRgb[o + 2]);
    palLab[o] = l2;
    palLab[o + 1] = a2;
    palLab[o + 2] = b2;
  }

  const rawLabels = kMeansLab(lab, palLab, N, K);

  // Compute cluster colors quantized to 3-hex #rgb and merge duplicates
  const hexToId = new Map<string, number>();
  const idToHex: string[] = [];
  const idToRgb: Rgb[] = [];
  const remap = new Uint8Array(K);
  for (let k = 0; k < K; k++) {
    let sr = 0, sg = 0, sb = 0, c = 0;
    for (let i = 0; i < N; i++) {
      if (rawLabels[i] === k) {
        sr += rgb[i * 3];
        sg += rgb[i * 3 + 1];
        sb += rgb[i * 3 + 2];
        c++;
      }
    }
    if (c === 0) {
      remap[k] = 0;
      continue;
    }
    const r4 = to4b(sr / c);
    const g4 = to4b(sg / c);
    const b4 = to4b(sb / c);
    const h3 = hex3(r4, g4, b4);
    let id = hexToId.get(h3);
    if (id === undefined) {
      id = idToHex.length;
      hexToId.set(h3, id);
      idToHex.push(h3);
      idToRgb.push([r4 * 17, g4 * 17, b4 * 17]);
    }
    remap[k] = id;
  }

  const qmap = new Uint8Array(N);
  const nColors = idToHex.length;
  const areas = new Int32Array(nColors);
  const border = new Int32Array(nColors);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const cid = remap[rawLabels[i]];
      qmap[i] = cid;
      areas[cid]++;
      if (x === 0 || x === W - 1 || y === 0 || y === H - 1) border[cid]++;
    }
  }

  let bgId = 0;
  let bestBgScore = -1;
  for (let c = 0; c < nColors; c++) {
    const score = areas[c] + 2.5 * border[c] * (W + H) / 4;
    if (score > bestBgScore) {
      bestBgScore = score;
      bgId = c;
    }
  }

  // Fit optional linearGradient on background pixels
  const bgIndicesList: number[] = [];
  for (let i = 0; i < N; i++) if (qmap[i] === bgId) bgIndicesList.push(i);
  const bgFit = fitBackground(rgb, W, H, new Int32Array(bgIndicesList), 0.65);
  const bgSpec = serializeBgDefs(bgFit);

  const fgIds = [];
  for (let c = 0; c < nColors; c++) {
    if (c !== bgId && areas[c] >= minArea) fgIds.push(c);
  }
  fgIds.sort((a, b) => areas[b] - areas[a]);

  // Estimate quantized reconstruction MSE (used for candidate selection)
  let mseAcc = 0;
  for (let i = 0; i < N; i++) {
    const cid = qmap[i];
    let pr: number, pg: number, pb: number;
    if (cid === bgId) {
      pr = bgFit.bgSrgb[i * 3];
      pg = bgFit.bgSrgb[i * 3 + 1];
      pb = bgFit.bgSrgb[i * 3 + 2];
    } else {
      pr = idToRgb[cid][0] / 255;
      pg = idToRgb[cid][1] / 255;
      pb = idToRgb[cid][2] / 255;
    }
    mseAcc += pixelErr(pr, pg, pb, rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]);
  }
  const mse = mseAcc / N;

  const mask = new Uint8Array(N);
  const later = new Uint8Array(N);
  const work = new Uint8Array(N);
  const visited = new Uint8Array(N);
  const queue = new Int32Array(N);
  const pathEls: string[] = [];
  let shapeCount = 0;

  for (let idx = 0; idx < fgIds.length; idx++) {
    const cid = fgIds[idx];
    const laterSet = new Set(fgIds.slice(idx + 1));
    for (let i = 0; i < N; i++) {
      mask[i] = qmap[i] === cid ? 1 : 0;
      later[i] = laterSet.has(qmap[i]) ? 1 : 0;
    }

    if (dilate && laterSet.size > 0) {
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          if (mask[i]) {
            work[i] = 1;
            continue;
          }
          if (!later[i]) {
            work[i] = 0;
            continue;
          }
          let near = 0;
          for (let dy = -1; dy <= 1 && !near; dy++) {
            const yy = y + dy;
            if (yy < 0 || yy >= H) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const xx = x + dx;
              if (xx >= 0 && xx < W && mask[yy * W + xx]) {
                near = 1;
                break;
              }
            }
          }
          work[i] = near;
        }
      }
    } else {
      work.set(mask);
    }

    // Filter small connected components (< minArea)
    visited.fill(0);
    const filtered = new Uint8Array(N);
    let any = false;
    for (let i = 0; i < N; i++) {
      if (!work[i] || visited[i]) continue;
      let head = 0;
      let tail = 0;
      queue[tail++] = i;
      visited[i] = 1;
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % W;
        const cy = (cur / W) | 0;
        if (cx > 0 && work[cur - 1] && !visited[cur - 1]) { visited[cur - 1] = 1; queue[tail++] = cur - 1; }
        if (cx + 1 < W && work[cur + 1] && !visited[cur + 1]) { visited[cur + 1] = 1; queue[tail++] = cur + 1; }
        if (cy > 0 && work[cur - W] && !visited[cur - W]) { visited[cur - W] = 1; queue[tail++] = cur - W; }
        if (cy + 1 < H && work[cur + W] && !visited[cur + W]) { visited[cur + W] = 1; queue[tail++] = cur + W; }
      }
      if (tail >= minArea) {
        any = true;
        for (let k = 0; k < tail; k++) filtered[queue[k]] = 1;
      }
    }
    if (!any) continue;

    const loops = extractMaskLoops(filtered, W, H);
    const subpaths: string[] = [];
    for (const lp of loops) {
      const sp = loopToSubpath(lp, eps);
      if (sp) subpaths.push(sp);
    }
    if (!subpaths.length) continue;
    shapeCount += subpaths.length;
    const rule = subpaths.length > 1 ? ' fill-rule="evenodd"' : '';
    pathEls.push(`<path fill="${idToHex[cid]}"${rule} d="${subpaths.join('')}"/>`);
  }

  const defs: string[] = [];
  if (bgSpec.def) defs.push(bgSpec.def);
  if (blur > 0.05) {
    defs.push(`<filter id="b" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="${fmtNum(blur)}"/></filter>`);
  }
  const bgBody = `<rect width="${W}" height="${H}" fill="${bgSpec.fill}"/>`
    + (blur > 0.05 ? `<g filter="url(#b)">${pathEls.join('')}</g>` : pathEls.join(''));

  let style = '';
  let overlayBody = '';
  if (overlay && ((overlay.runs?.length ?? 0) + (overlay.icons?.length ?? 0) + (overlay.routes?.length ?? 0)) > 0) {
    const ov = serializeOverlayInline(overlay, W, H);
    if (ov.defs) defs.push(ov.defs);
    style = ov.style;
    overlayBody = ov.body;
  }

  const defStr = defs.length ? `<defs>${defs.join('')}</defs>` : '';
  const svg = `<svg viewBox="0 0 ${W} ${H}">${defStr}${style}${bgBody}${overlayBody}</svg>`;
  return { svg, w: W, h: H, mse, shapeCount };
}

// --- Method A: Multi-layer Gradient + Blurred SVG Primitive Fitter ---

interface TriShape {
  l: number;
  c: [number, number, number, number];
  p: [number, number, number, number, number, number];
}

interface PrimModel {
  w: number;
  h: number;
  s0: number;
  s1: number;
  bg: FittedBackground;
  shapes: TriShape[];
  mse: number;
}

function buildGaussian(sigma: number): { r: number; k: Float32Array } {
  if (sigma <= 0.05) return { r: 0, k: new Float32Array([1]) };
  const r = Math.min(20, Math.ceil(sigma * 2.5));
  const k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-0.5 * i * i / (sigma * sigma));
    k[i + r] = v;
    sum += v;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return { r, k };
}

function fitBlurredPrimitives(
  rgba: { data: Uint8Array | Uint8ClampedArray; width: number; height: number },
  { vbLong = 128, n0 = 20, n1 = 40, n2 = 24, s0 = 3.5, s1 = 1.0, nRand = 60, nHill = 45, seed = 42 } = {},
  signal?: AbortSignal,
): PrimModel {
  const sc = vbLong / Math.max(rgba.width, rgba.height);
  const W = Math.max(16, Math.round(rgba.width * sc));
  const H = Math.max(16, Math.round(rgba.height * sc));
  const N = W * H;
  const target = downscaleRgb(rgba, W, H);
  const targetLin = new Float32Array(N * 3);
  for (let i = 0; i < N * 3; i++) targetLin[i] = SRGB2LIN_U8[Math.round(target[i] * 255)];

  const bg = fitBackground(target, W, H);
  const cur = new Float32Array(bg.bgSrgb);
  const underLin = new Float32Array(N * 3);
  const errCdf = new Float32Array(N);
  const rng = makeRng(seed);
  const rint = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
  const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

  const shapes: TriShape[] = [];
  const layersSpec = [
    { layer: 0, count: n0, sigma: s0, maxR: Math.max(W, H) * 0.45 },
    { layer: 1, count: n1, sigma: s1, maxR: Math.max(W, H) * 0.3 },
    { layer: 2, count: n2, sigma: 0, maxR: Math.max(10, Math.max(W, H) * 0.16) },
  ];

  for (const spec of layersSpec) {
    if (spec.count <= 0) continue;
    signal?.throwIfAborted();
    for (let i = 0; i < N * 3; i++) underLin[i] = SRGB2LIN_U8[Math.round(clamp(cur[i], 0, 1) * 255)];
    const { r: grad, k: gker } = buildGaussian(spec.sigma);
    const pad = grad > 0 ? grad + 2 : 0;
    const PW = W + 2 * pad;
    const PH = H + 2 * pad;
    const layerBuf = new Float32Array(PW * PH * 4);
    const maskBox = new Float32Array(PW * PH);
    const tmpH = new Float32Array(PW * PH * 5);
    const blur5 = new Float32Array(N * 5);

    const rasterTri = (p: TriShape['p']) => {
      let x0 = p[0] + pad, y0 = p[1] + pad, x1 = p[2] + pad, y1 = p[3] + pad, x2 = p[4] + pad, y2 = p[5] + pad;
      const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
      if (Math.abs(area) < 4) return null;
      const maxe = Math.max(Math.hypot(x1 - x0, y1 - y0), Math.hypot(x2 - x1, y2 - y1), Math.hypot(x0 - x2, y0 - y2));
      if (Math.abs(area) / maxe < 1.5) return null;
      if (area < 0) { [x1, x2] = [x2, x1]; [y1, y2] = [y2, y1]; }
      const bx0 = clamp(Math.floor(Math.min(x0, x1, x2)), 0, PW - 1);
      const bx1 = clamp(Math.ceil(Math.max(x0, x1, x2)), 0, PW - 1);
      const by0 = clamp(Math.floor(Math.min(y0, y1, y2)), 0, PH - 1);
      const by1 = clamp(Math.ceil(Math.max(y0, y1, y2)), 0, PH - 1);
      if (bx1 < bx0 || by1 < by0) return null;
      const e0x = x1 - x0, e0y = y1 - y0, e1x = x2 - x1, e1y = y2 - y1, e2x = x0 - x2, e2y = y0 - y2;
      for (let py = by0; py <= by1; py++) {
        const fy = py + 0.5;
        const off = py * PW;
        for (let px = bx0; px <= bx1; px++) {
          const fx = px + 0.5;
          maskBox[off + px] = (e0x * (fy - y0) - e0y * (fx - x0) >= 0 &&
            e1x * (fy - y1) - e1y * (fx - x1) >= 0 &&
            e2x * (fy - y2) - e2y * (fx - x2) >= 0) ? 1 : 0;
        }
      }
      return { bx0, by0, bx1, by1 };
    };

    const evalTri = (s: TriShape) => {
      const mb = rasterTri(s.p);
      if (!mb) return -1e9;
      const alpha = (s.c[3] * 17) / 255;
      const ox0 = clamp(mb.bx0 - pad - grad, 0, W - 1);
      const oy0 = clamp(mb.by0 - pad - grad, 0, H - 1);
      const ox1 = clamp(mb.bx1 - pad + grad, 0, W - 1);
      const oy1 = clamp(mb.by1 - pad + grad, 0, H - 1);
      if (ox1 < ox0 || oy1 < oy0) return -1e9;

      if (grad === 0) {
        let num0 = 0, num1 = 0, num2 = 0, den = 0;
        for (let y = oy0; y <= oy1; y++) {
          const py = y + pad;
          for (let x = ox0; x <= ox1; x++) {
            const px = x + pad;
            if (px < mb.bx0 || px > mb.bx1 || py < mb.by0 || py > mb.by1 || !maskBox[py * PW + px]) continue;
            const o = (y * W + x) * 3;
            den += alpha * alpha;
            num0 += alpha * (target[o] - cur[o] * (1 - alpha));
            num1 += alpha * (target[o + 1] - cur[o + 1] * (1 - alpha));
            num2 += alpha * (target[o + 2] - cur[o + 2] * (1 - alpha));
          }
        }
        if (den < 1e-6) return -1e9;
        s.c[0] = to4b(num0 / den);
        s.c[1] = to4b(num1 / den);
        s.c[2] = to4b(num2 / den);
        const cr = (s.c[0] * 17) / 255;
        const cg = (s.c[1] * 17) / 255;
        const cb = (s.c[2] * 17) / 255;
        let delta = 0;
        for (let y = oy0; y <= oy1; y++) {
          const py = y + pad;
          for (let x = ox0; x <= ox1; x++) {
            const px = x + pad;
            if (px < mb.bx0 || px > mb.bx1 || py < mb.by0 || py > mb.by1 || !maskBox[py * PW + px]) continue;
            const o = (y * W + x) * 3;
            delta += pixelErr(cur[o], cur[o + 1], cur[o + 2], target[o], target[o + 1], target[o + 2]) -
              pixelErr(cur[o] * (1 - alpha) + cr * alpha, cur[o + 1] * (1 - alpha) + cg * alpha, cur[o + 2] * (1 - alpha) + cb * alpha, target[o], target[o + 1], target[o + 2]);
          }
        }
        return delta;
      }

      const hy0 = clamp(oy0 + pad - grad, 0, PH - 1);
      const hy1 = clamp(oy1 + pad + grad, 0, PH - 1);
      const hx0 = ox0 + pad;
      const hx1 = ox1 + pad;
      for (let py = hy0; py <= hy1; py++) {
        const inY = py >= mb.by0 && py <= mb.by1;
        for (let px = hx0; px <= hx1; px++) {
          let a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0;
          for (let k = -grad; k <= grad; k++) {
            const sx = px + k;
            if (sx < 0 || sx >= PW) continue;
            const kw = gker[k + grad];
            const m = (inY && sx >= mb.bx0 && sx <= mb.bx1 && maskBox[py * PW + sx]) ? alpha : 0;
            const om = 1 - m;
            const li = (py * PW + sx) * 4;
            a0 += kw * layerBuf[li] * om;
            a1 += kw * layerBuf[li + 1] * om;
            a2 += kw * layerBuf[li + 2] * om;
            a3 += kw * layerBuf[li + 3] * om;
            a4 += kw * m;
          }
          const di = (py * PW + px) * 5;
          tmpH[di] = a0; tmpH[di + 1] = a1; tmpH[di + 2] = a2; tmpH[di + 3] = a3; tmpH[di + 4] = a4;
        }
      }
      let num0 = 0, num1 = 0, num2 = 0, den = 0;
      for (let y = oy0; y <= oy1; y++) {
        const py = y + pad;
        for (let x = ox0; x <= ox1; x++) {
          const px = x + pad;
          let a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0;
          for (let k = -grad; k <= grad; k++) {
            const sy = py + k;
            if (sy < 0 || sy >= PH) continue;
            const kw = gker[k + grad];
            const si = (sy * PW + px) * 5;
            a0 += kw * tmpH[si]; a1 += kw * tmpH[si + 1]; a2 += kw * tmpH[si + 2]; a3 += kw * tmpH[si + 3]; a4 += kw * tmpH[si + 4];
          }
          const idx = y * W + x;
          const bi = idx * 5;
          blur5[bi] = a0; blur5[bi + 1] = a1; blur5[bi + 2] = a2; blur5[bi + 3] = a3; blur5[bi + 4] = a4;
          if (a4 > 1e-5) {
            const invA = 1 - Math.min(1, a3 + a4);
            const o = idx * 3;
            den += a4 * a4;
            num0 += a4 * (targetLin[o] - (a0 + underLin[o] * invA));
            num1 += a4 * (targetLin[o + 1] - (a1 + underLin[o + 1] * invA));
            num2 += a4 * (targetLin[o + 2] - (a2 + underLin[o + 2] * invA));
          }
        }
      }
      if (den < 1e-6) return -1e9;
      s.c[0] = to4b(linToSrgbF(num0 / den));
      s.c[1] = to4b(linToSrgbF(num1 / den));
      s.c[2] = to4b(linToSrgbF(num2 / den));
      const cr = SRGB2LIN_4B[s.c[0]];
      const cg = SRGB2LIN_4B[s.c[1]];
      const cb = SRGB2LIN_4B[s.c[2]];
      let delta = 0;
      for (let y = oy0; y <= oy1; y++) {
        for (let x = ox0; x <= ox1; x++) {
          const idx = y * W + x;
          const bi = idx * 5;
          const bm = blur5[bi + 4];
          if (bm <= 1e-6) continue;
          const invA = 1 - Math.min(1, blur5[bi + 3] + bm);
          const o = idx * 3;
          const nr = linToSrgbF(blur5[bi] + cr * bm + underLin[o] * invA);
          const ng = linToSrgbF(blur5[bi + 1] + cg * bm + underLin[o + 1] * invA);
          const nb = linToSrgbF(blur5[bi + 2] + cb * bm + underLin[o + 2] * invA);
          delta += pixelErr(cur[o], cur[o + 1], cur[o + 2], target[o], target[o + 1], target[o + 2]) -
            pixelErr(nr, ng, nb, target[o], target[o + 1], target[o + 2]);
        }
      }
      return delta;
    };

    const commitTri = (s: TriShape) => {
      const mb = rasterTri(s.p);
      if (!mb) return;
      const alpha = (s.c[3] * 17) / 255;
      if (grad === 0) {
        const cr = (s.c[0] * 17) / 255;
        const cg = (s.c[1] * 17) / 255;
        const cb = (s.c[2] * 17) / 255;
        for (let py = mb.by0; py <= mb.by1; py++) {
          const y = py - pad;
          if (y < 0 || y >= H) continue;
          for (let px = mb.bx0; px <= mb.bx1; px++) {
            const x = px - pad;
            if (x < 0 || x >= W || !maskBox[py * PW + px]) continue;
            const o = (y * W + x) * 3;
            cur[o] = cur[o] * (1 - alpha) + cr * alpha;
            cur[o + 1] = cur[o + 1] * (1 - alpha) + cg * alpha;
            cur[o + 2] = cur[o + 2] * (1 - alpha) + cb * alpha;
          }
        }
        return;
      }
      const cr = SRGB2LIN_4B[s.c[0]];
      const cg = SRGB2LIN_4B[s.c[1]];
      const cb = SRGB2LIN_4B[s.c[2]];
      for (let py = mb.by0; py <= mb.by1; py++) {
        for (let px = mb.bx0; px <= mb.bx1; px++) {
          if (!maskBox[py * PW + px]) continue;
          const li = (py * PW + px) * 4;
          const om = 1 - alpha;
          layerBuf[li] = layerBuf[li] * om + cr * alpha;
          layerBuf[li + 1] = layerBuf[li + 1] * om + cg * alpha;
          layerBuf[li + 2] = layerBuf[li + 2] * om + cb * alpha;
          layerBuf[li + 3] = layerBuf[li + 3] * om + alpha;
        }
      }
      const ox0 = clamp(mb.bx0 - pad - grad, 0, W - 1);
      const oy0 = clamp(mb.by0 - pad - grad, 0, H - 1);
      const ox1 = clamp(mb.bx1 - pad + grad, 0, W - 1);
      const oy1 = clamp(mb.by1 - pad + grad, 0, H - 1);
      const hy0 = clamp(oy0 + pad - grad, 0, PH - 1);
      const hy1 = clamp(oy1 + pad + grad, 0, PH - 1);
      const hx0 = ox0 + pad;
      const hx1 = ox1 + pad;
      for (let py = hy0; py <= hy1; py++) {
        for (let px = hx0; px <= hx1; px++) {
          let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
          for (let k = -grad; k <= grad; k++) {
            const sx = px + k;
            if (sx < 0 || sx >= PW) continue;
            const kw = gker[k + grad];
            const li = (py * PW + sx) * 4;
            a0 += kw * layerBuf[li]; a1 += kw * layerBuf[li + 1]; a2 += kw * layerBuf[li + 2]; a3 += kw * layerBuf[li + 3];
          }
          const di = (py * PW + px) * 5;
          tmpH[di] = a0; tmpH[di + 1] = a1; tmpH[di + 2] = a2; tmpH[di + 3] = a3;
        }
      }
      for (let y = oy0; y <= oy1; y++) {
        const py = y + pad;
        for (let x = ox0; x <= ox1; x++) {
          const px = x + pad;
          let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
          for (let k = -grad; k <= grad; k++) {
            const sy = py + k;
            if (sy < 0 || sy >= PH) continue;
            const kw = gker[k + grad];
            const si = (sy * PW + px) * 5;
            a0 += kw * tmpH[si]; a1 += kw * tmpH[si + 1]; a2 += kw * tmpH[si + 2]; a3 += kw * tmpH[si + 3];
          }
          const o = (y * W + x) * 3;
          const invA = 1 - Math.min(1, a3);
          cur[o] = linToSrgbF(a0 + underLin[o] * invA);
          cur[o + 1] = linToSrgbF(a1 + underLin[o + 1] * invA);
          cur[o + 2] = linToSrgbF(a2 + underLin[o + 2] * invA);
        }
      }
    };

    const alphas = [7, 10, 12, 15];
    for (let si = 0; si < spec.count; si++) {
      let acc = 0;
      for (let i = 0; i < N; i++) {
        const o = i * 3;
        acc += pixelErr(cur[o], cur[o + 1], cur[o + 2], target[o], target[o + 1], target[o + 2]) + 1e-6;
        errCdf[i] = acc;
      }
      const mrad = Math.max(5, Math.round(spec.maxR * (1 - 0.55 * si / (spec.count + 1))));
      let best: TriShape | null = null;
      let bestD = -1e18;
      for (let r = 0; r < nRand; r++) {
        const u = rng() * acc;
        let lo = 0;
        let hi = N - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (errCdf[mid] < u) lo = mid + 1;
          else hi = mid;
        }
        const cx = lo % W;
        const cy = (lo / W) | 0;
        const margin = pad >> 1;
        const cand: TriShape = {
          l: spec.layer,
          c: [0, 0, 0, alphas[rint(0, 3)]],
          p: [
            clamp(cx + rint(-mrad, mrad), -margin, W + margin),
            clamp(cy + rint(-mrad, mrad), -margin, H + margin),
            clamp(cx + rint(-mrad, mrad), -margin, W + margin),
            clamp(cy + rint(-mrad, mrad), -margin, H + margin),
            clamp(cx + rint(-mrad, mrad), -margin, W + margin),
            clamp(cy + rint(-mrad, mrad), -margin, H + margin),
          ],
        };
        const d = evalTri(cand);
        if (d > bestD) { bestD = d; best = cand; }
      }
      if (!best || bestD <= 1e-6) break;
      let step = Math.max(3, (mrad / 3) | 0);
      let fails = 0;
      for (let h = 0; h < nHill; h++) {
        const cand: TriShape = { l: best.l, c: [...best.c], p: [...best.p] };
        if (rint(0, 9) === 0) cand.c[3] = alphas[rint(0, 3)];
        else {
          const k = rint(0, 5);
          const d = rint(-step, step) || 1;
          cand.p[k] = clamp(cand.p[k] + d, -(pad >> 1), (k % 2 === 0 ? W : H) + (pad >> 1));
        }
        const d = evalTri(cand);
        if (d > bestD) { bestD = d; best = cand; fails = 0; }
        else if (++fails >= 7 && step > 1) { step = (step + 1) >> 1; fails = 0; }
      }
      commitTri(best);
      shapes.push(best);
    }
  }

  let mse = 0;
  for (let i = 0; i < N; i++) {
    const o = i * 3;
    mse += pixelErr(cur[o], cur[o + 1], cur[o + 2], target[o], target[o + 1], target[o + 2]);
  }
  return { w: W, h: H, s0, s1, bg, shapes, mse: mse / N };
}

function serializePrimModel(model: PrimModel, keepCount: number, overlay?: OverlayLayout): string {
  const { w, h, s0, s1, bg, shapes } = model;
  const kept = shapes.slice(0, keepCount);
  const layers: [TriShape[], TriShape[], TriShape[]] = [[], [], []];
  for (const s of kept) layers[s.l].push(s);

  const defs: string[] = [];
  const bgSpec = serializeBgDefs(bg);
  if (bgSpec.def) defs.push(bgSpec.def);
  if (layers[0].length && s0 > 0.05) {
    defs.push(`<filter id="a" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${fmtNum(s0)}"/></filter>`);
  }
  if (layers[1].length && s1 > 0.05) {
    defs.push(`<filter id="b" x="-15%" y="-15%" width="130%" height="130%"><feGaussianBlur stdDeviation="${fmtNum(s1)}"/></filter>`);
  }

  const emitLayer = (arr: TriShape[]) => {
    const out: string[] = [];
    for (let i = 0; i < arr.length; i++) {
      const col = hex4(arr[i].c[0], arr[i].c[1], arr[i].c[2], arr[i].c[3]);
      let d = `M${arr[i].p[0]} ${arr[i].p[1]}l${joinDelta([arr[i].p[2] - arr[i].p[0], arr[i].p[3] - arr[i].p[1], arr[i].p[4] - arr[i].p[2], arr[i].p[5] - arr[i].p[3]])}`;
      while (i + 1 < arr.length && hex4(arr[i + 1].c[0], arr[i + 1].c[1], arr[i + 1].c[2], arr[i + 1].c[3]) === col) {
        i++;
        d += `M${arr[i].p[0]} ${arr[i].p[1]}l${joinDelta([arr[i].p[2] - arr[i].p[0], arr[i].p[3] - arr[i].p[1], arr[i].p[4] - arr[i].p[2], arr[i].p[5] - arr[i].p[3]])}`;
      }
      out.push(`<path fill="${col}" d="${d}"/>`);
    }
    return out.join('');
  };

  let style = '';
  let overlayBody = '';
  if (overlay && ((overlay.runs?.length ?? 0) + (overlay.icons?.length ?? 0) + (overlay.routes?.length ?? 0)) > 0) {
    const ov = serializeOverlayInline(overlay, w, h);
    if (ov.defs) defs.push(ov.defs);
    style = ov.style;
    overlayBody = ov.body;
  }

  const defStr = defs.length ? `<defs>${defs.join('')}</defs>` : '';
  const g0 = layers[0].length ? `<g${s0 > 0.05 ? ' filter="url(#a)"' : ''}>${emitLayer(layers[0])}</g>` : '';
  const g1 = layers[1].length ? `<g${s1 > 0.05 ? ' filter="url(#b)"' : ''}>${emitLayer(layers[1])}</g>` : '';
  const g2 = layers[2].length ? emitLayer(layers[2]) : '';
  return `<svg viewBox="0 0 ${w} ${h}">${defStr}${style}<rect width="${w}" height="${h}" fill="${bgSpec.fill}"/>${g0}${g1}${g2}${overlayBody}</svg>`;
}

/** Detect whether an image looks like flat graphics/infographics (true) vs continuous-tone photo (false). */
function looksLikeGraphic(rgba: { data: Uint8Array | Uint8ClampedArray; width: number; height: number }): boolean {
  const rgb = downscaleRgb(rgba, 48, Math.max(16, Math.round(48 * rgba.height / rgba.width)));
  const N = rgb.length / 3;
  const hist = new Map<number, number>();
  for (let i = 0; i < N; i++) {
    const k = (to4b(rgb[i * 3]) << 8) | (to4b(rgb[i * 3 + 1]) << 4) | to4b(rgb[i * 3 + 2]);
    hist.set(k, (hist.get(k) ?? 0) + 1);
  }
  const counts = [...hist.values()].sort((a, b) => b - a);
  const top6 = counts.slice(0, 6).reduce((a, b) => a + b, 0) / N;
  return top6 >= 0.62;
}

/**
 * Fit an RGBA image (with optional real <text>/icons/routes overlay) into a pure
 * standalone SVG within `maxImageBytes` (QV IMAGE Format 6).
 */
export async function fitSvgImage(
  rgba: { data: Uint8Array | Uint8ClampedArray; width: number; height: number },
  options: SvgFitOptions,
): Promise<SvgFitResult> {
  const { maxImageBytes, mode = 'auto', effort = 'balanced', overlay, deflateRaw, signal } = options;
  signal?.throwIfAborted();
  if (maxImageBytes < 48) throw new CoreError(PxStatus.TooLarge, 'fitSvgImage');

  const hasOverlay = Boolean(overlay && ((overlay.runs?.length ?? 0) + (overlay.icons?.length ?? 0) + (overlay.routes?.length ?? 0)) > 0);
  const graphic = hasOverlay || looksLikeGraphic(rgba);
  const runTrace = mode === 'trace' || (mode === 'auto' && (graphic || effort !== 'fast'));
  const runPrims = mode === 'primitives' || (mode === 'auto' && (!graphic || effort === 'max' || effort === 'exhaustive'));

  let best: (SvgFitResult & { mse: number }) | undefined;

  if (runTrace) {
    const presets = graphic
      ? [
        { vbLong: 192, K: 8, eps: 1.2, minArea: 14, dilate: false, blur: 0 },
        { vbLong: 192, K: 6, eps: 1.3, minArea: 18, dilate: false, blur: 0 },
        { vbLong: 160, K: 8, eps: 1.3, minArea: 12, dilate: true, blur: 0 },
        { vbLong: 160, K: 5, eps: 1.4, minArea: 18, dilate: false, blur: 0 },
        { vbLong: 128, K: 6, eps: 1.3, minArea: 12, dilate: true, blur: 0 },
        { vbLong: 128, K: 4, eps: 1.5, minArea: 16, dilate: false, blur: 0 },
        { vbLong: 96, K: 5, eps: 1.4, minArea: 12, dilate: true, blur: 0 },
        { vbLong: 64, K: 4, eps: 1.5, minArea: 10, dilate: true, blur: 0 },
        { vbLong: 48, K: 3, eps: 1.8, minArea: 12, dilate: false, blur: 0 },
      ]
      : [
        { vbLong: 128, K: 10, eps: 1.4, minArea: 14, dilate: true, blur: 0.9 },
        { vbLong: 128, K: 8, eps: 1.5, minArea: 16, dilate: true, blur: 1.0 },
        { vbLong: 96, K: 8, eps: 1.3, minArea: 12, dilate: true, blur: 0.9 },
        { vbLong: 96, K: 6, eps: 1.4, minArea: 14, dilate: true, blur: 0.9 },
        { vbLong: 64, K: 6, eps: 1.3, minArea: 10, dilate: true, blur: 0.8 },
        { vbLong: 64, K: 4, eps: 1.5, minArea: 12, dilate: true, blur: 0.8 },
      ];

    for (const p of presets) {
      signal?.throwIfAborted();
      const cand = traceRegionsSvg(rgba, p, overlay);
      const packed = await packSvgFormat6(cand.svg, { stripXmlns: true, deflate: 'auto', deflateRaw });
      if (packed.bytes.byteLength <= maxImageBytes) {
        const decoded = await decodeSvgFormat6(packed.bytes);
        // Prefer richer fitting candidate (lower MSE, tie-break by larger bytes used)
        const rank = cand.mse - (p.vbLong / 192) * 0.002;
        if (!best || rank < best.mse) {
          best = {
            bytes: packed.bytes,
            svg: decoded.svg,
            width: rgba.width,
            height: rgba.height,
            shapeCount: cand.shapeCount,
            score: Math.round((10 * Math.log10(1 / Math.max(1e-6, cand.mse)) - 15) * 10) / 10,
            method: 'trace',
            mse: rank,
          };
        }
        if (effort === 'fast') break;
      }
    }
  }

  if (runPrims) {
    signal?.throwIfAborted();
    const estTotal = Math.max(8, Math.round((maxImageBytes - 110) / 12.2));
    const n0 = Math.max(4, Math.round(estTotal * 0.24));
    const n1 = Math.max(6, Math.round(estTotal * 0.48));
    const n2 = Math.max(6, estTotal - n0 - n1 + 14);
    const nRand = effort === 'fast' ? 32 : (effort === 'max' || effort === 'exhaustive' ? 90 : 55);
    const nHill = effort === 'fast' ? 24 : (effort === 'max' || effort === 'exhaustive' ? 70 : 42);
    const model = fitBlurredPrimitives(rgba, { vbLong: 128, n0, n1, n2, s0: 3.5, s1: 1.0, nRand, nHill }, signal);

    let lo = 0;
    let hi = model.shapes.length;
    let fitted: { packed: PackedSvg; keep: number } | undefined;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const svg = serializePrimModel(model, mid, overlay);
      const packed = await packSvgFormat6(svg, { stripXmlns: true, deflate: 'auto', deflateRaw });
      if (packed.bytes.byteLength <= maxImageBytes) {
        fitted = { packed, keep: mid };
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (fitted) {
      const decoded = await decodeSvgFormat6(fitted.packed.bytes);
      // Penalize primitives slightly on flat graphics so crisp traced shapes win there
      const effMse = graphic ? model.mse * 1.4 : model.mse;
      if (!best || effMse < best.mse) {
        best = {
          bytes: fitted.packed.bytes,
          svg: decoded.svg,
          width: rgba.width,
          height: rgba.height,
          shapeCount: fitted.keep,
          score: Math.round((10 * Math.log10(1 / Math.max(1e-6, model.mse)) - 15) * 10) / 10,
          method: 'primitives',
          mse: effMse,
        };
      }
    }
  }

  if (!best) {
    // Minimal gradient/solid background fallback (+ overlay if it fits)
    const rgb = downscaleRgb(rgba, 32, Math.max(16, Math.round(32 * rgba.height / rgba.width)));
    const bg = fitBackground(rgb, 32, Math.max(16, Math.round(32 * rgba.height / rgba.width)));
    const bgSpec = serializeBgDefs(bg);
    const svg = `<svg viewBox="0 0 ${rgba.width} ${rgba.height}">${bgSpec.def ? `<defs>${bgSpec.def}</defs>` : ''}<rect width="${rgba.width}" height="${rgba.height}" fill="${bgSpec.fill}"/></svg>`;
    const packed = await packSvgFormat6(svg, { stripXmlns: true, deflate: 'auto', deflateRaw });
    if (packed.bytes.byteLength > maxImageBytes) throw new CoreError(PxStatus.TooLarge, 'fitSvgImage');
    const decoded = await decodeSvgFormat6(packed.bytes);
    return {
      bytes: packed.bytes,
      svg: decoded.svg,
      width: rgba.width,
      height: rgba.height,
      shapeCount: 1,
      score: 0,
      method: 'primitives',
    };
  }

  return {
    bytes: best.bytes,
    svg: best.svg,
    width: best.width,
    height: best.height,
    shapeCount: best.shapeCount,
    score: best.score,
    method: best.method,
  };
}
