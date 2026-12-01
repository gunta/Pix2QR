import createEncoder, { type AVIFModule } from '@jsquash/avif/codec/enc/avif_enc.js';
import { defaultOptions } from '@jsquash/avif/meta.js';

export type EncodeAvif = (
  pixels: Uint8Array<ArrayBuffer>, width: number, height: number, quality: number,
  grayscale: boolean,
) => Uint8Array | null;

export async function loadAvifEncoder(): Promise<EncodeAvif> {
  // The public init() can select the threaded build. Load the single-thread
  // Embind module directly and use its synchronous encode in the core import.
  const response = await fetch(new URL('./avif_enc.wasm', import.meta.url));
  if (!response.ok) throw new Error(`AVIF WASM HTTP ${response.status}`);
  const encoder: AVIFModule = await createEncoder({ wasmBinary: await response.arrayBuffer() });
  return (pixels, width, height, quality, grayscale) => encoder.encode(pixels, width, height, {
    ...defaultOptions,
    quality: Math.round(quality / 2),
    subsample: grayscale ? 0 : 1, // YUV400 or YUV420
    speed: 6,
  });
}
