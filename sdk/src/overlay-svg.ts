// Browser SVG renderer for Pix2QR Layered SVG v2 (QV section 0x04 over AV1 or VVC).

import { ICON_STYLE, type ParsedOverlay } from './overlay.js';
import { layoutRun, OVERLAY_FAMILIES } from './overlay-fonts.js';
import { ICON_NAMES, ICON_SVG } from './overlay-icons.js';

const NS = 'http://www.w3.org/2000/svg';
const VERTICAL_INK = 0.92;

function el<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function routePathData(pts: Array<[number, number]>, smooth: boolean, trimEnd = 0) {
  const n = pts.length;
  if (n < 2) return { d: '', tip: pts[0] ?? [0, 0] as [number, number], dir: [1, 0] as [number, number] };

  const pPrev = pts[n - 2];
  const pEnd = pts[n - 1];
  const tx = pEnd[0] - pPrev[0];
  const ty = pEnd[1] - pPrev[1];
  const tLen = Math.hypot(tx, ty) || 1;
  const ux = tx / tLen;
  const uy = ty / tLen;
  const tip: [number, number] = pEnd;

  const work: Array<[number, number]> = pts.map(([x, y]) => [x, y]);
  if (trimEnd > 0) {
    const segLen = Math.hypot(work[n - 1][0] - work[n - 2][0], work[n - 1][1] - work[n - 2][1]);
    const t = Math.min(trimEnd, segLen * 0.75);
    work[n - 1] = [tip[0] - ux * t, tip[1] - uy * t];
  }

  let d = `M ${work[0][0].toFixed(2)} ${work[0][1].toFixed(2)}`;
  if (!smooth || n === 2) {
    for (let i = 1; i < n; i++) d += ` L ${work[i][0].toFixed(2)} ${work[i][1].toFixed(2)}`;
  } else {
    const tension = 1 / 6;
    for (let i = 0; i < n - 1; i++) {
      const p0 = work[Math.max(0, i - 1)];
      const p1 = work[i];
      const p2 = work[i + 1];
      const p3 = work[Math.min(n - 1, i + 2)];
      const c1x = p1[0] + (p2[0] - p0[0]) * tension;
      const c1y = p1[1] + (p2[1] - p0[1]) * tension;
      const c2x = p2[0] - (p3[0] - p1[0]) * tension;
      const c2y = p2[1] - (p3[1] - p1[1]) * tension;
      d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)} ${c2x.toFixed(2)} ${c2y.toFixed(2)} ${p2[0].toFixed(2)} ${p2[1].toFixed(2)}`;
    }
  }
  return { d, tip, dir: [ux, uy] as [number, number] };
}

function arrowPolygon(tip: [number, number], dir: [number, number], strokeW: number): string {
  const [ux, uy] = dir;
  const px = -uy;
  const py = ux;
  const headLen = strokeW * 2.15;
  const headHalfW = strokeW * 1.38;
  const baseX = tip[0] - ux * headLen;
  const baseY = tip[1] - uy * headLen;
  const p2x = baseX + px * headHalfW;
  const p2y = baseY + py * headHalfW;
  const p3x = baseX - px * headHalfW;
  const p3y = baseY - py * headHalfW;
  return `${tip[0].toFixed(2)},${tip[1].toFixed(2)} ${p2x.toFixed(2)},${p2y.toFixed(2)} ${p3x.toFixed(2)},${p3y.toFixed(2)}`;
}

export interface RenderOverlayOptions {
  /** Image href (data URL or blob URL) for the raster background. */
  imageUrl: string;
  /** Natural image dimensions (used to set viewBox aspect ratio). */
  width: number;
  height: number;
  /** Omit the raster <image> layer (for transparent overlay compositing). */
  noImage?: boolean;
}

/** Render a parsed QV section 0x04 overlay over a decoded image into a self-contained <svg> element. */
export function renderOverlaySvg(overlay: ParsedOverlay, options: RenderOverlayOptions): SVGSVGElement {
  const { imageUrl, width, height, noImage = false } = options;
  const aspect = width / height;
  const VW = aspect >= 1 ? 1024 : 1024 * aspect;
  const VH = aspect >= 1 ? 1024 / aspect : 1024;
  const shortSide = Math.min(VW, VH);

  const svg = el('svg', {
    xmlns: NS,
    viewBox: `0 0 ${VW} ${VH}`,
    lang: 'ja',
  });

  if (!noImage) {
    svg.append(el('image', {
      href: imageUrl,
      x: 0,
      y: 0,
      width: VW,
      height: VH,
      preserveAspectRatio: 'none',
    }));
  }

  for (const rt of overlay.routes) {
    const pts: Array<[number, number]> = rt.pts.map(([x, y]) => [x * VW, y * VH]);
    const sw = rt.width * shortSide;
    const color = `rgb(${rt.rgb.join(',')})`;
    const trim = rt.arrow ? sw * 1.45 : 0;
    const { d, tip, dir } = routePathData(pts, rt.smooth, trim);
    const dash = rt.dashed ? `${(sw * 1.4).toFixed(1)} ${(sw * 1.3).toFixed(1)}` : null;

    const g = el('g');
    if (rt.halo) {
      const haloPath = el('path', {
        d,
        fill: 'none',
        stroke: '#ffffff',
        'stroke-width': (sw * 1.75).toFixed(2),
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      });
      if (dash) haloPath.setAttribute('stroke-dasharray', dash);
      g.append(haloPath);
      if (rt.arrow) {
        g.append(el('polygon', {
          points: arrowPolygon(tip, dir, sw),
          fill: '#ffffff',
          stroke: '#ffffff',
          'stroke-width': (sw * 0.72).toFixed(2),
          'stroke-linejoin': 'round',
        }));
      }
    }

    const mainPath = el('path', {
      d,
      fill: 'none',
      stroke: color,
      'stroke-width': sw.toFixed(2),
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    });
    if (dash) mainPath.setAttribute('stroke-dasharray', dash);
    g.append(mainPath);

    if (rt.arrow) {
      g.append(el('polygon', { points: arrowPolygon(tip, dir, sw), fill: color }));
    }
    svg.append(g);
  }

  if (overlay.icons.length > 0) {
    const defs = el('defs');
    const addedSymbols = new Set<string>();
    const ensureSymbol = (key: string) => {
      if (addedSymbols.has(key)) return;
      addedSymbols.add(key);
      const sym = el('symbol', { id: `p2q-ic-${key}`, viewBox: '0 0 24 24' });
      sym.innerHTML = ICON_SVG[key] ?? '';
      defs.append(sym);
    };

    const iconLayer = el('g');
    for (const ic of overlay.icons) {
      const name = ICON_NAMES[ic.iconId];
      if (!name) continue;
      const symKey = name === 'restroom' && ic.style === ICON_STYLE.WHITE_BADGE ? 'restroom_dual' : name;
      ensureSymbol(symKey);

      const sz = ic.size * shortSide;
      const x = ic.cx * VW - sz / 2;
      const y = ic.cy * VH - sz / 2;
      const color = `rgb(${ic.rgb.join(',')})`;

      if (ic.style === ICON_STYLE.WHITE_BADGE) {
        const pad = sz * 0.11;
        iconLayer.append(el('rect', {
          x: x.toFixed(2),
          y: y.toFixed(2),
          width: sz.toFixed(2),
          height: sz.toFixed(2),
          rx: (sz * 0.18).toFixed(2),
          fill: '#ffffff',
          stroke: '#181818',
          'stroke-width': Math.max(1.2, sz * 0.048).toFixed(2),
        }));
        iconLayer.append(el('use', {
          href: `#p2q-ic-${symKey}`,
          x: (x + pad).toFixed(2),
          y: (y + pad).toFixed(2),
          width: (sz - 2 * pad).toFixed(2),
          height: (sz - 2 * pad).toFixed(2),
          style: `color:${color}`,
        }));
      } else if (ic.style === ICON_STYLE.COLOR_BADGE) {
        const pad = sz * 0.14;
        iconLayer.append(el('rect', {
          x: x.toFixed(2),
          y: y.toFixed(2),
          width: sz.toFixed(2),
          height: sz.toFixed(2),
          rx: (sz * 0.22).toFixed(2),
          fill: color,
        }));
        iconLayer.append(el('use', {
          href: `#p2q-ic-${symKey}`,
          x: (x + pad).toFixed(2),
          y: (y + pad).toFixed(2),
          width: (sz - 2 * pad).toFixed(2),
          height: (sz - 2 * pad).toFixed(2),
          style: 'color:#ffffff',
        }));
      } else if (ic.style === ICON_STYLE.HALO) {
        const haloKey = `${symKey}-halo`;
        if (!addedSymbols.has(haloKey)) {
          addedSymbols.add(haloKey);
          const sym = el('symbol', { id: `p2q-ic-${haloKey}`, viewBox: '0 0 24 24' });
          sym.innerHTML = `<g stroke="#ffffff" stroke-width="2.8" stroke-linejoin="round" fill="#ffffff">${ICON_SVG[symKey] ?? ''}</g>`;
          defs.append(sym);
        }
        iconLayer.append(el('use', {
          href: `#p2q-ic-${haloKey}`,
          x: x.toFixed(2),
          y: y.toFixed(2),
          width: sz.toFixed(2),
          height: sz.toFixed(2),
          style: 'color:#ffffff',
        }));
        iconLayer.append(el('use', {
          href: `#p2q-ic-${symKey}`,
          x: x.toFixed(2),
          y: y.toFixed(2),
          width: sz.toFixed(2),
          height: sz.toFixed(2),
          style: `color:${color}`,
        }));
      } else {
        iconLayer.append(el('use', {
          href: `#p2q-ic-${symKey}`,
          x: x.toFixed(2),
          y: y.toFixed(2),
          width: sz.toFixed(2),
          height: sz.toFixed(2),
          style: `color:${color}`,
        }));
      }
    }
    svg.append(defs);
    svg.append(iconLayer);
  }

  if (overlay.runs.length > 0) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      for (const run of overlay.runs) {
        const [x, y, w, h] = [run.box[0] * VW, run.box[1] * VH, run.box[2] * VW, run.box[3] * VH];
        const t = el('text', {
          fill: `rgb(${run.rgb.join(',')})`,
          'font-family': OVERLAY_FAMILIES[run.family] ?? OVERLAY_FAMILIES[0],
          'font-weight': run.weight,
        });
        t.textContent = run.text;
        if (run.vertical) {
          t.setAttribute('lengthAdjust', 'spacing');
          const size = Math.min(w / VERTICAL_INK, h / Math.max(1, [...run.text].length));
          t.setAttribute('style', 'writing-mode: vertical-rl; text-orientation: upright');
          t.setAttribute('x', String(x + w / 2));
          t.setAttribute('y', String(y));
          t.setAttribute('font-size', String(size));
          t.setAttribute('textLength', String(h));
        } else {
          const f = layoutRun(ctx, run.text, run.weight, run.family, w, h, run.spacing);
          t.setAttribute('font-size', String(f.size));
          t.setAttribute('y', String(y + f.y));
          if (f.xs) {
            t.setAttribute('x', f.xs.map(v => x + v).join(' '));
          } else {
            t.setAttribute('x', String(x + (f.x ?? 0)));
            t.setAttribute('lengthAdjust', 'spacingAndGlyphs');
            t.setAttribute('textLength', String(f.textLength ?? w));
          }
        }
        svg.append(t);
      }
    }
    canvas.width = 0;
    canvas.height = 0;
  }

  return svg;
}

/** Serialize an overlay SVG element to a standalone SVG Blob (use a data: URL for imageUrl to make it portable). */
export function overlaySvgToBlob(svg: SVGSVGElement): Blob {
  const xml = new XMLSerializer().serializeToString(svg);
  return new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
}
