import { loadAvifEncoder } from './avif-encoder.js';
import { CoreError, loadCore } from './bridge.js';
import { payloadToQr } from './qr-generate.js';
import type { EncodeReply, EncodeRequest } from './worker-protocol.js';

const worker = self as unknown as DedicatedWorkerGlobalScope;

worker.onmessage = async ({ data }: MessageEvent<EncodeRequest>) => {
  try {
    const core = await loadCore(await loadAvifEncoder());
    const encoded = core.encodePhoto(data.photo, data.options);
    const qr = payloadToQr(encoded.payload, data.options.ecLevel);
    const reply: EncodeReply = { ok: true, result: { ...encoded, qr } };
    worker.postMessage(reply, [encoded.payload.buffer, encoded.avif.buffer, qr.modules.buffer]);
  } catch (error) {
    const reply: EncodeReply = {
      ok: false,
      status: error instanceof CoreError ? error.status : undefined,
      message: error instanceof Error ? error.message : String(error),
    };
    worker.postMessage(reply);
  }
};
