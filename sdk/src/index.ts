import { type Chroma, CoreError, type Engine, type ImageMime, instantiate, instantiateVvdec, PxStatus } from './engine.js';
import {
  appendQvSection, findQvSection, type OverlayLayout, packOverlay, type ParsedOverlay,
  parseOverlay, SECTION_OVERLAY,
} from './overlay.js';
import { type EcLevel, isEcLevel, PAYLOAD_CAPACITY, payloadToQr, type QrMatrix, urlPayloadCapacity, urlToQr } from './qr.js';
import { createWebGpuSpanRunner, type WebGpuSpanRunner } from './sr-webgpu.js';
import {
  buildQvImagePayload, decodeSvgFormat6, fitSvgImage, minifySvg, packSvgFormat6,
  SVG_FORMAT, type SvgMode, type SvgPackOptions,
} from './svg-encode.js';
import { payloadToUrl, urlToPayload } from './url.js';
import { compileWasm, wasmBytes, type WasmSource } from './wasm-source.js';

export { CoreError, PxStatus } from './engine.js';
export {
  ICON_STYLE, type IconStyle, type OverlayIconInput, type OverlayLayout, type OverlayRouteInput,
  type OverlayRunInput, OVERLAY_WEIGHTS, type OverlayWeight, packOverlay, packOverlaySync,
  type PackOverlayCodecs, type PackOverlayOptions, type ParsedOverlay, type ParsedOverlayIcon,
  type ParsedOverlayRoute, type ParsedOverlayRun, parseOverlay, type Rgb, SECTION_OVERLAY,
} from './overlay.js';
export { ICON_ID, ICON_NAMES, type IconName } from './overlay-icons.js';
export { maxBytesFor, PAYLOAD_CAPACITY, payloadToQr, type PrintBudget, type PrintSpec, urlToQr } from './qr.js';
export { payloadToUrl, urlToPayload } from './url.js';
export { decodeSvgFormat6, minifySvg, packSvgFormat6, SVG_FORMAT, type SvgMode, type SvgPackOptions } from './svg-encode.js';
export type { Chroma, ImageMime } from './engine.js';
export type { EcLevel, QrMatrix } from './qr.js';
export type { WasmSource } from './wasm-source.js';

export interface Rgba {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

export type Effort = 'fast' | 'balanced' | 'max' | 'exhaustive';

export interface EncodeOptions {
  /** Default 'M'. */
  ecLevel?: EcLevel;
  /** Default false. */
  grayscale?: boolean;
  /** Default 'balanced'. */
  effort?: Effort;
  /** Reference long edge, default 384. */
  maxEdge?: number;
  /** Set for a URL-mode QR: `${url}#${base42(payload)}`. */
  url?: string;
  /**
   * Cap on the QV payload in bytes, below the QR capacity. A smaller payload
   * gives a smaller QR version, so each printed module is larger and easier to
   * scan. With `url`, the smaller of the two limits applies.
   */
  maxBytes?: number;
  /**
   * Also search VVC (QV IMAGE format 5), which wins on maps, cards and
   * timetables. Only efforts 'max' and 'exhaustive' search it; default true
   * there. Loads p2q_vvc.wasm (1.0 MB gzip) on first use, and a format-5
   * result needs p2q_vvdec.wasm (0.46 MB gzip) to display.
   */
  vvc?: boolean;
  /**
   * Optional Layered SVG v2 overlay (QV section 0x04): vector text runs,
   * built-in pictograms and route arrows rendered crisply on top of the raster
   * background. Pass a structured OverlayLayout or pre-packed section bytes.
   * Its byte length (plus 3 bytes framing) is reserved from the image budget so
   * the combined payload still fits within maxBytes / url / QR capacity.
   */
  overlay?: OverlayLayout | Uint8Array;
  /**
   * Encode as pure SVG-Only + gradients/filters (QV IMAGE format 6, zero raster).
   * When combined with `overlay`, real <text>, icons and routes are embedded
   * directly inside the standalone <svg>.
   */
  svgOnly?: boolean;
  /** SVG-only generator mode: 'auto' (default), 'trace' (crisp vector regions), or 'primitives' (blurred shapes). */
  svgMode?: SvgMode;
  signal?: AbortSignal;
}

export interface EncodeSvgOptions {
  /** Default 'M'. */
  ecLevel?: EcLevel;
  /** Default 'balanced'. */
  effort?: Effort;
  /** Set for a URL-mode QR: `${url}#${base42(payload)}`. */
  url?: string;
  /** Cap on the QV payload in bytes, below the QR capacity. */
  maxBytes?: number;
  /** 'auto' (default), 'trace', or 'primitives'. */
  mode?: SvgMode;
  /** Optional real <text>, icons, and routes embedded directly inside the standalone <svg>. */
  overlay?: OverlayLayout;
  /** Optional custom raw-DEFLATE compressor (e.g., Zopfli in offline Node tooling). */
  deflateRaw?: (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>;
  signal?: AbortSignal;
}

export interface EncodedImage {
  /** QV IMAGE format byte: 4 = bare AV1 still, 5 = VVC still, 6 = compressed SVG. */
  format: number;
  /** What is stored in the QR. */
  bytes: Uint8Array;
  width: number;
  height: number;
  chroma: Chroma;
  /** Format 4: libaom quantizer, 0 to 63. Format 5: VVC QP in quarter steps, 0 to 252. Format 6: shape/filter count. */
  quantizer: number;
  /** SSIMULACRA2 of the reconstruction against the reference (or quality proxy for format 6). */
  score: number;
}

export interface EncodeResult {
  /** QV bytes (binary mode), always present. */
  payload: Uint8Array;
  image: EncodedImage;
  /** Format 4: standard AVIF file for <img>, Blob or fs (rewrapped). */
  avif?: Uint8Array;
  /** Format 5: the decoded picture (no browser decodes VVC). */
  rgba?: Rgba;
  /** Format 6: standalone minified SVG markup. */
  svg?: string;
  /** Parsed Layered SVG overlay when options.overlay was supplied. */
  overlay?: ParsedOverlay;
  qr: QrMatrix;
  /** URL-mode QR text, only when options.url is set. */
  text?: string;
}

export interface DecodedImage {
  /** 2 JPEG, 1 WebP, 3 AVIF, 4 AV1, 5 VVC, 6 SVG. */
  format: number;
  /** Undefined for format 5. */
  mime?: ImageMime;
  /** Displayable file (AV1 rewrapped as AVIF, SVG inflated as UTF-8); format 5: the stored bytes. */
  file: Uint8Array;
  /** Format 5: the decoded picture. */
  rgba?: Rgba;
  /** Format 6: the decompressed UTF-8 SVG markup. */
  svg?: string;
  /** Known for formats 3, 4, 5 and (when viewBox is present) 6. */
  width?: number;
  height?: number;
}

export interface Decoded {
  payload: Uint8Array;
  version: number;
  sections: Array<{ type: number; length: number }>;
  image?: DecodedImage;
  /** Parsed QV section 0x04 Layered SVG overlay, when present and supported. */
  overlay?: ParsedOverlay;
}

const EC_LEVEL: Record<EcLevel, number> = { L: 0, M: 1, Q: 2, H: 3 };
const EFFORT: Record<Effort, number> = { fast: 0, balanced: 1, max: 2, exhaustive: 3 };
const VVC_FORMAT = 5;
const VVC_EFFORTS: ReadonlySet<Effort> = new Set(['max', 'exhaustive']);
const IMAGE_OVERHEAD = 7;
const MAX_EDGE = 4096;

let engine: Promise<Engine> | undefined;
let vvcSources: { vvc?: WasmSource; vvdec?: WasmSource; sr?: Exclude<WasmSource, WebAssembly.Module> } = {};
let vvcEncoder: Promise<void> | undefined;
let vvcDecoder: Promise<(image: Uint8Array) => Rgba> | undefined;
let srWeightsPromise: Promise<Uint8Array> | undefined;
let srWebGpuPromise: Promise<WebGpuSpanRunner | null> | undefined;

/**
 * Idempotent. Defaults resolve `./pix2qr_core.wasm` and `./p2q_av1.wasm` next to
 * the module. `vvc`, `vvdec`, and `sr` (default `./p2q_vvc.wasm`, `./p2q_vvdec.wasm`,
 * `./span_ch48_x4.f16`) are only fetched when a search, payload, or SR call needs them.
 */
export function init(sources: {
  core?: WasmSource;
  av1?: WasmSource;
  vvc?: WasmSource;
  vvdec?: WasmSource;
  sr?: Exclude<WasmSource, WebAssembly.Module>;
} = {}): Promise<void> {
  vvcSources = {
    vvc: sources.vvc ?? vvcSources.vvc,
    vvdec: sources.vvdec ?? vvcSources.vvdec,
    sr: sources.sr ?? vvcSources.sr,
  };
  engine ??= Promise.all([
    compileWasm(sources.core ?? './pix2qr_core.wasm', import.meta.url),
    compileWasm(sources.av1 ?? './p2q_av1.wasm', import.meta.url),
  ]).then(([core, av1]) => instantiate(core, av1)).catch(error => {
    engine = undefined;
    throw error;
  });
  return engine.then(() => undefined);
}

async function ready(): Promise<Engine> {
  await init();
  return engine!;
}

async function readyVvc(core: Engine): Promise<void> {
  vvcEncoder ??= compileWasm(vvcSources.vvc ?? './p2q_vvc.wasm', import.meta.url)
    .then(module => core.attachVvc(module))
    .catch(error => {
      vvcEncoder = undefined;
      throw error;
    });
  return vvcEncoder;
}

function decodeVvc(image: Uint8Array): Promise<Rgba> {
  vvcDecoder ??= compileWasm(vvcSources.vvdec ?? './p2q_vvdec.wasm', import.meta.url)
    .then(instantiateVvdec)
    .catch(error => {
      vvcDecoder = undefined;
      throw error;
    });
  return vvcDecoder.then(decode => decode(image));
}

function validateRgba({ data, width, height }: Rgba): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      !(data instanceof Uint8Array || data instanceof Uint8ClampedArray) ||
      data.byteLength !== width * height * 4) {
    throw new RangeError('Invalid RGBA dimensions or buffer length');
  }
}

/** Fit an RGBA image into one QR: AV1/VVC still, or pure SVG-Only (Format 6) when `svgOnly: true`. */
export async function encode(rgba: Rgba, options: EncodeOptions = {}): Promise<EncodeResult> {
  if (options.svgOnly) {
    return encodeSvg(rgba, {
      ecLevel: options.ecLevel,
      effort: options.effort,
      url: options.url,
      maxBytes: options.maxBytes,
      mode: options.svgMode,
      overlay: options.overlay instanceof Uint8Array ? undefined : options.overlay,
      signal: options.signal,
    });
  }
  const { ecLevel = 'M', grayscale = false, effort = 'balanced', maxEdge = 384, url, maxBytes, overlay, signal } = options;
  const vvc = (options.vvc ?? true) && VVC_EFFORTS.has(effort);
  signal?.throwIfAborted();
  validateRgba(rgba);
  if (!isEcLevel(ecLevel)) throw new RangeError(`Unknown error correction level ${ecLevel}`);
  if (!Object.hasOwn(EFFORT, effort)) throw new RangeError(`Unknown effort ${effort}`);
  if (!Number.isInteger(maxEdge) || maxEdge < 1 || maxEdge > MAX_EDGE) {
    throw new RangeError(`maxEdge must be an integer from 1 to ${MAX_EDGE}`);
  }
  const urlCapacity = url === undefined ? Infinity : urlPayloadCapacity(url, ecLevel);
  if (url !== undefined && urlCapacity <= IMAGE_OVERHEAD) {
    throw new RangeError('The URL leaves no room for a photo');
  }
  if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes <= IMAGE_OVERHEAD)) {
    throw new RangeError(`maxBytes must be an integer above ${IMAGE_OVERHEAD}`);
  }

  let overlayBytes: Uint8Array | undefined;
  let parsedOverlay: ParsedOverlay | undefined;
  if (overlay !== undefined) {
    overlayBytes = overlay instanceof Uint8Array ? overlay : await packOverlay(overlay);
    parsedOverlay = (await parseOverlay(overlayBytes)) ?? undefined;
  }
  const overlayOverhead = overlayBytes ? 3 + overlayBytes.length : 0;
  const baseLimit = Math.min(urlCapacity, maxBytes ?? Infinity);
  const effectiveCap = Number.isFinite(baseLimit) ? baseLimit : PAYLOAD_CAPACITY[ecLevel];
  if (overlayOverhead > 0 && effectiveCap - overlayOverhead <= IMAGE_OVERHEAD) {
    throw new RangeError('The overlay leaves no room for a photo');
  }
  const maxPayload = overlayOverhead > 0
    ? effectiveCap - overlayOverhead
    : (Number.isFinite(baseLimit) ? baseLimit : 0); // 0: the QR capacity
  const core = await ready();
  if (vvc) await readyVvc(core);
  signal?.throwIfAborted();

  const encoded = core.encode(rgba.data, rgba.width, rgba.height, {
    ecLevel: EC_LEVEL[ecLevel], grayscale, effort: EFFORT[effort], maxEdge, maxPayload, vvc,
  });
  const imagePayload = encoded.payload;
  const bytes = imagePayload.slice(IMAGE_OVERHEAD);
  const payload = overlayBytes ? appendQvSection(imagePayload, SECTION_OVERLAY, overlayBytes) : imagePayload;
  const shown = encoded.format === VVC_FORMAT
    ? { rgba: await decodeVvc(bytes) }
    : { avif: core.imageFile(imagePayload)!.file };
  const text = url === undefined ? undefined : payloadToUrl(payload, url);
  signal?.throwIfAborted();
  return {
    payload,
    image: {
      format: encoded.format,
      bytes,
      width: encoded.width,
      height: encoded.height,
      chroma: encoded.chroma,
      quantizer: encoded.quantizer,
      score: encoded.score,
    },
    ...shown,
    ...(parsedOverlay ? { overlay: parsedOverlay } : {}),
    qr: text === undefined ? payloadToQr(payload, ecLevel) : urlToQr(text, ecLevel),
    ...(text === undefined ? {} : { text }),
  };
}

/**
 * Fit an RGBA image into a pure SVG-Only QR code (QV IMAGE Format 6: gradients,
 * <feGaussianBlur> filters, Lab K-means vector tracing, optional real <text>/icons/routes,
 * SVG micro-minimization, and raw DEFLATE). Zero raster <image> and zero WASM decoder needed.
 */
export async function encodeSvg(rgba: Rgba, options: EncodeSvgOptions = {}): Promise<EncodeResult> {
  const { ecLevel = 'M', effort = 'balanced', url, maxBytes, mode = 'auto', overlay, deflateRaw, signal } = options;
  signal?.throwIfAborted();
  validateRgba(rgba);
  if (!isEcLevel(ecLevel)) throw new RangeError(`Unknown error correction level ${ecLevel}`);
  if (!Object.hasOwn(EFFORT, effort)) throw new RangeError(`Unknown effort ${effort}`);
  const urlCapacity = url === undefined ? Infinity : urlPayloadCapacity(url, ecLevel);
  if (url !== undefined && urlCapacity <= IMAGE_OVERHEAD) {
    throw new RangeError('The URL leaves no room for a photo');
  }
  if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes <= IMAGE_OVERHEAD)) {
    throw new RangeError(`maxBytes must be an integer above ${IMAGE_OVERHEAD}`);
  }
  const baseLimit = Math.min(urlCapacity, maxBytes ?? Infinity);
  const payloadCap = Number.isFinite(baseLimit) ? baseLimit : PAYLOAD_CAPACITY[ecLevel];
  const maxImageBytes = payloadCap - IMAGE_OVERHEAD;

  const fitted = await fitSvgImage(rgba, { maxImageBytes, mode, effort, overlay, deflateRaw, signal });
  const payload = buildQvImagePayload(SVG_FORMAT, fitted.bytes);
  const text = url === undefined ? undefined : payloadToUrl(payload, url);
  signal?.throwIfAborted();
  return {
    payload,
    image: {
      format: SVG_FORMAT,
      bytes: fitted.bytes,
      width: fitted.width,
      height: fitted.height,
      chroma: '444',
      quantizer: fitted.shapeCount,
      score: fitted.score,
    },
    svg: fitted.svg,
    qr: text === undefined ? payloadToQr(payload, ecLevel) : urlToQr(text, ecLevel),
    ...(text === undefined ? {} : { text }),
  };
}

/** Bytes = QV payload. String = URL-mode QR text or any URL whose fragment is base42 QV. */
export async function decode(input: Uint8Array | string): Promise<Decoded> {
  const payload = typeof input === 'string' ? urlToPayload(input) : input;
  if (!payload) throw new CoreError(PxStatus.NotQv, 'urlToPayload');
  const core = await ready();
  const { version, sections } = core.inspect(payload);
  const image = core.imageFile(payload);
  if (image?.format === VVC_FORMAT) image.rgba = await decodeVvc(image.file);
  if (image?.format === SVG_FORMAT) {
    const decoded = await decodeSvgFormat6(image.file);
    image.file = decoded.file;
    image.svg = decoded.svg;
    if (decoded.width !== undefined && decoded.height !== undefined) {
      image.width = decoded.width;
      image.height = decoded.height;
    }
  }
  const overlaySection = findQvSection(payload, SECTION_OVERLAY);
  const overlay = overlaySection ? (await parseOverlay(overlaySection)) ?? undefined : undefined;
  return {
    payload,
    version,
    sections,
    ...(image ? { image } : {}),
    ...(overlay ? { overlay } : {}),
  };
}

async function loadSrWeights(): Promise<Uint8Array> {
  srWeightsPromise ??= wasmBytes(vvcSources.sr ?? './span_ch48_x4.f16', import.meta.url)
    .then(buf => (buf instanceof Uint8Array ? buf : new Uint8Array(buf as ArrayBuffer)))
    .catch(error => {
      srWeightsPromise = undefined;
      throw error;
    });
  return srWeightsPromise;
}

/**
 * Upscale a decoded RGBA image 4x using lazy-loaded fused SPAN-ch48 x4 (0.81 MB gz).
 * Uses pure WebGPU WGSL (~5-10 ms) when available and falls back seamlessly to
 * WASM SIMD128 in `pix2qr_core.wasm` (zero external runtime dependencies).
 */
export async function upscaleSr(
  rgba: Rgba,
  options: { preferWebGpu?: boolean } = {},
): Promise<Rgba & { backend: 'webgpu' | 'wasm' }> {
  validateRgba(rgba);
  const weights = await loadSrWeights();
  if (options.preferWebGpu !== false) {
    srWebGpuPromise ??= createWebGpuSpanRunner(weights).catch(() => null);
    const gpu = await srWebGpuPromise;
    if (gpu) {
      const data = await gpu.upscale(rgba.data, rgba.width, rgba.height);
      return { data, width: rgba.width * 4, height: rgba.height * 4, backend: 'webgpu' };
    }
  }
  const core = await ready();
  const out = core.srUpscale(rgba.data, rgba.width, rgba.height, weights);
  return { ...out, backend: 'wasm' };
}
