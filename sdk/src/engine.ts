// Instantiates pix2qr_core.wasm and the encoders and connects them. The core
// imports p2q_av1_encode and p2q_vvc_encode with pointers into its own memory;
// each bridge copies pixels, coded bytes and the reconstruction between the
// two memories. p2q_vvc.wasm is attached later, only when a search needs it.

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

export class CoreError extends Error {
  constructor(readonly status: PxStatus, operation: string, options?: ErrorOptions) {
    super(`${operation} failed (status ${PxStatus[status] ?? status})`, options);
    this.name = 'CoreError';
  }
}

export type Chroma = '420' | '444' | '400';
export type ImageMime = 'image/avif' | 'image/webp' | 'image/jpeg' | 'image/svg+xml';

export interface CoreEncodeOptions {
  ecLevel: number;
  grayscale: boolean;
  effort: number;
  /** Also search VVC (format 5); the VVC encoder must be attached. */
  vvc: boolean;
  maxEdge: number;
  maxPayload: number;
}

export interface CoreEncoded {
  /** QV IMAGE format: 4 = AV1, 5 = VVC. */
  format: number;
  payload: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  chroma: Chroma;
  quantizer: number;
  score: number;
}

export interface CoreImageFile {
  format: number;
  /** Format 5, filled in by the SDK. */
  rgba?: { data: Uint8Array | Uint8ClampedArray; width: number; height: number };
  /** Format 6 (SVG-only): decompressed UTF-8 SVG markup, filled in by the SDK. */
  svg?: string;
  /** Undefined for format 5, which no browser displays; decode it with decodeVvc. */
  mime?: ImageMime;
  file: Uint8Array<ArrayBuffer>;
  width?: number;
  height?: number;
}

interface CoreExports {
  memory: WebAssembly.Memory;
  px_alloc(len: number): number;
  px_free(ptr: number, len: number): void;
  px_payload_capacity(ecLevel: number): number;
  px_encode_photo(rgba: number, width: number, height: number, options: number,
    out: number, outLen: number, result: number): PxStatus;
  px_parse_payload(data: number, len: number, info: number): PxStatus;
  px_image_file(data: number, len: number, out: number, outLen: number, info: number): PxStatus;
  px_sr_upscale(rgba: number, width: number, height: number, weights: number, weightsLen: number,
    out: number, outLen: number): PxStatus;
}

type EncodeFn = (rgba: number, width: number, height: number, quantizer: number, speed: number,
  options: number, out: number, outCap: number, recon: number) => number;

interface EncoderExports {
  memory: WebAssembly.Memory;
  _initialize?(): void;
  malloc(len: number): number;
  free(ptr: number): void;
  p2q_av1_encode?: EncodeFn;
  p2q_vvc_encode?: EncodeFn;
}

interface VvdecExports {
  memory: WebAssembly.Memory;
  _initialize?(): void;
  malloc(len: number): number;
  free(ptr: number): void;
  p2q_vvc_dims(data: number, len: number): number;
  p2q_vvc_decode(data: number, len: number, rgba: number, rgbaCap: number): number;
}

// wasm32 layouts from core/include/px.h.
const OPTIONS_BYTES = 12; // u8 color_mode, u8 ec_level, u8 effort, u8 codecs, u32 max_edge, u32 max_payload
const RESULT_BYTES = 24; // u32 width, u32 height, u8 chroma, u8 quantizer, u8 format, f32 score, 2 x size_t
const IMAGE_INFO_BYTES = 12; // u8 format, u32 width, u32 height
const INFO_BYTES = 12; // u8 version, size_t section_count, pointer
const SECTION_BYTES = 8; // u8 kind, size_t value_len
const SIZE_BYTES = 4;
const CODEC_VVC = 2; // PxEncodeOptions.codecs bit
const CHROMA: Chroma[] = ['420', '400', '444']; // core chroma byte order
const MIME: Record<number, ImageMime> = {
  1: 'image/webp', 2: 'image/jpeg', 3: 'image/avif', 4: 'image/avif', 6: 'image/svg+xml',
};

const bytes = (memory: WebAssembly.Memory, at: number, length: number) =>
  new Uint8Array(memory.buffer, at, length);

/** Instantiate a standalone Emscripten module: every WASI import it declares gets a stub. */
async function instantiateStandalone(module: WebAssembly.Module): Promise<WebAssembly.Exports> {
  let memory: WebAssembly.Memory | undefined;
  const view = () => new DataView(memory!.buffer);
  const wasi: Record<string, (...args: number[]) => number> = {
    environ_sizes_get(count, size) { view().setUint32(count, 0, true); view().setUint32(size, 0, true); return 0; },
    clock_time_get(_id, _precision, out) {
      view().setBigUint64(out, BigInt(Math.round(performance.now() * 1e6)), true);
      return 0;
    },
  };
  const imports: Record<string, Record<string, (...args: number[]) => number | void>> = {
    env: { emscripten_notify_memory_growth() {} },
    wasi_snapshot_preview1: {},
  };
  for (const { module: from, name } of WebAssembly.Module.imports(module)) {
    if (from === 'wasi_snapshot_preview1') imports[from][name] = wasi[name] ?? (() => 0);
  }
  const { exports } = await WebAssembly.instantiate(module, imports);
  memory = exports.memory as WebAssembly.Memory;
  (exports._initialize as (() => void) | undefined)?.();
  return exports;
}

export type Engine = Awaited<ReturnType<typeof instantiate>>;

export async function instantiate(coreModule: WebAssembly.Module, av1Module: WebAssembly.Module) {
  const av1 = await instantiateStandalone(av1Module) as unknown as EncoderExports;
  let vvc: EncoderExports | undefined;

  let core: CoreExports;
  let encoderError: unknown;

  /** A core import that runs `name` in an encoder module, copying through its own scratch block. */
  function bridge(name: 'p2q_av1_encode' | 'p2q_vvc_encode', encoder: () => EncoderExports | undefined): EncodeFn {
    let scratch = 0;
    let scratchBytes = 0;
    return (rgba, width, height, quantizer, speed, options, out, outCap, recon) => {
      try {
        const module = encoder();
        const encode = module?.[name];
        if (!module || !encode) throw new Error(`${name} is not loaded`);
        const pixels = width * height * 4;
        const needed = 2 * pixels + outCap;
        if (needed > scratchBytes) {
          if (scratch) module.free(scratch);
          scratch = module.malloc(needed);
          scratchBytes = scratch ? needed : 0;
          if (!scratch) throw new Error(`${name} memory is exhausted`);
        }
        const input = scratch;
        const reconstruction = input + pixels;
        const output = reconstruction + pixels;
        bytes(module.memory, input, pixels).set(bytes(core.memory, rgba, pixels));
        const result = encode(input, width, height, quantizer, speed, options,
          output, outCap, recon ? reconstruction : 0);
        if (result !== 0 && recon) {
          bytes(core.memory, recon, pixels).set(bytes(module.memory, reconstruction, pixels));
        }
        if (result > 0) bytes(core.memory, out, result).set(bytes(module.memory, output, result));
        return result;
      } catch (error) {
        encoderError = error;
        return 0;
      }
    };
  }

  const { exports } = await WebAssembly.instantiate(coreModule, {
    env: { p2q_av1_encode: bridge('p2q_av1_encode', () => av1), p2q_vvc_encode: bridge('p2q_vvc_encode', () => vvc) },
  });
  core = exports as unknown as CoreExports;

  /** Run `use` with `len` bytes of core memory, then zero and release them. */
  function withBlock<T>(len: number, use: (at: number) => T): T {
    const at = core.px_alloc(len);
    if (!at) throw new Error('Pix2QR core memory is exhausted');
    try {
      return use(at);
    } finally {
      bytes(core.memory, at, len).fill(0);
      core.px_free(at, len);
    }
  }

  function withPayload<T>(payload: Uint8Array, use: (data: number) => T): T {
    // A zero-length block is still a valid, distinct allocation.
    return withBlock(Math.max(1, payload.byteLength), data => {
      bytes(core.memory, data, payload.byteLength).set(payload);
      return use(data);
    });
  }

  const view = () => new DataView(core.memory.buffer);

  return {
    payloadCapacity: (ecLevel: number) => core.px_payload_capacity(ecLevel),

    /** Attach p2q_vvc.wasm; encode() may then search VVC. */
    async attachVvc(module: WebAssembly.Module) {
      vvc ??= await instantiateStandalone(module) as unknown as EncoderExports;
    },

    encode(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number,
      options: CoreEncodeOptions): CoreEncoded {
      const capacity = core.px_payload_capacity(options.ecLevel);
      const fixed = OPTIONS_BYTES + SIZE_BYTES + RESULT_BYTES;
      return withBlock(rgba.byteLength, input => withBlock(fixed + capacity, block => {
        const optionsAt = block;
        const outLen = optionsAt + OPTIONS_BYTES;
        const result = outLen + SIZE_BYTES;
        const out = result + RESULT_BYTES;
        bytes(core.memory, input, rgba.byteLength).set(rgba);
        let data = view();
        data.setUint8(optionsAt, options.grayscale ? 1 : 0);
        data.setUint8(optionsAt + 1, options.ecLevel);
        data.setUint8(optionsAt + 2, options.effort);
        data.setUint8(optionsAt + 3, options.vvc ? CODEC_VVC : 0);
        data.setUint32(optionsAt + 4, options.maxEdge, true);
        data.setUint32(optionsAt + 8, options.maxPayload, true);
        data.setUint32(outLen, capacity, true);
        encoderError = undefined;
        const status = core.px_encode_photo(input, width, height, optionsAt, out, outLen, result);
        if (status !== PxStatus.Ok) {
          throw new CoreError(status, 'px_encode_photo', { cause: encoderError });
        }
        // The core may grow memory during the call, detaching earlier views.
        data = view();
        const payloadLen = data.getUint32(result + 20, true);
        return {
          format: data.getUint8(result + 10),
          payload: bytes(core.memory, out, payloadLen).slice(),
          width: data.getUint32(result, true),
          height: data.getUint32(result + 4, true),
          chroma: CHROMA[data.getUint8(result + 8)],
          quantizer: data.getUint8(result + 9),
          score: data.getFloat32(result + 12, true),
        };
      }));
    },

    inspect(payload: Uint8Array): { version: number; sections: Array<{ type: number; length: number }> } {
      return withPayload(payload, data => withBlock(INFO_BYTES, info => {
        view().setUint32(info + 8, 0, true);
        const query = core.px_parse_payload(data, payload.byteLength, info);
        if (query !== PxStatus.Ok && query !== PxStatus.BufferTooSmall) {
          throw new CoreError(query, 'px_parse_payload');
        }
        const count = view().getUint32(info + 4, true);
        return withBlock(Math.max(1, count * SECTION_BYTES), sections => {
          const setup = view();
          setup.setUint32(info + 4, count, true);
          setup.setUint32(info + 8, sections, true);
          const status = core.px_parse_payload(data, payload.byteLength, info);
          if (status !== PxStatus.Ok) throw new CoreError(status, 'px_parse_payload');
          const read = view();
          return {
            version: read.getUint8(info),
            sections: Array.from({ length: count }, (_, index) => ({
              type: read.getUint8(sections + index * SECTION_BYTES),
              length: read.getUint32(sections + index * SECTION_BYTES + 4, true),
            })),
          };
        });
      }));
    },

    /** The first IMAGE as a displayable file, or undefined when there is none. */
    imageFile(payload: Uint8Array): CoreImageFile | undefined {
      return withPayload(payload, data => withBlock(SIZE_BYTES + IMAGE_INFO_BYTES, block => {
        const outLen = block;
        const info = block + SIZE_BYTES;
        const query = core.px_image_file(data, payload.byteLength, 0, outLen, info);
        if (query === PxStatus.NoImageSection) return undefined;
        if (query !== PxStatus.BufferTooSmall) throw new CoreError(query, 'px_image_file');
        const length = view().getUint32(outLen, true);
        return withBlock(length, out => {
          const status = core.px_image_file(data, payload.byteLength, out, outLen, info);
          if (status !== PxStatus.Ok) throw new CoreError(status, 'px_image_file');
          const read = view();
          const format = read.getUint8(info);
          const width = read.getUint32(info + 4, true);
          const height = read.getUint32(info + 8, true);
          return {
            format,
            mime: MIME[format],
            file: bytes(core.memory, out, length).slice(),
            ...(width && height ? { width, height } : {}),
          };
        });
      }));
    },
    /** Upscale RGBA 4x with fused SPAN-ch48 x4 (WASM SIMD128 fallback). */
    srUpscale(
      rgba: Uint8Array | Uint8ClampedArray,
      width: number,
      height: number,
      weights: Uint8Array,
    ): { data: Uint8Array<ArrayBuffer>; width: number; height: number } {
      const outW = width * 4;
      const outH = height * 4;
      const outLen = outW * outH * 4;
      return withBlock(rgba.byteLength, inAt =>
        withBlock(weights.byteLength, wAt =>
          withBlock(outLen, outAt => {
            bytes(core.memory, inAt, rgba.byteLength).set(rgba);
            bytes(core.memory, wAt, weights.byteLength).set(weights);
            const status = core.px_sr_upscale(inAt, width, height, wAt, weights.byteLength, outAt, outLen);
            if (status !== PxStatus.Ok) throw new CoreError(status, 'px_sr_upscale');
            return { data: bytes(core.memory, outAt, outLen).slice(), width: outW, height: outH };
          }),
        ),
      );
    },
  };
}

/** p2q_vvdec.wasm: decode a format-5 image (no browser decodes VVC) to RGBA. */
export async function instantiateVvdec(module: WebAssembly.Module) {
  const vvdec = await instantiateStandalone(module) as unknown as VvdecExports;
  return (image: Uint8Array): { data: Uint8Array<ArrayBuffer>; width: number; height: number } => {
    const at = vvdec.malloc(Math.max(1, image.byteLength));
    try {
      bytes(vvdec.memory, at, image.byteLength).set(image);
      const dims = vvdec.p2q_vvc_dims(at, image.byteLength);
      if (!dims) throw new CoreError(PxStatus.Malformed, 'p2q_vvc_dims');
      const width = dims >>> 16;
      const height = dims & 0xffff;
      const length = width * height * 4;
      const out = vvdec.malloc(length);
      try {
        if (vvdec.p2q_vvc_decode(at, image.byteLength, out, length) !== 1) {
          throw new CoreError(PxStatus.Malformed, 'p2q_vvc_decode');
        }
        return { data: bytes(vvdec.memory, out, length).slice(), width, height };
      } finally {
        vvdec.free(out);
      }
    } finally {
      vvdec.free(at);
    }
  };
}
