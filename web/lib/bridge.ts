import type { EncodeAvif } from './avif-encoder.js';
import { INITIAL_EDGE, type PhotoPixels, validatePhoto } from './image-adapter.js';
import type { EcLevel } from './qr-generate.js';
import { loadWasm } from './wasm-bytes.js';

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

export interface PayloadInfo {
  version: number;
  sections: Array<{ type: number; length: number }>;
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
  px_parse_payload(payload: number, length: number, info: number): PxStatus;
  px_extract_image(payload: number, length: number, out: number,
    outLen: number, format: number): PxStatus;
}

const EC_LEVEL: Record<EcLevel, number> = { L: 0, M: 1, Q: 2, H: 3 };
const AVIF_FORMAT = 3;
const INITIAL_QUALITY = 85; // First rung in the core's fit ladder.
const WASM_PAGE_BYTES = 64 * 1024;
const RGBA_BYTES = INITIAL_EDGE * INITIAL_EDGE * 4;
const INFO_BYTES = 12; // PxInfo in wasm32: u8 + padding, size_t, pointer.
const SECTION_BYTES = 8; // PxSectionInfo in wasm32: u8 + padding, size_t.

export async function loadCore(encode?: EncodeAvif) {
  const wasm = await loadWasm(new URL('./pix2qr_core.wasm', import.meta.url));
  let memory: WebAssembly.Memory;
  let encoderError: unknown;
  const { instance } = await WebAssembly.instantiate(wasm, {
    env: {
      avifenc_encode(rgba: number, width: number, height: number, quality: number,
        grayscale: number, out: number, outLen: number): PxStatus {
        if (!encode) return PxStatus.Encoder;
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
  const encodePages = encode
    ? Math.ceil((RGBA_BYTES + 8 + 4 + 20 + 1 + 2 * maxCapacity) / WASM_PAGE_BYTES) : 0;
  const rgba = encodePages ? memory.grow(encodePages) * WASM_PAGE_BYTES : 0;
  const options = rgba + RGBA_BYTES;
  const outLen = options + 8;
  const result = outLen + 4;
  const format = result + 20;
  const payload = format + 1;
  const image = payload + maxCapacity;

  let readBase = 0;
  let readCapacity = 0;
  function reserveReadBytes(length: number): number {
    if (length > readCapacity) {
      const pages = Math.ceil(length / WASM_PAGE_BYTES);
      readBase = memory.grow(pages) * WASM_PAGE_BYTES;
      readCapacity = pages * WASM_PAGE_BYTES;
    }
    return readBase;
  }

  return {
    inspect(bytes: Uint8Array): PayloadInfo {
      const length = bytes.byteLength;
      const query = reserveReadBytes(INFO_BYTES + length);
      let sectionCount: number;
      try {
        const data = query + INFO_BYTES;
        new Uint8Array(memory.buffer, data, length).set(bytes);
        new DataView(memory.buffer).setUint32(query + 8, 0, true);
        const status = core.px_parse_payload(data, length, query);
        if (status !== PxStatus.Ok && status !== PxStatus.BufferTooSmall) {
          throw new CoreError(status, 'px_parse_payload');
        }
        const view = new DataView(memory.buffer);
        if (status === PxStatus.Ok) return { version: view.getUint8(query), sections: [] };
        sectionCount = view.getUint32(query + 4, true);
      } finally {
        new Uint8Array(memory.buffer, query, INFO_BYTES + length).fill(0);
      }

      const dataOffset = INFO_BYTES + sectionCount * SECTION_BYTES;
      const info = reserveReadBytes(dataOffset + length);
      const sections = info + INFO_BYTES;
      const data = info + dataOffset;
      try {
        new Uint8Array(memory.buffer, data, length).set(bytes);
        let view = new DataView(memory.buffer);
        view.setUint32(info + 4, sectionCount, true);
        view.setUint32(info + 8, sections, true);
        const status = core.px_parse_payload(data, length, info);
        if (status !== PxStatus.Ok) throw new CoreError(status, 'px_parse_payload');
        view = new DataView(memory.buffer);
        return {
          version: view.getUint8(info),
          sections: Array.from({ length: sectionCount }, (_, index) => {
            const entry = sections + index * SECTION_BYTES;
            return { type: view.getUint8(entry), length: view.getUint32(entry + 4, true) };
          }),
        };
      } finally {
        new Uint8Array(memory.buffer, info, dataOffset + length).fill(0);
      }
    },

    extractImage(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
      const length = bytes.byteLength;
      // The extracted image is a slice of the payload, so it fits in length bytes.
      const scratchBytes = 5 + 2 * length;
      const size = reserveReadBytes(scratchBytes);
      const imageFormat = size + 4;
      const data = imageFormat + 1;
      const output = data + length;
      try {
        new Uint8Array(memory.buffer, data, length).set(bytes);
        new DataView(memory.buffer).setUint32(size, length, true);
        const status = core.px_extract_image(data, length, output, size, imageFormat);
        if (status !== PxStatus.Ok) throw new CoreError(status, 'px_extract_image');
        const view = new DataView(memory.buffer);
        const imageLength = view.getUint32(size, true);
        if (view.getUint8(imageFormat) !== AVIF_FORMAT || imageLength < 1 || imageLength > length) {
          throw new CoreError(PxStatus.Malformed, 'px_extract_image');
        }
        return new Uint8Array(memory.buffer, output, imageLength).slice();
      } finally {
        new Uint8Array(memory.buffer, size, scratchBytes).fill(0);
      }
    },

    encodePhoto(photo: PhotoPixels, {
      strategy = 'quality', grayscale = false, ecLevel = 'M',
    }: EncodeOptions = {}): EncodedPhoto {
      if (!encode) throw new CoreError(PxStatus.Encoder, 'px_encode_photo');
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
