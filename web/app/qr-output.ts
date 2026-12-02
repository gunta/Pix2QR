import type { QrMatrix } from '../../sdk/src/index.js';
import { qrDotLayout } from './print.js';
import type { PrintWidth } from './settings.js';

export function drawQr(canvas: HTMLCanvasElement, matrix: QrMatrix, width: PrintWidth): void {
  const { dots, offset } = qrDotLayout(matrix.size, width);

  canvas.width = width;
  canvas.height = width;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is unavailable');
  context.imageSmoothingEnabled = false;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, width);
  context.fillStyle = '#000';
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (matrix.modules[y * matrix.size + x]) {
        context.fillRect(offset + x * dots, offset + y * dots, dots, dots);
      }
    }
  }
}

export function toPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('Canvas did not produce a PNG'));
    }, 'image/png');
  });
}

const saveCounts = new Map<string, number>();

export type OutputExtension = 'png' | 'avif' | 'webp' | 'jpg';

export function nextOutputName(extension: OutputExtension): string {
  const now = new Date();
  const pad = (part: number) => String(part).padStart(2, '0');
  const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const stem = `pix2qr-${day}-${time}`;
  const key = `${stem}.${extension}`;
  const count = (saveCounts.get(key) ?? 0) + 1;
  saveCounts.set(key, count);
  return count === 1 ? key : `${stem}-${count}.${extension}`;
}

export function nextPngName(): string {
  return nextOutputName('png');
}

export function downloadFile(blob: Blob, name: string): void {
  const anchor = document.createElement('a');
  const url = URL.createObjectURL(blob);
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  // The browser reads the URL after the click handler returns.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadPng(png: Blob): void {
  downloadFile(png, nextPngName());
}
