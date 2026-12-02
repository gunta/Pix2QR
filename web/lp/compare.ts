import { byId, element } from '../app/dom.js';
import { type Language, translate } from '../app/i18n.js';
import { CASES } from './cases.js';
import { type Fact, type Reference, mountSwipe, reference, referenceBox, type Side } from './swipe.js';

/** compare/results.json, written by the benchmark. */
interface CodecResult {
  width: number;
  height: number;
  bytes: number;
  ssim2: number;
  butteraugli: number;
  /** Relative to compare/. */
  file: string;
  /** A PNG for browsers that cannot decode `file` (JPEG XL). */
  fallback?: string;
}

interface Results {
  placeholder?: boolean;
  budget: number;
  ecLevel: string;
  metric: string;
  codecs: Array<{ id: string; label: string }>;
  /** noFit lists codecs that could not fit the image into one QR at all. */
  images: Array<{ id: string; results: Record<string, CodecResult>; noFit?: string[] }>;
}

const results = Object.values(import.meta.glob<Results>('./compare/results.json',
  { eager: true, import: 'default' }))[0];
const files = import.meta.glob<string>('./compare/*/*', { eager: true, query: '?url', import: 'default' });

// Each codec keeps one color everywhere; the four stay apart under color-vision deficiency.
const COLORS: Record<string, string> = {
  'pix2qr-1.0': '#8a68c4',
  'pix2qr-2.0': '#862462',
  webp: '#00897a',
  jxl: '#c47f17',
};
const color = (codec: string) => COLORS[codec] ?? '#7d7287';
const shortName = (label: string) => label.replace(/\s*\(.*$/, '');
const MIMES: Record<string, string> = { avif: 'image/avif', webp: 'image/webp', jxl: 'image/jxl', png: 'image/png' };
const SVG = 'http://www.w3.org/2000/svg';

function svg<K extends keyof SVGElementTagNameMap>(name: K, attributes: Record<string, string | number>) {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  return element;
}

function imageTitle(lang: Language, id: string) {
  const useCase = CASES.find(entry => entry.id === id);
  return useCase ? translate(lang, useCase.title) : id;
}

function means() {
  return Object.fromEntries(results.codecs.map(({ id }) => {
    const scores = results.images.map(image => image.results[id]).filter(Boolean);
    const mean = (key: 'ssim2' | 'butteraugli') =>
      scores.reduce((sum, result) => sum + result[key], 0) / scores.length;
    return [id, { ssim2: mean('ssim2'), butteraugli: mean('butteraugli') }];
  }));
}

/** A horizontal bar from the zero line with a rounded data end. */
function barPath(zero: number, end: number, y: number, height: number) {
  const radius = Math.min(4, height / 2, Math.abs(end - zero));
  const sign = end >= zero ? 1 : -1;
  const tip = end - sign * radius;
  return `M${zero},${y}H${tip}`
    + `Q${end},${y} ${end},${y + radius}V${y + height - radius}`
    + `Q${end},${y + height} ${tip},${y + height}H${zero}Z`;
}

function drawChart(container: HTMLElement, lang: Language) {
  const width = Math.max(280, container.clientWidth);
  const wide = width >= 560;
  const labelWidth = wide ? 172 : 0;
  const labelHeight = wide ? 0 : 22;
  const bar = 7;
  const gap = 2;
  const groupGap = 14;
  const axisHeight = 22;
  const average = means();
  const rows = [
    { id: 'mean', title: translate(lang, 'compareMean'), values: average },
    ...results.images.map(image => ({ id: image.id, title: imageTitle(lang, image.id), values: image.results })),
  ];
  const all = rows.flatMap(row => Object.values(row.values).map(value => value.ssim2));
  const min = Math.min(0, Math.floor(Math.min(...all) / 20) * 20);
  const max = Math.max(0, Math.ceil(Math.max(...all) / 20) * 20);
  const left = labelWidth + 4;
  const right = width - 8;
  const x = (value: number) => left + (value - min) / (max - min) * (right - left);
  const groupHeight = labelHeight + results.codecs.length * (bar + gap) - gap;
  const height = axisHeight + rows.length * (groupHeight + groupGap);

  const chart = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, class: 'bars' });
  chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', translate(lang, 'compareChartLabel'));
  for (let tick = min; tick <= max; tick += 20) {
    chart.append(svg('line', { x1: x(tick), x2: x(tick), y1: axisHeight - 4, y2: height - groupGap / 2,
      class: tick === 0 ? 'zero' : 'grid' }));
    const label = svg('text', { x: x(tick), y: 12, 'text-anchor': 'middle', class: 'tick' });
    label.textContent = String(tick);
    chart.append(label);
  }
  rows.forEach((row, index) => {
    const top = axisHeight + index * (groupHeight + groupGap);
    const label = svg('text', wide
      ? { x: labelWidth, y: top + groupHeight / 2 + 5, 'text-anchor': 'end', class: 'row-label' }
      : { x: left, y: top + 15, class: 'row-label' });
    label.textContent = row.title;
    if (row.id === 'mean') label.classList.add('mean');
    chart.append(label);
    results.codecs.forEach((codec, position) => {
      const value = row.values[codec.id];
      const y = top + labelHeight + position * (bar + gap);
      if (!value) {
        const image = results.images.find(entry => entry.id === row.id);
        if (!image?.noFit?.includes(codec.id)) return;
        const mark = svg('text', { x: x(0) + 4, y: y + bar - 0.5, class: 'value no-fit', fill: color(codec.id) });
        mark.textContent = `× ${translate(lang, 'compareNoFit')}`;
        chart.append(mark);
        return;
      }
      const path = svg('path', { d: barPath(x(0), x(value.ssim2), y, bar), fill: color(codec.id) });
      const title = svg('title', {});
      title.textContent = `${row.title}, ${shortName(codec.label)}: ${value.ssim2.toFixed(1)}`;
      path.append(title);
      chart.append(path);
      // Direct labels on the mean group only; the table carries every value.
      if (row.id !== 'mean') return;
      const end = x(value.ssim2);
      const text = svg('text', { x: end + (value.ssim2 >= 0 ? 4 : -4), y: y + bar - 0.5,
        'text-anchor': value.ssim2 >= 0 ? 'start' : 'end', class: 'value' });
      text.textContent = value.ssim2.toFixed(1);
      chart.append(text);
    });
  });
  container.replaceChildren(chart);
}

function drawTable(lang: Language) {
  const formatter = new Intl.NumberFormat(lang);
  const table = byId<HTMLTableElement>('compare-table');
  const head = element('tr');
  head.append(element('th', translate(lang, 'compareImage')));
  for (const codec of results.codecs) {
    const th = element('th');
    th.scope = 'col';
    th.style.setProperty('--codec', color(codec.id));
    th.append(element('span', shortName(codec.label)));
    th.title = codec.label;
    head.append(th);
  }
  const average = means();
  const rows = results.images.map(image => {
    const tr = element('tr');
    const th = element('th', imageTitle(lang, image.id));
    th.scope = 'row';
    tr.append(th);
    const best = Math.max(...Object.values(image.results).map(result => result.ssim2));
    for (const codec of results.codecs) {
      const entry = image.results[codec.id];
      const td = element('td');
      if (entry) {
        const score = element('strong', entry.ssim2.toFixed(1));
        td.append(score);
        if (entry.ssim2 === best) {
          td.classList.add('best');
          td.append(element('span', ` (${translate(lang, 'compareBest')})`, 'visually-hidden'));
        }
        td.append(element('span', `Butteraugli ${entry.butteraugli.toFixed(2)}`),
          element('span', `${formatter.format(entry.bytes)} B, ${entry.width} × ${entry.height}`));
      } else if (image.noFit?.includes(codec.id)) {
        td.append(element('strong', '×'), element('span', translate(lang, 'compareNoFit')));
      }
      tr.append(td);
    }
    return tr;
  });
  const mean = element('tr', undefined, 'mean');
  const meanTitle = element('th', translate(lang, 'compareMean'));
  meanTitle.scope = 'row';
  mean.append(meanTitle);
  for (const codec of results.codecs) {
    const td = element('td');
    td.append(element('strong', average[codec.id].ssim2.toFixed(1)),
      element('span', `Butteraugli ${average[codec.id].butteraugli.toFixed(2)}`));
    const counted = results.images.filter(image => image.results[codec.id]).length;
    if (counted < results.images.length) {
      td.append(element('span', translate(lang, 'compareCounted')
        .replace('{n}', String(counted)).replace('{total}', String(results.images.length))));
    }
    mean.append(td);
  }
  const thead = element('thead');
  thead.append(head);
  const tbody = element('tbody');
  tbody.append(...rows, mean);
  table.replaceChildren(thead, tbody);
}

type ImageResults = Results['images'][number];

/** The viewer can show the reference itself next to the codecs. */
const ORIGINAL = 'original';

/** Pix2QR 2.0 against 1.0.1, or against WebP when 1.0.1 cannot fit the image. */
function defaultPicks(image: ImageResults) {
  return ['pix2qr-2.0', image.results['pix2qr-1.0'] ? 'pix2qr-1.0' : 'webp'];
}

function choiceName(lang: Language, id: string) {
  if (id === ORIGINAL) return translate(lang, 'caseOriginal');
  return shortName(results.codecs.find(codec => codec.id === id)?.label ?? id);
}

function sizeFact(lang: Language, { width, height }: { width: number; height: number }): Fact {
  return { term: translate(lang, 'statSize'), value: translate(lang, 'sizeValue', { width, height }) };
}

function codecFacts(lang: Language, entry: CodecResult, other?: CodecResult): Fact[] {
  const bytes = new Intl.NumberFormat(lang).format(entry.bytes);
  return [
    { term: translate(lang, 'statBytes'), value: translate(lang, 'bytesValue', { bytes }) },
    sizeFact(lang, entry),
    { term: 'SSIMULACRA2', value: entry.ssim2.toFixed(1), better: !!other && entry.ssim2 > other.ssim2 },
    { term: 'Butteraugli', value: entry.butteraugli.toFixed(2), better: !!other && entry.butteraugli < other.butteraugli },
  ];
}

function sideOf(lang: Language, image: ImageResults, id: string, otherId: string, original?: Reference): Side {
  const name = choiceName(lang, id);
  const alt = `${imageTitle(lang, image.id)}, ${name}`;
  if (id === ORIGINAL) {
    return { name, picture: original && { src: original.src, alt }, facts: original ? [sizeFact(lang, original)] : [] };
  }
  const entry = image.results[id];
  // lp-compare.mjs leaves out exactly the codecs in noFit.
  if (!entry) return { name, color: color(id), missing: translate(lang, 'compareNoFit'), facts: [] };
  const src = files[`./compare/${entry.file}`];
  const modern = { src, type: MIMES[entry.file.split('.').pop() ?? ''] ?? '' };
  return {
    name,
    color: color(id),
    picture: entry.fallback ? { src: files[`./compare/${entry.fallback}`], alt, modern } : { src, alt },
    facts: codecFacts(lang, entry, image.results[otherId]),
  };
}

/** Renders the comparison; call again when the language changes. */
export function connectCompare(originals: Record<string, string | undefined>) {
  const chart = byId('compare-chart');
  const select = byId<HTMLSelectElement>('compare-image');
  const pickers = [element('select'), element('select')] as const;
  const swipe = mountSwipe(byId('compare-swipe'), pickers);
  /** The format the visitor chose for each side; unset follows the image's default. */
  const picks: Array<string | undefined> = [undefined, undefined];
  let lang: Language = 'ja';
  let shown = 0;

  async function showImage() {
    const image = results.images.find(entry => entry.id === select.value);
    if (!image) return;
    const current = ++shown;
    const display = originals[image.id];
    const original = display ? await reference(display).catch(() => undefined) : undefined;
    if (current !== shown) return;
    const [left, right] = defaultPicks(image).map((id, index) => picks[index] ?? id);
    pickers.forEach((picker, index) => {
      picker.setAttribute('aria-label', translate(lang, index ? 'compareRight' : 'compareLeft'));
      picker.replaceChildren(...[ORIGINAL, ...results.codecs.map(codec => codec.id)].map(id => {
        const fits = id === ORIGINAL || image.results[id];
        const option = element('option', choiceName(lang, id) + (fits ? '' : ` — ${translate(lang, 'compareNoFit')}`));
        option.value = id;
        return option;
      }));
      picker.value = index ? right : left;
    });
    swipe.show(lang, original ?? referenceBox(Object.values(image.results)[0]), [
      sideOf(lang, image, left, right, original),
      sideOf(lang, image, right, left, original),
    ]);
  }

  new ResizeObserver(() => drawChart(chart, lang)).observe(chart);
  select.addEventListener('change', () => void showImage());
  pickers.forEach((picker, index) => picker.addEventListener('change', () => {
    picks[index] = picker.value;
    void showImage();
  }));
  byId('compare-preview').hidden = !results.placeholder;

  return (next: Language) => {
    lang = next;
    const formatter = new Intl.NumberFormat(lang);
    byId('compare-title').textContent = translate(lang, 'compareTitle',
      { budget: formatter.format(results.budget) });
    byId('compare-lead').textContent = translate(lang, 'compareLead',
      { budget: formatter.format(results.budget) });
    const legend = results.codecs.map(codec => {
      const item = element('li');
      item.style.setProperty('--codec', color(codec.id));
      item.append(element('b', shortName(codec.label)),
        element('span', codec.label.slice(shortName(codec.label).length).trim().replace(/^\(|\)$/g, '')));
      return item;
    });
    byId('compare-legend').replaceChildren(...legend);
    const selected = select.value || results.images[0]?.id;
    select.replaceChildren(...results.images.map(image => {
      const option = element('option', imageTitle(lang, image.id));
      option.value = image.id;
      return option;
    }));
    select.value = selected;
    drawChart(chart, lang);
    drawTable(lang);
    void showImage();
  };
}
