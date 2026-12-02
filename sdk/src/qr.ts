import { base42Length } from './url.js';
import { qrcodegen } from './vendor/qrcodegen.js';

export type EcLevel = 'L' | 'M' | 'Q' | 'H';

export interface QrMatrix {
  size: number;
  /** Row-major, 1 = dark. */
  modules: Uint8Array;
  version: number;
  ecLevel: EcLevel;
}

const ECC: Record<EcLevel, qrcodegen.QrCode.Ecc> = {
  L: qrcodegen.QrCode.Ecc.LOW,
  M: qrcodegen.QrCode.Ecc.MEDIUM,
  Q: qrcodegen.QrCode.Ecc.QUARTILE,
  H: qrcodegen.QrCode.Ecc.HIGH,
};

/** Data codewords in a version 40 symbol (ISO/IEC 18004 table 9). */
const DATA_CODEWORDS: Record<EcLevel, number> = { L: 2956, M: 2334, Q: 1666, H: 1276 };
// Segment headers in versions 27 to 40: 4 mode bits plus the count field.
const BYTE_HEADER_BITS = 4 + 16;
const ALPHANUMERIC_HEADER_BITS = 4 + 13;

/** Largest binary-mode payload, in bytes, for each correction level. */
export const PAYLOAD_CAPACITY: Record<EcLevel, number> = {
  L: Math.floor((DATA_CODEWORDS.L * 8 - BYTE_HEADER_BITS) / 8),
  M: Math.floor((DATA_CODEWORDS.M * 8 - BYTE_HEADER_BITS) / 8),
  Q: Math.floor((DATA_CODEWORDS.Q * 8 - BYTE_HEADER_BITS) / 8),
  H: Math.floor((DATA_CODEWORDS.H * 8 - BYTE_HEADER_BITS) / 8),
};

export function isEcLevel(level: unknown): level is EcLevel {
  return level === 'L' || level === 'M' || level === 'Q' || level === 'H';
}

function toMatrix(segments: qrcodegen.QrSegment[], ecLevel: EcLevel): QrMatrix {
  if (!isEcLevel(ecLevel)) throw new RangeError(`Unknown error correction level ${ecLevel}`);
  // Fix the requested level even if a higher one fits in the same version.
  const qr = qrcodegen.QrCode.encodeSegments(segments, ECC[ecLevel], 1, 40, -1, false);
  const modules = new Uint8Array(qr.size * qr.size);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) modules[y * qr.size + x] = qr.getModule(x, y) ? 1 : 0;
  }
  return { size: qr.size, modules, version: qr.version, ecLevel };
}

/** A byte-mode QR holding `payload`. Throws RangeError when it does not fit. */
export function payloadToQr(payload: Uint8Array, ecLevel: EcLevel = 'M'): QrMatrix {
  return toMatrix([qrcodegen.QrSegment.makeBytes(Array.from(payload))], ecLevel);
}

const utf8 = (text: string) => Array.from(new TextEncoder().encode(text));

/**
 * A QR holding URL text: the base up to `#` in byte mode, the fragment in
 * alphanumeric mode when it is alphanumeric (as base42 is).
 */
export function urlToQr(text: string, ecLevel: EcLevel = 'M'): QrMatrix {
  const split = text.indexOf('#') + 1;
  const fragment = text.slice(split);
  const segments = split && qrcodegen.QrSegment.isAlphanumeric(fragment)
    ? [qrcodegen.QrSegment.makeBytes(utf8(text.slice(0, split))),
      qrcodegen.QrSegment.makeAlphanumeric(fragment)]
    : [qrcodegen.QrSegment.makeBytes(utf8(text))];
  return toMatrix(segments, ecLevel);
}

/** Largest payload whose `${base}#${base42}` QR fits a version 40 symbol. */
export function urlPayloadCapacity(base: string, ecLevel: EcLevel): number {
  const prefixBits = BYTE_HEADER_BITS + 8 * utf8(`${base.split('#')[0]}#`).length;
  const available = DATA_CODEWORDS[ecLevel] * 8 - prefixBits - ALPHANUMERIC_HEADER_BITS;
  let bytes = Math.max(0, Math.floor(available / 8.25));
  const bits = (length: number) => 11 * Math.floor(length / 2) + 6 * (length % 2);
  while (bytes > 0 && bits(base42Length(bytes)) > available) bytes--;
  while (bits(base42Length(bytes + 1)) <= available) bytes++;
  return bytes;
}
