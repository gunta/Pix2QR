import { byId } from './dom.js';
import type { PrintWidth } from './settings.js';

export function printWidthMm(width: PrintWidth): number {
  return width / (width === 384 ? 203 : 300) * 25.4;
}

export function qrDotLayout(size: number, width: PrintWidth) {
  const quietZone = 4;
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
