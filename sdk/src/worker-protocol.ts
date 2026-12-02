import type { PxStatus } from './engine.js';
import type { EncodeOptions, EncodeResult, Rgba } from './index.js';
import type { QrRead } from './read.js';

export interface EncodeRequest {
  rgba: Rgba;
  options: Omit<EncodeOptions, 'signal'>;
}

export type Reply<T> =
  | { ok: true; result: T }
  | { ok: false; status?: PxStatus; message: string };

export type EncodeReply = Reply<EncodeResult>;
export type ReadReply = Reply<QrRead | null>;
