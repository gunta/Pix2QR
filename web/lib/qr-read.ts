import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import type { EcLevel } from './qr-generate.js';
import { loadWasm } from './wasm-bytes.js';

/** Tightly packed RGBA at the resolution of the source QR image. */
export interface QrPixels {
  data: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
}

export interface QrReadResult {
  payload: Uint8Array<ArrayBuffer>;
  /** The source symbol's level, or null if the decoder could not report it. */
  ecLevel: EcLevel | null;
}

export type QrReadReply = { ok: true; result: QrReadResult | null } |
  { ok: false; message: string };

let ready: Promise<unknown> | undefined;

function isEcLevel(level: unknown): level is EcLevel {
  return level === 'L' || level === 'M' || level === 'Q' || level === 'H';
}

function ecLevelFromMetadata(extra: string, reported: string): EcLevel | null {
  if (extra) {
    try {
      const level = (JSON.parse(extra) as { ECLevel?: unknown } | null)?.ECLevel;
      if (isEcLevel(level)) return level;
    } catch {
      // Older readers also expose the level directly.
    }
  }
  return isEcLevel(reported) ? reported : null;
}

/** Decode raw byte content without converting it to text. null means no QR was found. */
export async function readQr(pixels: QrPixels): Promise<QrReadResult | null> {
  const { data, width, height } = pixels;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      data.byteLength !== width * height * 4) {
    throw new RangeError('Invalid RGBA dimensions or buffer length');
  }
  ready ??= loadWasm(new URL('./zxing_reader.wasm', import.meta.url)).then(wasmBinary =>
    prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true }));
  await ready;
  const results = await readBarcodes({ data, width, height, colorSpace: 'srgb' }, {
    formats: ['QRCode'],
    maxNumberOfSymbols: 1,
    tryHarder: true,
  });
  const qr = results.find(result => result.isValid && result.format === 'QRCode');
  return qr ? {
    payload: new Uint8Array(qr.bytes),
    ecLevel: ecLevelFromMetadata(qr.extra, qr.ecLevel),
  } : null;
}
