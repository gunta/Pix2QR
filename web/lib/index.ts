import { PxStatus, type EncodeOptions } from './bridge.js';
import { validatePhoto, type PhotoPixels } from './image-adapter.js';
import type { EncodeReply, EncodeRequest, PhotoQr } from './worker-protocol.js';

export { INITIAL_EDGE } from './image-adapter.js';
export { payloadToQr } from './qr-generate.js';
export type { FittedPhoto, EncodeOptions } from './bridge.js';
export type { PhotoPixels } from './image-adapter.js';
export type { EcLevel, QrMatrix } from './qr-generate.js';
export type { PhotoQr } from './worker-protocol.js';

export class PhotoQrError extends Error {
  constructor(readonly code: 'TooLarge' | 'EncodeFailed', message: string) {
    super(message);
    this.name = 'PhotoQrError';
  }
}

/** Fit the photo, generate its byte-mode QR and extract the embedded AVIF. */
export async function createPhotoQr(
  photo: PhotoPixels,
  options: EncodeOptions & { signal?: AbortSignal } = {},
): Promise<PhotoQr> {
  const { signal, ...encodeOptions } = options;
  signal?.throwIfAborted();
  validatePhoto(photo);
  // Transfer our own copy so the caller retains ownership of its input.
  const pixels = new Uint8Array(photo.data);
  const request: EncodeRequest = { photo: { data: pixels, width: photo.width, height: photo.height },
    options: encodeOptions };
  const worker = new Worker(new URL('./encode-worker.js', import.meta.url), { type: 'module' });

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener('abort', abort);
      worker.terminate();
    };
    const abort = () => {
      cleanup();
      reject(signal?.reason);
    };
    const fail = (message: string) => {
      cleanup();
      reject(new PhotoQrError('EncodeFailed', message));
    };

    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<EncodeReply>) => {
      cleanup();
      if (data.ok) {
        resolve(data.result);
      } else {
        reject(new PhotoQrError(data.status === PxStatus.TooLarge ? 'TooLarge' : 'EncodeFailed',
          data.message));
      }
    };
    worker.onerror = (event) => fail(event.message || 'Worker failed to load');
    worker.onmessageerror = () => fail('Worker response could not be read');
    try {
      worker.postMessage(request, [pixels.buffer]);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
