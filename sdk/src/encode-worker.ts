import { CoreError, encode } from './index.js';
import type { EncodeReply, EncodeRequest } from './worker-protocol.js';

const worker = self as unknown as DedicatedWorkerGlobalScope;

worker.onmessage = async ({ data }: MessageEvent<EncodeRequest>) => {
  try {
    const result = await encode(data.rgba, data.options);
    const reply: EncodeReply = { ok: true, result };
    worker.postMessage(reply, [result.payload.buffer, result.image.bytes.buffer, result.avif.buffer,
      result.qr.modules.buffer] as ArrayBuffer[]);
  } catch (error) {
    const reply: EncodeReply = {
      ok: false,
      status: error instanceof CoreError ? error.status : undefined,
      message: error instanceof Error ? error.message : String(error),
    };
    worker.postMessage(reply);
  }
};
