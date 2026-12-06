import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import type { Rgba } from './index.js';
import { type EcLevel, isEcLevel } from './qr.js';
import { wasmBytes } from './wasm-source.js';

export interface QrRead {
  /** Raw content bytes: the QV payload of a binary QR. */
  bytes: Uint8Array;
  /** Content as text: the URL of a URL-mode QR. */
  text: string;
  /** The symbol's correction level, or null when the decoder cannot tell. */
  ecLevel: EcLevel | null;
}

let ready: Promise<unknown> | undefined;

function ecLevelOf(extra: string, reported: string): EcLevel | null {
  try {
    const level = (JSON.parse(extra || 'null') as { ECLevel?: unknown } | null)?.ECLevel;
    if (isEcLevel(level)) return level;
  } catch {
    // Older readers report the level only directly.
  }
  return isEcLevel(reported) ? reported : null;
}

/** Find one QR code in tightly packed RGBA. null means none was found. */
export async function readQr(rgba: Rgba): Promise<QrRead | null> {
  const { data, width, height } = rgba;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      data.byteLength !== width * height * 4) {
    throw new RangeError('Invalid RGBA dimensions or buffer length');
  }
  ready ??= wasmBytes('./zxing_reader.wasm', import.meta.url)
    .then(wasmBinary => prepareZXingModule({
      overrides: { wasmBinary: wasmBinary as ArrayBuffer }, fireImmediately: true,
    }))
    .catch(error => {
      ready = undefined;
      throw error;
    });
  await ready;
  const pixels = new Uint8ClampedArray(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  const results = await readBarcodes({ data: pixels, width, height, colorSpace: 'srgb' }, {
    formats: ['QRCode'],
    maxNumberOfSymbols: 1,
    tryHarder: true,
  });
  const qr = results.find(result => result.isValid && result.format === 'QRCode');
  return qr
    ? { bytes: new Uint8Array(qr.bytes), text: qr.text, ecLevel: ecLevelOf(qr.extra, qr.ecLevel) }
    : null;
}
