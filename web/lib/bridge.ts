import type { EncodeAvif } from './avif-encoder.js';
import { INITIAL_EDGE, type PhotoPixels, validatePhoto } from './image-adapter.js';
import type { EcLevel } from './qr-generate.js';

export enum PxStatus {
  Ok = 0,
  NotQv = 1,
  BadVersion = 2,
  NoImageSection = 3,
  Malformed = 4,
  TooLarge = 5,
  Encoder = 6,
  InvalidArgument = 7,
  BufferTooSmall = 8,
}

export interface EncodeOptions {
  strategy?: 'quality' | 'resolution';
  grayscale?: boolean;
  ecLevel?: EcLevel;
}

export interface FittedPhoto {
  width: number;
  height: number;
  quality: number;
  resolutionAdjusted: boolean;
  qualityAdjusted: boolean;
  grayscale: boolean;
  encodedBytes: number;
  payloadBytes: number;
  capacity: number;
}

export interface EncodedPhoto {
  fitted: FittedPhoto;
  payload: Uint8Array<ArrayBuffer>;
  avif: Uint8Array<ArrayBuffer>;
}

export class CoreError extends Error {
  constructor(readonly status: PxStatus, operation: string, options?: ErrorOptions) {
    super(`${operation} failed (status ${status})`, options);
    this.name = 'CoreError';
  }
}

interface CoreExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  px_payload_capacity(ecLevel: number): number;
  px_encode_photo(rgba: number, width: number, height: number, options: number,
    payload: number, outLen: number, result: number): PxStatus;
  px_extract_image(payload: number, length: number, out: number,
    outLen: number, format: number): PxStatus;
}

const EC_LEVEL: Record<EcLevel, number> = { L: 0, M: 1, Q: 2, H: 3 };
const AVIF_FORMAT = 3;
const INITIAL_QUALITY = 85; // First rung in the core's fit ladder.
const WASM_PAGE_BYTES = 64 * 1024;
const RGBA_BYTES = INITIAL_EDGE * INITIAL_EDGE * 4;

export async function loadCore(encode: EncodeAvif) {
  const response = await fetch(new URL('./pix2qr_core.wasm', import.meta.url));
  if (!response.ok) throw new Error(`Core WASM HTTP ${response.status}`);

  let memory: WebAssembly.Memory;
  let encoderError: unknown;
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {
    env: {
      avifenc_encode(rgba: number, width: number, height: number, quality: number,
        grayscale: number, out: number, outLen: number): PxStatus {
        try {
          const view = new DataView(memory.buffer);
          const capacity = view.getUint32(outLen, true);
          const pixels = new Uint8Array(memory.buffer, rgba, width * height * 4);
          const encoded = encode(pixels, width, height, quality, grayscale === 1);
          if (!encoded?.length) throw new Error('AVIF encoder returned no bytes');
          view.setUint32(outLen, encoded.length, true);
          if (encoded.length > capacity) return PxStatus.BufferTooSmall;
          new Uint8Array(memory.buffer, out, encoded.length).set(encoded);
          return PxStatus.Ok;
        } catch (error) {
          encoderError = error;
          return PxStatus.Encoder;
        }
      },
    },
  });
  const core = instance.exports as CoreExports;
  memory = core.memory;
  const maxCapacity = core.px_payload_capacity(EC_LEVEL.L);

  // Reserve host-owned pages before calls that allocate, as in the unit 3
  // spike. The Rust allocator uses its linker heap and pages it grows itself.
  // wasm32 struct sizes from px.h: options 8, size_t 4, result 20, format 1.
  const pages = Math.ceil((RGBA_BYTES + 8 + 4 + 20 + 1 + 2 * maxCapacity) / WASM_PAGE_BYTES);
  const rgba = memory.grow(pages) * WASM_PAGE_BYTES;
  const options = rgba + RGBA_BYTES;
  const outLen = options + 8;
  const result = outLen + 4;
  const format = result + 20;
  const payload = format + 1;
  const image = payload + maxCapacity;

  return {
    encodePhoto(photo: PhotoPixels, {
      strategy = 'quality', grayscale = false, ecLevel = 'M',
    }: EncodeOptions = {}): EncodedPhoto {
      validatePhoto(photo);
      const ec = EC_LEVEL[ecLevel];
      const capacity = core.px_payload_capacity(ec);
      if (ec === undefined || capacity === 0) {
        throw new CoreError(PxStatus.InvalidArgument, 'px_payload_capacity');
      }

      const { data, width, height } = photo;
      new Uint8Array(memory.buffer, rgba, data.byteLength).set(data);
      let view = new DataView(memory.buffer);
      view.setUint8(options, strategy === 'resolution' ? 1 : 0);
      view.setUint8(options + 1, grayscale ? 1 : 0);
      view.setUint8(options + 2, ec);
      view.setUint32(options + 4, INITIAL_EDGE, true);
      view.setUint32(outLen, capacity, true);
      encoderError = undefined;
      const status = core.px_encode_photo(rgba, width, height, options, payload, outLen, result);
      if (status !== PxStatus.Ok) {
        throw new CoreError(status, 'px_encode_photo', { cause: encoderError });
      }

      // Rust may grow memory during either C call, invalidating existing views.
      view = new DataView(memory.buffer);
      const fittedWidth = view.getUint32(result, true);
      const fittedHeight = view.getUint32(result + 4, true);
      const quality = view.getUint8(result + 8);
      const encodedBytes = view.getUint32(result + 12, true);
      const payloadBytes = view.getUint32(result + 16, true);
      if (payloadBytes > capacity || payloadBytes !== view.getUint32(outLen, true)) {
        throw new Error('Unexpected core payload length');
      }

      view.setUint32(outLen, capacity, true);
      const extracted = core.px_extract_image(payload, payloadBytes, image, outLen, format);
      if (extracted !== PxStatus.Ok) throw new CoreError(extracted, 'px_extract_image');
      view = new DataView(memory.buffer);
      if (view.getUint8(format) !== AVIF_FORMAT || view.getUint32(outLen, true) !== encodedBytes ||
          encodedBytes < 1 || encodedBytes > capacity) {
        throw new Error('Unexpected core image format or length');
      }

      return {
        fitted: {
          width: fittedWidth, height: fittedHeight, quality, encodedBytes, payloadBytes, capacity,
          resolutionAdjusted: fittedWidth !== width || fittedHeight !== height,
          qualityAdjusted: quality < INITIAL_QUALITY,
          grayscale,
        },
        payload: new Uint8Array(memory.buffer, payload, payloadBytes).slice(),
        avif: new Uint8Array(memory.buffer, image, encodedBytes).slice(),
      };
    },
  };
}
