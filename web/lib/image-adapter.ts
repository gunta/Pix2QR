export const INITIAL_EDGE = 384;

/** Tightly packed, orientation-corrected RGBA, resized to INITIAL_EDGE or less. */
export interface PhotoPixels {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

export function validatePhoto({ data, width, height }: PhotoPixels): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || Math.max(width, height) > INITIAL_EDGE ||
      data.byteLength !== width * height * 4) {
    throw new RangeError('Invalid RGBA dimensions or buffer length');
  }
}
