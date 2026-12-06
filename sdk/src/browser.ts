import { CoreError, PxStatus } from './engine.js';
import type { EncodeOptions, EncodeResult, Rgba } from './index.js';
import type { QrRead } from './read.js';
import type { EncodeReply, EncodeRequest, ReadReply } from './worker-protocol.js';

export { overlaySvgToBlob, type RenderOverlayOptions, renderOverlaySvg } from './overlay-svg.js';
export { OVERLAY_FAMILIES } from './overlay-fonts.js';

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

function replyError(reply: Extract<EncodeReply | ReadReply, { ok: false }>): Error {
  // Keep the worker's message rather than wrapping it a second time.
  return Object.assign(reply.status === undefined ? new Error() : new CoreError(reply.status, ''),
    { message: reply.message });
}

/**
 * encode() in a dedicated module Worker, so the page stays responsive.
 * Aborting the signal terminates the worker at once.
 */
export function encodeInWorker(rgba: Rgba, options: EncodeOptions = {}): Promise<EncodeResult> {
  const { signal, ...workerOptions } = options;
  signal?.throwIfAborted();
  // Transfer our own copy so the caller keeps its pixels.
  const data = new Uint8Array(rgba.data);
  const request: EncodeRequest = { rgba: { data, width: rgba.width, height: rgba.height },
    options: workerOptions };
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
      reject(new CoreError(PxStatus.Encoder, message));
    };
    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data: reply }: MessageEvent<EncodeReply>) => {
      cleanup();
      if (reply.ok) resolve(reply.result);
      else reject(replyError(reply));
    };
    worker.onerror = event => fail(event.message || 'Encoder worker failed to load');
    worker.onmessageerror = () => fail('Encoder worker response could not be read');
    try {
      worker.postMessage(request, [data.buffer]);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

/**
 * A QR reader session in a dedicated Worker, for camera frames. Pass one
 * frame at a time; each call transfers its pixel buffer. Abort the signal
 * to stop the worker and release its decoder memory.
 */
export function createQrReader(signal: AbortSignal): (rgba: Rgba) => Promise<QrRead | null> {
  signal.throwIfAborted();
  const { worker, terminate } = startWorker(new URL('./read-worker.js', import.meta.url));
  let workerError: Error | undefined;
  let pending: { resolve(result: QrRead | null): void; reject(reason: unknown): void } | undefined;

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
  worker.onmessage = ({ data }: MessageEvent<ReadReply>) => {
    const current = pending;
    pending = undefined;
    if (data.ok) current?.resolve(data.result);
    else current?.reject(replyError(data));
  };
  worker.onerror = event => failWorker(new Error(event.message || 'Reader worker failed'));
  worker.onmessageerror = () => failWorker(new Error('Reader worker response could not be read'));

  return ({ data, width, height }: Rgba) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (workerError) throw workerError;
    if (pending) throw new Error('A QR frame is already being decoded');
    pending = { resolve, reject };
    try {
      worker.postMessage({ data, width, height }, [data.buffer as ArrayBuffer]);
    } catch (error) {
      rejectPending(error);
    }
  });
}
