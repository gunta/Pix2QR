import { type Chroma, CoreError, type Engine, type ImageMime, instantiate, PxStatus } from './engine.js';
import { type EcLevel, isEcLevel, payloadToQr, type QrMatrix, urlPayloadCapacity, urlToQr } from './qr.js';
import { payloadToUrl, urlToPayload } from './url.js';
import { compileWasm, type WasmSource } from './wasm-source.js';

export { CoreError, PxStatus } from './engine.js';
export { maxBytesFor, PAYLOAD_CAPACITY, payloadToQr, type PrintBudget, type PrintSpec, urlToQr } from './qr.js';
export { payloadToUrl, urlToPayload } from './url.js';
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
  signal?: AbortSignal;
}

export interface EncodedImage {
  /** QV IMAGE format byte: 4 = bare AV1 still. */
  format: number;
  /** What is stored in the QR. */
  bytes: Uint8Array;
  width: number;
  height: number;
  chroma: Chroma;
  /** libaom quantizer, 0 to 63. */
  quantizer: number;
  /** SSIMULACRA2 of the reconstruction against the reference. */
  score: number;
}

export interface EncodeResult {
  /** QV bytes (binary mode), always present. */
  payload: Uint8Array;
  image: EncodedImage;
  /** Standard AVIF file for <img>, Blob or fs (rewrapped). */
  avif: Uint8Array;
  qr: QrMatrix;
  /** URL-mode QR text, only when options.url is set. */
  text?: string;
}

export interface DecodedImage {
  /** 2 JPEG, 1 WebP, 3 AVIF, 4 AV1. */
  format: number;
  mime: ImageMime;
  /** Displayable file (AV1 rewrapped as AVIF). */
  file: Uint8Array;
  /** Known for formats 3 and 4. */
  width?: number;
  height?: number;
}

export interface Decoded {
  payload: Uint8Array;
  version: number;
  sections: Array<{ type: number; length: number }>;
  image?: DecodedImage;
}

const EC_LEVEL: Record<EcLevel, number> = { L: 0, M: 1, Q: 2, H: 3 };
const EFFORT: Record<Effort, number> = { fast: 0, balanced: 1, max: 2, exhaustive: 3 };
const AV1_FORMAT = 4;
const IMAGE_OVERHEAD = 7;
const MAX_EDGE = 4096;

let engine: Promise<Engine> | undefined;

/** Idempotent. Defaults resolve `./pix2qr_core.wasm` and `./p2q_av1.wasm` next to the module. */
export function init(sources: { core?: WasmSource; av1?: WasmSource } = {}): Promise<void> {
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

function validateRgba({ data, width, height }: Rgba): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      !(data instanceof Uint8Array || data instanceof Uint8ClampedArray) ||
      data.byteLength !== width * height * 4) {
    throw new RangeError('Invalid RGBA dimensions or buffer length');
  }
}

/** Fit an RGBA image into one QR: the best-scoring AV1 still within the budget. */
export async function encode(rgba: Rgba, options: EncodeOptions = {}): Promise<EncodeResult> {
  const { ecLevel = 'M', grayscale = false, effort = 'balanced', maxEdge = 384, url, maxBytes, signal } = options;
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
  const limit = Math.min(urlCapacity, maxBytes ?? Infinity);
  const maxPayload = Number.isFinite(limit) ? limit : 0; // 0: the QR capacity
  const core = await ready();
  signal?.throwIfAborted();

  const encoded = core.encode(rgba.data, rgba.width, rgba.height, {
    ecLevel: EC_LEVEL[ecLevel], grayscale, effort: EFFORT[effort], maxEdge, maxPayload,
  });
  const { payload } = encoded;
  const avif = core.imageFile(payload)!.file;
  const text = url === undefined ? undefined : payloadToUrl(payload, url);
  signal?.throwIfAborted();
  return {
    payload,
    image: {
      format: AV1_FORMAT,
      bytes: payload.slice(IMAGE_OVERHEAD),
      width: encoded.width,
      height: encoded.height,
      chroma: encoded.chroma,
      quantizer: encoded.quantizer,
      score: encoded.score,
    },
    avif,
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
  return { payload, version, sections, ...(image ? { image } : {}) };
}
