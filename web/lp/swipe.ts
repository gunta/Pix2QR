import { byId, element } from '../app/dom.js';
import { type Language, translate } from '../app/i18n.js';

/** One measurement under a side. `better` marks the side that wins it. */
export interface Fact {
  term: string;
  value: string;
  better?: boolean;
}

export interface Picture {
  src: string;
  alt: string;
  /** A format the browser may not decode, such as JPEG XL; `src` is its fallback. */
  modern?: { src: string; type: string };
}

export interface Side {
  name: string;
  /** The codec's color; the original has none. */
  color?: string;
  /** Without a picture the side shows `missing`, e.g. that the format cannot fit the image in one QR. */
  picture?: Picture;
  missing?: string;
  facts: Fact[];
}

export interface Box {
  width: number;
  height: number;
}

/** The encoders and the metrics work at this long edge (scripts/lp-assets.mjs, bench/lib.mjs). */
const REFERENCE_EDGE = 384;

export function referenceBox({ width, height }: Box): Box {
  const scale = REFERENCE_EDGE / Math.max(width, height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

export type Reference = Box & { src: string };

const references = new Map<string, Promise<Reference>>();

/**
 * The original at the reference size, scaled down from display.avif (twice that size), so its
 * pixels match the image every format started from.
 */
export function reference(display: string): Promise<Reference> {
  let pending = references.get(display);
  if (!pending) {
    pending = (async () => {
      const image = new Image();
      image.src = display;
      await image.decode();
      const box = referenceBox({ width: image.naturalWidth, height: image.naturalHeight });
      const canvas = element('canvas');
      canvas.width = box.width;
      canvas.height = box.height;
      const context = canvas.getContext('2d')!;
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, 0, 0, box.width, box.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve));
      if (!blob) throw new Error('Could not scale the original');
      return { ...box, src: URL.createObjectURL(blob) };
    })();
    references.set(display, pending);
  }
  return pending;
}

type Layout = 'overlay' | 'side';

const PAN_KEYS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

function pictureOf(side: Side) {
  if (!side.picture) {
    const empty = element('div', undefined, 'swipe-missing');
    empty.append(element('b', '×'), element('span', side.missing ?? ''));
    return empty;
  }
  const { src, alt, modern } = side.picture;
  const image = element('img');
  image.alt = alt;
  image.decoding = 'async';
  image.draggable = false;
  image.src = src;
  if (!modern) return image;
  const picture = element('picture');
  const source = element('source');
  source.type = modern.type;
  source.srcset = modern.src;
  picture.append(source, image);
  return picture;
}

/** Head to head: the left side's value, the measurement, the right side's value. */
function factRows(lang: Language, sides: readonly [Side, Side]) {
  const terms = [...new Set(sides.flatMap(side => side.facts.map(fact => fact.term)))];
  return terms.map(term => {
    const cell = (side: Side) => {
      const fact = side.facts.find(entry => entry.term === term);
      const td = element('td');
      if (!fact?.better) {
        td.textContent = fact?.value ?? '—';
        return td;
      }
      td.append(element('span', fact.value, 'better'),
        element('span', translate(lang, 'compareBetter'), 'visually-hidden'));
      return td;
    };
    const th = element('th', term);
    th.scope = 'row';
    const row = element('tr');
    row.append(cell(sides[0]), th, cell(sides[1]));
    return row;
  });
}

/**
 * Two images in one box the size of the reference, split by a divider or set side by side,
 * zoomed and panned together. `heads` replace the names above the sides, e.g. with pickers.
 */
export function mountSwipe(host: HTMLElement, heads?: readonly [HTMLElement, HTMLElement]) {
  const template = byId<HTMLTemplateElement>('swipe-template');
  const root = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
  host.replaceChildren(root);
  const find = <T extends HTMLElement>(selector: string) => [...root.querySelectorAll<T>(selector)];
  const [stage] = find('.swipe-stage');
  const [range] = find<HTMLInputElement>('.swipe-range');
  const [pixels] = find<HTMLButtonElement>('.swipe-pixels');
  const [facts] = find<HTMLTableElement>('.swipe-facts');
  const panes = find('.swipe-pane');
  const headSlots = find('.swipe-head');
  const layouts = find<HTMLButtonElement>('.swipe-layout button');
  const zooms = find<HTMLButtonElement>('.swipe-zoom button');
  if (heads) headSlots.forEach((slot, index) => slot.append(heads[index]));

  // pan is the visible region's top-left corner as a fraction of the image.
  const view = { layout: 'overlay' as Layout, pixels: false, zoom: 1, split: 50, pan: [0, 0] };
  const clampPan = (value: number) => Math.min(Math.max(value, 0), 1 - 1 / view.zoom);

  function apply() {
    root.dataset.layout = view.layout;
    root.dataset.zoom = String(view.zoom);
    root.classList.toggle('pixels', view.pixels);
    root.style.setProperty('--split', `${view.split}%`);
    root.style.setProperty('--zoom', String(view.zoom));
    root.style.setProperty('--pan-x', String(view.pan[0]));
    root.style.setProperty('--pan-y', String(view.pan[1]));
    range.value = String(view.split);
    stage.tabIndex = view.zoom > 1 ? 0 : -1;
    for (const button of layouts) button.setAttribute('aria-pressed', String(button.value === view.layout));
    for (const button of zooms) button.setAttribute('aria-pressed', String(Number(button.value) === view.zoom));
    pixels.setAttribute('aria-pressed', String(view.pixels));
  }

  for (const button of layouts) {
    button.addEventListener('click', () => {
      view.layout = button.value as Layout;
      apply();
    });
  }
  for (const button of zooms) {
    button.addEventListener('click', () => {
      // Keep the middle of the view where it is.
      const middle = view.pan.map(start => start + 0.5 / view.zoom);
      view.zoom = Number(button.value);
      view.pan = middle.map(point => clampPan(point - 0.5 / view.zoom));
      apply();
    });
  }
  pixels.addEventListener('click', () => {
    view.pixels = !view.pixels;
    apply();
  });
  range.addEventListener('input', () => {
    view.split = Number(range.value);
    apply();
  });

  // A drag on the divider moves it. Elsewhere it moves the divider at 1x and pans when zoomed.
  let drag: { id: number; mode: 'split' | 'pan'; x: number; y: number; offset: number; pan: number[] } | undefined;
  const splitAt = (x: number) => {
    const box = stage.getBoundingClientRect();
    view.split = Math.round(Math.min(Math.max((x - box.left) / box.width, 0), 1) * 1000) / 10;
    apply();
  };
  stage.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    const divider = (event.target as Element).closest('.swipe-divider');
    const mode = divider || (view.layout === 'overlay' && view.zoom === 1) ? 'split'
      : view.zoom > 1 ? 'pan' : undefined;
    if (!mode) return;
    event.preventDefault();
    stage.setPointerCapture(event.pointerId);
    // Grabbing the divider off-center must not make it jump.
    const box = stage.getBoundingClientRect();
    const offset = divider ? event.clientX - (box.left + box.width * view.split / 100) : 0;
    drag = { id: event.pointerId, mode, x: event.clientX, y: event.clientY, offset, pan: [...view.pan] };
    root.classList.add('dragging');
    if (mode === 'split') splitAt(event.clientX - offset);
  });
  stage.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id) return;
    if (drag.mode === 'split') {
      splitAt(event.clientX - drag.offset);
      return;
    }
    const pane = panes[0].getBoundingClientRect();
    view.pan = [
      clampPan(drag.pan[0] - (event.clientX - drag.x) / (pane.width * view.zoom)),
      clampPan(drag.pan[1] - (event.clientY - drag.y) / (pane.height * view.zoom)),
    ];
    apply();
  });
  // Capture ends on pointerup, on pointercancel and when the browser takes the pointer away.
  stage.addEventListener('lostpointercapture', event => {
    if (event.pointerId !== drag?.id) return;
    drag = undefined;
    root.classList.remove('dragging');
  });

  stage.addEventListener('keydown', event => {
    const step = PAN_KEYS[event.key];
    if (event.target !== stage || view.zoom === 1 || !step) return;
    event.preventDefault();
    // A quarter of the visible region per key press.
    view.pan = view.pan.map((start, axis) => clampPan(start + step[axis] * 0.25 / view.zoom));
    apply();
  });

  apply();

  return {
    /** Draws both sides in a box shaped like `box`; the view (zoom, divider, layout) stays. */
    show(lang: Language, box: Box, sides: readonly [Side, Side]) {
      root.style.setProperty('--ratio', String(box.width / box.height));
      sides.forEach((side, index) => {
        for (const part of [panes[index], headSlots[index]]) part.style.setProperty('--codec', side.color ?? '');
        panes[index].replaceChildren(pictureOf(side));
        if (!heads) headSlots[index].textContent = side.name;
      });
      facts.replaceChildren(...factRows(lang, sides));
      facts.hidden = !facts.rows.length;
    },
  };
}
