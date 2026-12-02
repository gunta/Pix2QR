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

const MAX_VERSION = 40;
const MODE_BITS = 4;
const { BYTE, ALPHANUMERIC } = qrcodegen.QrSegment.Mode;

/** Data codewords in a symbol (ISO/IEC 18004 table 9). qrcodegen keeps its table private. */
function dataBits(version: number, ecLevel: EcLevel): number {
  const table = qrcodegen.QrCode as unknown as {
    getNumDataCodewords(version: number, ecc: qrcodegen.QrCode.Ecc): number;
  };
  return table.getNumDataCodewords(version, ECC[ecLevel]) * 8;
}

/** Largest binary-mode payload, in bytes, of a symbol `version` (default 40). */
export function payloadCapacity(ecLevel: EcLevel, version = MAX_VERSION): number {
  return Math.floor((dataBits(version, ecLevel) - MODE_BITS - BYTE.numCharCountBits(version)) / 8);
}

/** Largest binary-mode payload, in bytes, for each correction level. */
export const PAYLOAD_CAPACITY: Record<EcLevel, number> = {
  L: payloadCapacity('L'),
  M: payloadCapacity('M'),
  Q: payloadCapacity('Q'),
  H: payloadCapacity('H'),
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

/** Largest payload whose `${base}#${base42}` QR fits a symbol `version` (default 40). */
export function urlPayloadCapacity(base: string, ecLevel: EcLevel, version = MAX_VERSION): number {
  const prefixBits = MODE_BITS + BYTE.numCharCountBits(version)
    + 8 * utf8(`${base.split('#')[0]}#`).length;
  const available = dataBits(version, ecLevel) - prefixBits
    - MODE_BITS - ALPHANUMERIC.numCharCountBits(version);
  const countLimit = 2 ** ALPHANUMERIC.numCharCountBits(version) - 1;
  const bits = (length: number) => length > countLimit
    ? Infinity
    : 11 * Math.floor(length / 2) + 6 * (length % 2);
  let bytes = Math.max(0, Math.floor(available / 8.25));
  while (bytes > 0 && bits(base42Length(bytes)) > available) bytes--;
  while (bits(base42Length(bytes + 1)) <= available) bytes++;
  return bytes;
}

export interface PrintSpec {
  /** Printable width in printer dots, e.g. 576 for an M02S, 384 for a T02. */
  widthDots: number;
  /** Smallest module, in printer dots, the target camera reads. Default 4. */
  minDotsPerModule?: number;
  /** Quiet zone printed on each side, in modules. 0 when blank paper beyond the print width serves. Default 4. */
  quietZoneModules?: number;
  /** Cap on the version, for media where a measured limit is below the geometric one. Default 40. */
  maxVersion?: number;
  /** Default 'M'. */
  ecLevel?: EcLevel;
  /** Base URL for a URL-mode QR; omit for binary mode. */
  url?: string;
}

export interface PrintBudget {
  /** Pass as `encode`'s `maxBytes`. */
  maxBytes: number;
  version: number;
  dotsPerModule: number;
}

/**
 * The largest payload whose QR still prints with `minDotsPerModule` dots per
 * module. Phone cameras read by printed module size, not by bytes, so this
 * is the budget to scan reliably. Throws RangeError when no version fits.
 */
export function maxBytesFor(spec: PrintSpec): PrintBudget {
  const { widthDots, minDotsPerModule = 4, quietZoneModules = 4, maxVersion = MAX_VERSION, ecLevel = 'M', url } = spec;
  if (!isEcLevel(ecLevel)) throw new RangeError(`Unknown error correction level ${ecLevel}`);
  const dots = (version: number) => Math.floor(widthDots / (17 + 4 * version + 2 * quietZoneModules));
  let version = Math.min(Math.trunc(maxVersion), MAX_VERSION);
  while (version >= 1 && dots(version) < minDotsPerModule) version--;
  if (version < 1) throw new RangeError('No QR version prints that large at this width');
  const maxBytes = url === undefined ? payloadCapacity(ecLevel, version) : urlPayloadCapacity(url, ecLevel, version);
  return { maxBytes, version, dotsPerModule: dots(version) };
}
