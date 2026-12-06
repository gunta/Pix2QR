import { byId } from './dom.js';
import type { PrintWidth } from './settings.js';

export function printWidthMm(width: PrintWidth): number {
  return width / (width === 384 ? 203 : 300) * 25.4;
}

/**
 * The print an iPhone reads at 150–200 mm, for `maxBytesFor`: the Camera app
 * (Vision) and the app's reader (zxing at Safari's 1080p) alike. M02S needs
 * 4 dots (0.34 mm) per module; T02 reads at 3 dots (0.38 mm) only up to
 * version 22. Simulated captures, not a real iPhone (iphone-scan study,
 * 2026-12-03).
 */
export function cameraReadable(width: PrintWidth, paperMargin = false) {
  return width === 576
    ? { widthDots: 576, minDotsPerModule: 4, quietZoneModules: paperMargin ? 0 : QUIET_ZONE }
    : { widthDots: 384, minDotsPerModule: 3, quietZoneModules: QUIET_ZONE, maxVersion: 22 };
}

const QUIET_ZONE = 4;

export function qrDotLayout(size: number, width: PrintWidth, quietZone = QUIET_ZONE) {
  const total = size + 2 * quietZone;
  const dots = Math.floor(width / total);
  const offset = Math.floor((width - total * dots) / 2) + quietZone * dots;
  return { dots, offset };
}

export function connectPrint() {
  const area = byId('print-area');
  const qr = byId<HTMLCanvasElement>('print-qr');

  function clear() {
    area.hidden = true;
    qr.width = 0;
    qr.height = 0;
  }
  window.addEventListener('afterprint', clear);
  window.addEventListener('pagehide', clear);

  return (source: HTMLCanvasElement, width: PrintWidth) => {
    qr.width = width;
    qr.height = width;
    const context = qr.getContext('2d');
    if (!context) throw new Error('Canvas is unavailable');
    context.imageSmoothingEnabled = false;
    context.drawImage(source, 0, 0);
    qr.style.width = `${printWidthMm(width)}mm`;
    area.hidden = false;
    try {
      window.print();
    } catch (error) {
      clear();
      throw error;
    }
  };
}
