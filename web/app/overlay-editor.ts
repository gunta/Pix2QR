// Interactive in-browser Layered SVG v2 editor: add sharp text runs, built-in
// vector icons and route arrows over a photo, preview live with the SDK's SVG
// renderer, auto-inpaint covered regions, and pack into QV section 0x04.

import type {
  IconStyle, OverlayIconInput, OverlayLayout, OverlayRouteInput, OverlayRunInput, ParsedOverlay, Rgba, Rgb,
} from '../../sdk/src/index.js';
import { byId } from './dom.js';
import { type Language, translate } from './i18n.js';
import type { Library } from './library.js';
import { blobToDataUrl, rgbaToPng } from './qr-output.js';

type Tool = 'text' | 'icon' | 'route';

export interface EditorSubmit {
  photo: Rgba;
  overlay?: OverlayLayout;
}

const FONT_CLASS_LABELS: Record<Language, string[]> = {
  ja: ['ゴシック', '丸ゴシック', '太丸ゴシック', 'UD ゴシック', '欧文サンセリフ', '細欧文', '丸欧文', '明朝'],
  en: ['Gothic', 'Rounded Gothic', 'Bold Rounded', 'UD Gothic', 'Geometric Latin', 'Narrow Latin', 'Rounded Latin', 'Mincho'],
};

const ICON_STYLE_LABELS: Record<Language, string[]> = {
  ja: ['アイコンのみ', '白フチ付き', '白バッジ', 'カラーバッジ'],
  en: ['Bare', 'White halo', 'White badge', 'Color badge'],
};

function hexToRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex([r, g, b]: Rgb): string {
  return `#${[r, g, b].map(v => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('')}`;
}

/** Sample a contrasting ink color inside `box` (furthest from border median). */
function sampleInkColor(photo: Rgba, [bx, by, bw, bh]: [number, number, number, number]): Rgb {
  const { data, width, height } = photo;
  const x0 = Math.max(0, Math.floor(bx * width));
  const y0 = Math.max(0, Math.floor(by * height));
  const x1 = Math.min(width - 1, Math.ceil((bx + bw) * width));
  const y1 = Math.min(height - 1, Math.ceil((by + bh) * height));
  const bg = borderStats(photo, x0, y0, x1, y1).median;
  let bestDist = -1;
  let best: Rgb = [17, 17, 17];
  const stepX = Math.max(1, Math.floor((x1 - x0) / 16));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 16));
  for (let y = y0; y <= y1; y += stepY) {
    for (let x = x0; x <= x1; x += stepX) {
      const i = (y * width + x) * 4;
      const d = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
      if (d > bestDist) {
        bestDist = d;
        best = [data[i], data[i + 1], data[i + 2]];
      }
    }
  }
  return best;
}

function borderStats(photo: Rgba, x0: number, y0: number, x1: number, y1: number) {
  const { data, width, height } = photo;
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const push = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = (y * width + x) * 4;
    rs.push(data[i]);
    gs.push(data[i + 1]);
    bs.push(data[i + 2]);
  };
  const bx0 = Math.max(0, x0 - 2);
  const by0 = Math.max(0, y0 - 2);
  const bx1 = Math.min(width - 1, x1 + 2);
  const by1 = Math.min(height - 1, y1 + 2);
  for (let x = bx0; x <= bx1; x++) { push(x, by0); push(x, by1); }
  for (let y = by0 + 1; y < by1; y++) { push(bx0, y); push(bx1, y); }
  if (!rs.length) return { median: [255, 255, 255] as Rgb, mad: 0 };
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const mid = rs.length >> 1;
  const median: Rgb = [rs[mid], gs[mid], bs[mid]];
  let mad = 0;
  for (let i = 0; i < rs.length; i++) {
    mad += Math.abs(rs[i] - median[0]) + Math.abs(gs[i] - median[1]) + Math.abs(bs[i] - median[2]);
  }
  return { median, mad: mad / (rs.length * 3) };
}

/**
 * Inpaint covered overlay regions on a copy of `photo` so VVC/AV1 spends zero
 * bits on duplicated sharp text, icons or routes. Flat regions get median fill;
 * textured regions get fast harmonic diffusion from unmasked borders.
 */
export function inpaintOverlayRegions(photo: Rgba, layout: OverlayLayout): Rgba {
  const { width, height } = photo;
  const out = new Uint8Array(photo.data);
  const mask = new Uint8Array(width * height);
  const shortSide = Math.min(width, height);

  const markRect = (x0: number, y0: number, x1: number, y1: number) => {
    const cx0 = Math.max(0, Math.floor(x0));
    const cy0 = Math.max(0, Math.floor(y0));
    const cx1 = Math.min(width - 1, Math.ceil(x1));
    const cy1 = Math.min(height - 1, Math.ceil(y1));
    const { median, mad } = borderStats(photo, cx0, cy0, cx1, cy1);
    const flat = mad < 14;
    for (let y = cy0; y <= cy1; y++) {
      for (let x = cx0; x <= cx1; x++) {
        const idx = y * width + x;
        const p = idx * 4;
        out[p] = median[0];
        out[p + 1] = median[1];
        out[p + 2] = median[2];
        out[p + 3] = 255;
        if (!flat) mask[idx] = 1;
      }
    }
  };

  const pad = Math.max(2, Math.round(shortSide * 0.006));
  for (const run of layout.runs ?? []) {
    const [bx, by, bw, bh] = run.box;
    markRect(bx * width - pad, by * height - pad, (bx + bw) * width + pad, (by + bh) * height + pad);
  }
  for (const ic of layout.icons ?? []) {
    const half = ic.size * shortSide * 0.54 + pad;
    markRect(ic.cx * width - half, ic.cy * height - half, ic.cx * width + half, ic.cy * height + half);
  }
  for (const rt of layout.routes ?? []) {
    const r = Math.max(3, rt.width * shortSide * (rt.halo ? 1.15 : 0.75) + pad);
    const pts = rt.pts.map(([x, y]) => [x * width, y * height] as const);
    for (let s = 0; s < pts.length - 1; s++) {
      const [x0, y0] = pts[s];
      const [x1, y1] = pts[s + 1];
      const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 2));
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        const px = x0 + (x1 - x0) * t;
        const py = y0 + (y1 - y0) * t;
        const cx0 = Math.max(0, Math.floor(px - r));
        const cy0 = Math.max(0, Math.floor(py - r));
        const cx1 = Math.min(width - 1, Math.ceil(px + r));
        const cy1 = Math.min(height - 1, Math.ceil(py + r));
        for (let y = cy0; y <= cy1; y++) {
          for (let x = cx0; x <= cx1; x++) {
            if ((x - px) ** 2 + (y - py) ** 2 <= r * r) mask[y * width + x] = 1;
          }
        }
      }
    }
  }

  // Harmonic diffusion over non-flat masked pixels (fast, zero-dep, smooth on maps)
  const maskedIndices: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i]) maskedIndices.push(i);
  if (maskedIndices.length > 0) {
    // Seed any unseeded masked pixels (e.g. route strokes) from nearest border average
    for (let iter = 0; iter < 18; iter++) {
      for (const idx of maskedIndices) {
        const x = idx % width;
        const y = (idx - x) / width;
        let r = 0, g = 0, b = 0, wSum = 0;
        const acc = (nx: number, ny: number, weight: number) => {
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) return;
          const nIdx = ny * width + nx;
          const p = nIdx * 4;
          const wt = mask[nIdx] ? weight : weight * 2;
          r += out[p] * wt;
          g += out[p + 1] * wt;
          b += out[p + 2] * wt;
          wSum += wt;
        };
        acc(x - 1, y, 1); acc(x + 1, y, 1); acc(x, y - 1, 1); acc(x, y + 1, 1);
        if (wSum > 0) {
          const p = idx * 4;
          out[p] = Math.round(r / wSum);
          out[p + 1] = Math.round(g / wSum);
          out[p + 2] = Math.round(b / wSum);
          out[p + 3] = 255;
        }
      }
    }
  }

  return { data: out, width, height };
}

export function connectOverlayEditor(
  getLibrary: () => Library | undefined,
  getLanguage: () => Language,
  onSubmit: (result: EditorSubmit) => void,
  onCancel: () => void,
) {
  const card = byId('overlay-editor');
  const stage = byId('overlay-stage');
  const budgetText = byId('overlay-budget');
  const list = byId('overlay-items');
  const toolButtons: Record<Tool, HTMLButtonElement> = {
    text: byId<HTMLButtonElement>('tool-text'),
    icon: byId<HTMLButtonElement>('tool-icon'),
    route: byId<HTMLButtonElement>('tool-route'),
  };
  const textControls = byId('overlay-text-controls');
  const iconControls = byId('overlay-icon-controls');
  const routeControls = byId('overlay-route-controls');

  const textInput = byId<HTMLInputElement>('ov-text');
  const textColor = byId<HTMLInputElement>('ov-text-color');
  const textWeight = byId<HTMLSelectElement>('ov-text-weight');
  const textFamily = byId<HTMLSelectElement>('ov-text-family');
  const textVertical = byId<HTMLInputElement>('ov-text-vertical');

  const iconSelect = byId<HTMLSelectElement>('ov-icon-id');
  const iconStyle = byId<HTMLSelectElement>('ov-icon-style');
  const iconColor = byId<HTMLInputElement>('ov-icon-color');
  const iconSize = byId<HTMLInputElement>('ov-icon-size');

  const routeColor = byId<HTMLInputElement>('ov-route-color');
  const routeWidth = byId<HTMLInputElement>('ov-route-width');
  const routeArrow = byId<HTMLInputElement>('ov-route-arrow');
  const routeSmooth = byId<HTMLInputElement>('ov-route-smooth');
  const routeHalo = byId<HTMLInputElement>('ov-route-halo');
  const routeDashed = byId<HTMLInputElement>('ov-route-dashed');
  const finishRoute = byId<HTMLButtonElement>('ov-route-finish');

  const inpaintToggle = byId<HTMLInputElement>('ov-inpaint');
  const encodeBtn = byId<HTMLButtonElement>('overlay-encode');
  const skipBtn = byId<HTMLButtonElement>('overlay-skip');
  const cancelBtn = byId<HTMLButtonElement>('overlay-cancel');

  let photo: Rgba | undefined;
  let maxBytes = 1192;
  let originalUrl = '';
  let inpaintedUrl = '';
  let inpaintDirty = true;
  let tool: Tool = 'text';
  let runs: OverlayRunInput[] = [];
  let icons: OverlayIconInput[] = [];
  let routes: OverlayRouteInput[] = [];
  let draftPts: Array<[number, number]> = [];
  let dragStart: [number, number] | null = null;
  let dragBox: HTMLDivElement | null = null;
  let renderSeq = 0;

  function populateSelects() {
    const lib = getLibrary();
    const lang = getLanguage();
    const savedFam = textFamily.value || '0';
    textFamily.innerHTML = '';
    FONT_CLASS_LABELS[lang].forEach((label, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      opt.textContent = label;
      textFamily.append(opt);
    });
    textFamily.value = savedFam;

    const savedStyle = iconStyle.value || '2';
    iconStyle.innerHTML = '';
    ICON_STYLE_LABELS[lang].forEach((label, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      opt.textContent = label;
      iconStyle.append(opt);
    });
    iconStyle.value = savedStyle;

    if (lib && iconSelect.options.length === 0) {
      lib.ICON_NAMES.forEach((name, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = name.replace(/_/g, ' ');
        iconSelect.append(opt);
      });
    }
  }

  function setTool(next: Tool) {
    tool = next;
    draftPts = [];
    for (const key of ['text', 'icon', 'route'] as const) {
      toolButtons[key].setAttribute('aria-pressed', String(key === next));
    }
    textControls.hidden = next !== 'text';
    iconControls.hidden = next !== 'icon';
    routeControls.hidden = next !== 'route';
    finishRoute.disabled = true;
    void refresh();
  }

  function currentLayout(): OverlayLayout {
    const allRoutes = draftPts.length >= 2
      ? [...routes, makeDraftRoute()]
      : routes;
    return { runs, icons, routes: allRoutes };
  }

  function makeDraftRoute(): OverlayRouteInput {
    return {
      rgb: hexToRgb(routeColor.value),
      width: Number(routeWidth.value) / 256,
      arrow: routeArrow.checked,
      smooth: routeSmooth.checked,
      halo: routeHalo.checked,
      dashed: routeDashed.checked,
      pts: [...draftPts],
    };
  }

  function hasItems(): boolean {
    return runs.length > 0 || icons.length > 0 || routes.length > 0;
  }

  async function refresh() {
    const lib = getLibrary();
    if (!lib || !photo) return;
    const seq = ++renderSeq;
    const layout = currentLayout();

    // Update preview raster (original or auto-inpainted)
    let previewUrl = originalUrl;
    if (inpaintToggle.checked && (layout.runs!.length + layout.icons!.length + layout.routes!.length > 0)) {
      if (inpaintDirty || !inpaintedUrl) {
        const cleaned = inpaintOverlayRegions(photo, layout);
        inpaintedUrl = await blobToDataUrl(await rgbaToPng(cleaned));
        if (seq !== renderSeq) return;
        inpaintDirty = false;
      }
      previewUrl = inpaintedUrl;
    }

    // Pack & parse via SDK so live preview is 100% WYSIWYG with the real QV format
    let ovBytes = 0;
    let parsed: ParsedOverlay = { version: 1, coordBits: 9, palette: [[0, 0, 0]], runs: [], icons: [], routes: [] };
    if (layout.runs!.length + layout.icons!.length + layout.routes!.length > 0) {
      try {
        const packed = await lib.packOverlay(layout);
        if (seq !== renderSeq) return;
        ovBytes = packed.length;
        parsed = (await lib.parseOverlay(packed)) ?? parsed;
        if (seq !== renderSeq) return;
      } catch {
        // Keep previous preview if palette exceeds 16 colors
      }
    }

    const svg = lib.renderOverlaySvg(parsed, {
      imageUrl: previewUrl,
      width: photo.width,
      height: photo.height,
    });
    // Draw draft route control dots while tracing
    if (draftPts.length > 0) {
      const vb = svg.getAttribute('viewBox')!.split(' ').map(Number);
      const ns = 'http://www.w3.org/2000/svg';
      for (const [px, py] of draftPts) {
        const dot = document.createElementNS(ns, 'circle');
        dot.setAttribute('cx', String(px * vb[2]));
        dot.setAttribute('cy', String(py * vb[3]));
        dot.setAttribute('r', '10');
        dot.setAttribute('fill', '#ffffff');
        dot.setAttribute('stroke', routeColor.value);
        dot.setAttribute('stroke-width', '4');
        svg.append(dot);
      }
    }

    stage.replaceChildren(svg);
    if (dragBox) stage.append(dragBox);

    const remaining = Math.max(0, maxBytes - (ovBytes ? 10 + ovBytes : 7));
    const fmt = new Intl.NumberFormat(getLanguage());
    budgetText.textContent = translate(getLanguage(), 'overlayBudget', {
      overlay: fmt.format(ovBytes),
      photo: fmt.format(remaining),
      max: fmt.format(maxBytes),
    });
    encodeBtn.disabled = remaining < 64;
    renderList();
  }

  function renderList() {
    const lib = getLibrary();
    list.replaceChildren();
    const addChip = (label: string, onRemove: () => void) => {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.textContent = label;
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '×';
      del.setAttribute('aria-label', translate(getLanguage(), 'overlayRemove'));
      del.addEventListener('click', () => {
        onRemove();
        inpaintDirty = true;
        void refresh();
      });
      li.append(span, del);
      list.append(li);
    };
    runs.forEach((r, i) => addChip(`T: ${r.text}`, () => { runs.splice(i, 1); }));
    icons.forEach((ic, i) => addChip(`★ ${lib?.ICON_NAMES[ic.iconId] ?? ic.iconId}`, () => { icons.splice(i, 1); }));
    routes.forEach((rt, i) => addChip(`➜ ${rt.pts.length}pt`, () => { routes.splice(i, 1); }));
  }

  function stageCoords(event: PointerEvent): [number, number] | null {
    const svg = stage.querySelector('svg');
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    return [x, y];
  }

  stage.addEventListener('pointerdown', event => {
    if (!photo) return;
    const pt = stageCoords(event);
    if (!pt) return;
    if (tool === 'text') {
      dragStart = pt;
      stage.setPointerCapture(event.pointerId);
      dragBox?.remove();
      dragBox = document.createElement('div');
      dragBox.className = 'overlay-drag-box';
      stage.append(dragBox);
    } else if (tool === 'icon') {
      icons.push({
        iconId: Number(iconSelect.value),
        cx: pt[0],
        cy: pt[1],
        size: Number(iconSize.value) / 512,
        rgb: hexToRgb(iconColor.value),
        style: Number(iconStyle.value) as IconStyle,
      });
      inpaintDirty = true;
      void refresh();
    } else if (tool === 'route') {
      if (draftPts.length < 17) {
        draftPts.push(pt);
        finishRoute.disabled = draftPts.length < 2;
        inpaintDirty = true;
        void refresh();
      }
    }
  });

  stage.addEventListener('pointermove', event => {
    if (!dragStart || !dragBox) return;
    const pt = stageCoords(event);
    if (!pt) return;
    const x = Math.min(dragStart[0], pt[0]);
    const y = Math.min(dragStart[1], pt[1]);
    const w = Math.abs(pt[0] - dragStart[0]);
    const h = Math.abs(pt[1] - dragStart[1]);
    dragBox.style.left = `${x * 100}%`;
    dragBox.style.top = `${y * 100}%`;
    dragBox.style.width = `${w * 100}%`;
    dragBox.style.height = `${h * 100}%`;
  });

  stage.addEventListener('pointerup', event => {
    if (!dragStart || !photo) return;
    const pt = stageCoords(event) ?? dragStart;
    const start = dragStart;
    dragStart = null;
    dragBox?.remove();
    dragBox = null;

    let x = Math.min(start[0], pt[0]);
    let y = Math.min(start[1], pt[1]);
    let w = Math.abs(pt[0] - start[0]);
    let h = Math.abs(pt[1] - start[1]);
    if (w < 0.025 && h < 0.025) {
      w = textVertical.checked ? 0.06 : 0.28;
      h = textVertical.checked ? 0.28 : 0.07;
      x = Math.max(0, Math.min(1 - w, start[0] - w / 2));
      y = Math.max(0, Math.min(1 - h, start[1] - h / 2));
    }
    const text = textInput.value.trim();
    if (!text) {
      textInput.focus();
      return;
    }
    const box: [number, number, number, number] = [x, y, Math.max(0.02, w), Math.max(0.02, h)];
    const sampled = sampleInkColor(photo, box);
    const rgb = textColor.dataset.userPicked === '1' ? hexToRgb(textColor.value) : sampled;
    textColor.value = rgbToHex(rgb);
    runs.push({
      text,
      box,
      rgb,
      weight: Number(textWeight.value),
      vertical: textVertical.checked,
      family: Number(textFamily.value),
    });
    inpaintDirty = true;
    void refresh();
  });

  textColor.addEventListener('input', () => { textColor.dataset.userPicked = '1'; });
  inpaintToggle.addEventListener('change', () => { void refresh(); });

  finishRoute.addEventListener('click', () => {
    if (draftPts.length < 2) return;
    routes.push(makeDraftRoute());
    draftPts = [];
    finishRoute.disabled = true;
    inpaintDirty = true;
    void refresh();
  });

  for (const key of ['text', 'icon', 'route'] as const) {
    toolButtons[key].addEventListener('click', () => setTool(key));
  }

  encodeBtn.addEventListener('click', () => {
    if (!photo) return;
    if (draftPts.length >= 2) {
      routes.push(makeDraftRoute());
      draftPts = [];
    }
    const layout = hasItems() ? { runs: [...runs], icons: [...icons], routes: [...routes] } : undefined;
    const finalPhoto = layout && inpaintToggle.checked ? inpaintOverlayRegions(photo, layout) : photo;
    close();
    onSubmit({ photo: finalPhoto, overlay: layout });
  });

  skipBtn.addEventListener('click', () => {
    if (!photo) return;
    const plain = photo;
    close();
    onSubmit({ photo: plain });
  });

  cancelBtn.addEventListener('click', () => {
    close();
    onCancel();
  });

  function close() {
    card.hidden = true;
    stage.replaceChildren();
    photo = undefined;
    originalUrl = '';
    inpaintedUrl = '';
    runs = [];
    icons = [];
    routes = [];
    draftPts = [];
  }

  return {
    async open(source: Rgba, budgetBytes: number) {
      photo = source;
      maxBytes = budgetBytes;
      runs = [];
      icons = [];
      routes = [];
      draftPts = [];
      inpaintDirty = true;
      inpaintedUrl = '';
      delete textColor.dataset.userPicked;
      populateSelects();
      originalUrl = await blobToDataUrl(await rgbaToPng(source));
      card.hidden = false;
      setTool('text');
      byId('overlay-editor-title').focus();
    },
    close,
    localize() {
      populateSelects();
      if (photo) void refresh();
    },
  };
}
