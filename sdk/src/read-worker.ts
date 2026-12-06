import { readQr } from './read.js';
import type { ReadReply } from './worker-protocol.js';
import type { Rgba } from './index.js';

const worker = self as unknown as DedicatedWorkerGlobalScope;

worker.onmessage = async ({ data }: MessageEvent<Rgba>) => {
  try {
    const result = await readQr(data);
    const reply: ReadReply = { ok: true, result };
    worker.postMessage(reply, result ? [result.bytes.buffer as ArrayBuffer] : []);
  } catch (error) {
    const reply: ReadReply = {
      ok: false, message: error instanceof Error ? error.message : String(error),
    };
    worker.postMessage(reply);
  }
};
