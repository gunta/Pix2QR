import { qrcodegen } from './vendor/qrcodegen.js';

export type EcLevel = 'L' | 'M' | 'Q' | 'H';

const ECC: Record<EcLevel, qrcodegen.QrCode.Ecc> = {
  L: qrcodegen.QrCode.Ecc.LOW,
  M: qrcodegen.QrCode.Ecc.MEDIUM,
  Q: qrcodegen.QrCode.Ecc.QUARTILE,
  H: qrcodegen.QrCode.Ecc.HIGH,
};

export interface QrMatrix {
  version: number;
  size: number;
  ecLevel: EcLevel;
  modules: Uint8Array<ArrayBuffer>;
}

export function payloadToQr(payload: Uint8Array, ecLevel: EcLevel = 'M'): QrMatrix {
  const segment = qrcodegen.QrSegment.makeBytes(Array.from(payload));
  // Fix the requested EC level even if a higher one fits in the same version.
  const qr = qrcodegen.QrCode.encodeSegments([segment], ECC[ecLevel], 1, 40, -1, false);
  const modules = new Uint8Array(qr.size * qr.size);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      modules[y * qr.size + x] = qr.getModule(x, y) ? 1 : 0;
    }
  }
  return { version: qr.version, size: qr.size, ecLevel, modules };
}
