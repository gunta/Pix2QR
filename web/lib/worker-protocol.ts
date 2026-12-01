import type { EncodeOptions, EncodedPhoto, PxStatus } from './bridge.js';
import type { PhotoPixels } from './image-adapter.js';
import type { QrMatrix } from './qr-generate.js';

export interface PhotoQr extends EncodedPhoto {
  qr: QrMatrix;
}

export interface EncodeRequest {
  photo: PhotoPixels;
  options: EncodeOptions;
}

export type EncodeReply =
  | { ok: true; result: PhotoQr }
  | { ok: false; status?: PxStatus; message: string };
