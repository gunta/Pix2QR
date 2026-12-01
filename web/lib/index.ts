import { loadCore, PxStatus, type EncodeOptions, type PayloadInfo } from './bridge.js';
import { validatePhoto, type PhotoPixels } from './image-adapter.js';
import type { QrPixels, QrReadReply, QrReadResult } from './qr-read.js';
import type { EncodeReply, EncodeRequest, PhotoQr } from './worker-protocol.js';

export { INITIAL_EDGE } from './image-adapter.js';
export { payloadToQr } from './qr-generate.js';
export { CoreError, PxStatus } from './bridge.js';
export type { FittedPhoto, EncodeOptions, PayloadInfo } from './bridge.js';
export type { PhotoPixels } from './image-adapter.js';
export type { EcLevel, QrMatrix } from './qr-generate.js';
export type { QrPixels, QrReadResult } from './qr-read.js';
export type { PhotoQr } from './worker-protocol.js';

let readCore: ReturnType<typeof loadCore> | undefined;

function startWorker(script: URL) {
  // A browser requires the worker entry URL to share the page's origin.
  // The wrapper lets its module graph load from a CORS-enabled library host.
  const pageOrigin = globalThis.location?.origin;
  const wrapper = pageOrigin && pageOrigin !== script.origin
    ? URL.createObjectURL(new Blob([`import ${JSON.stringify(script.href)};`], { type: 'text/javascript' }))
    : undefined;
  try {
    const worker = new Worker(wrapper ?? script, { type: 'module' });
    return {
      worker,
      terminate() {
        worker.terminate();
        if (wrapper) URL.revokeObjectURL(wrapper);
      },
    };
  } catch (error) {
    if (wrapper) URL.revokeObjectURL(wrapper);
    throw error;
  }
}

function getReadCore() {
  readCore ??= loadCore().catch(error => {
    readCore = undefined;
    throw error;
  });
  return readCore;
}

/** Validate the QV framing and report its version and sections in wire order. */
export async function inspect(payload: Uint8Array): Promise<PayloadInfo> {
  return (await getReadCore()).inspect(payload);
}

/** Validate the QV payload and return the AVIF bytes from its first IMAGE section. */
export async function extractImage(payload: Uint8Array, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted();
  const core = await getReadCore();
  signal?.throwIfAborted();
  return core.extractImage(payload);
}

/**
 * Start a QR reader session. Pass one tightly packed RGBA frame at a time.
 * Each call transfers ownership of its pixel buffer to the worker.
 * Abort the signal to stop the reader and release its decoder memory.
 */
export function createQrReader(signal: AbortSignal) {
  signal.throwIfAborted();
  const { worker, terminate } = startWorker(new URL('./read-worker.js', import.meta.url));
  let workerError: Error | undefined;
  let pending: {
    resolve(result: QrReadResult | null): void;
    reject(reason: unknown): void;
  } | undefined;

  const rejectPending = (reason: unknown) => {
    const current = pending;
    pending = undefined;
    current?.reject(reason);
  };
  const failWorker = (error: Error) => {
    workerError = error;
    terminate();
    rejectPending(error);
  };
  signal.addEventListener('abort', () => {
    terminate();
    rejectPending(signal.reason);
  }, { once: true });
  worker.onmessage = ({ data }: MessageEvent<QrReadReply>) => {
    if (!data.ok) {
      rejectPending(new Error(data.message));
      return;
    }
    const current = pending;
    pending = undefined;
    current?.resolve(data.result);
  };
  worker.onerror = event => failWorker(new Error(event.message || 'Reader worker failed'));
  worker.onmessageerror = () => failWorker(new Error('Reader worker response could not be read'));

  return ({ data, width, height }: QrPixels): Promise<QrReadResult | null> => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (workerError) throw workerError;
    if (pending) throw new Error('A QR frame is already being decoded');
    pending = { resolve, reject };
    try {
      worker.postMessage({ data, width, height }, [data.buffer]);
    } catch (error) {
      rejectPending(error);
    }
  });
}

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
  const { worker, terminate } = startWorker(new URL('./encode-worker.js', import.meta.url));

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener('abort', abort);
      terminate();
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
