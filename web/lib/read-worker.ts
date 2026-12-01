import { readQr, type QrPixels, type QrReadReply } from './qr-read.js';

const worker = self as unknown as DedicatedWorkerGlobalScope;

worker.onmessage = async ({ data }: MessageEvent<QrPixels>) => {
  try {
    const result = await readQr(data);
    const reply: QrReadReply = { ok: true, result };
    worker.postMessage(reply, result ? [result.payload.buffer] : []);
  } catch (error) {
    const reply: QrReadReply = {
      ok: false, message: error instanceof Error ? error.message : String(error),
    };
    worker.postMessage(reply);
  }
};
