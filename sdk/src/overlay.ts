// QV section 0x04 LAYERED OVERLAY v0 & v1 (text runs + compact vector icons & routes).
// Zero external dependencies; works identically in browsers, Workers, Node, Deno, Bun and CF Workers.
// Spec: docs/overlay-format.md

export const SECTION_IMAGE = 0x03;
export const SECTION_OVERLAY = 0x04;

export const OVERLAY_WEIGHTS = [200, 300, 400, 500, 600, 700, 800, 900] as const;
export type OverlayWeight = (typeof OVERLAY_WEIGHTS)[number];

const LF = 0x0a;
const MAX_INFLATED_BYTES = 65536;

export const ICON_STYLE = {
  /** Transparent background; icon tinted with palette color. */
  BARE: 0,
  /** Crisp white casing stroke behind bare icon (e.g., map star). */
  HALO: 1,
  /** White rounded-square badge with dark border + colored icon. */
  WHITE_BADGE: 2,
  /** Solid rounded-square badge filled with palette color + white icon. */
  COLOR_BADGE: 3,
} as const;

export type IconStyle = (typeof ICON_STYLE)[keyof typeof ICON_STYLE];
export type Rgb = [number, number, number];

export interface OverlayRunInput {
  text: string;
  /** Ink box as fractions of image [x, y, width, height] in 0..1. */
  box: [number, number, number, number];
  rgb: Rgb;
  /** Weight index 0..7 (CSS 200..900) OR CSS weight 200..900. Default 600 (index 4). */
  weight?: number;
  vertical?: boolean;
  /** Font class 0..7. Default 0 (gothic). */
  family?: number;
  /** Fit mode: false = stretch glyphs, true = spread letter spacing. */
  spacing?: boolean;
}

export interface OverlayIconInput {
  /** Built-in catalog ID, 0..31. */
  iconId: number;
  /** Center as fraction of image width / height, 0..1. */
  cx: number;
  cy: number;
  /** Icon height as fraction of min(width, height), 0..0.5. */
  size: number;
  rgb: Rgb;
  style?: IconStyle;
}

export interface OverlayRouteInput {
  rgb: Rgb;
  /** Stroke width as fraction of min(width, height). */
  width: number;
  arrow?: boolean;
  smooth?: boolean;
  halo?: boolean;
  dashed?: boolean;
  /** 2..17 control points as fractions of image [x, y]. */
  pts: Array<[number, number]>;
}

export interface OverlayLayout {
  runs?: OverlayRunInput[];
  icons?: OverlayIconInput[];
  routes?: OverlayRouteInput[];
}

export interface ParsedOverlayRun {
  text: string;
  box: [number, number, number, number];
  rgb: Rgb;
  weight: OverlayWeight;
  vertical: boolean;
  family: number;
  spacing: boolean;
}

export interface ParsedOverlayIcon {
  iconId: number;
  cx: number;
  cy: number;
  size: number;
  rgb: Rgb;
  style: IconStyle;
}

export interface ParsedOverlayRoute {
  rgb: Rgb;
  width: number;
  arrow: boolean;
  smooth: boolean;
  halo: boolean;
  dashed: boolean;
  pts: Array<[number, number]>;
}

export interface ParsedOverlay {
  version: 0 | 1;
  coordBits: number;
  palette: Rgb[];
  runs: ParsedOverlayRun[];
  icons: ParsedOverlayIcon[];
  routes: ParsedOverlayRoute[];
}

export interface PackOverlayOptions {
  /** Coordinate precision bits, 8..11 (default 9 = 1/512). */
  coordBits?: number;
  /** 'auto' tries raw and raw DEFLATE and picks the smaller (default). */
  deflate?: boolean | 'auto';
  /** 'utf8' (default) or 'sjis' (requires encodeString codec). */
  charset?: 'utf8' | 'sjis';
  forceV1?: boolean;
}

export interface PackOverlayCodecs {
  encodeString?: (text: string, charset: 'utf8' | 'sjis') => Uint8Array | null;
  deflateRaw?: (bytes: Uint8Array) => Uint8Array;
}

class BitWriter {
  private readonly bits: number[] = [];

  put(value: number, n: number): void {
    for (let i = n - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    for (let i = 0; i < this.bits.length; i++) {
      if (this.bits[i]) out[i >> 3] |= 1 << (7 - (i & 7));
    }
    return out;
  }
}

class BitReader {
  pos = 0;
  private readonly totalBits: number;

  constructor(private readonly buf: Uint8Array) {
    this.totalBits = buf.length * 8;
  }

  get(n: number): number {
    if (this.pos + n > this.totalBits) throw new Error('Truncated OVERLAY section');
    let v = 0;
    for (let i = 0; i < n; i++, this.pos++) {
      v = (v << 1) | ((this.buf[this.pos >> 3] >> (7 - (this.pos & 7))) & 1);
    }
    return v;
  }

  byteOffset(): number {
    return Math.ceil(this.pos / 8);
  }
}

const bitsFor = (n: number): number => (n <= 1 ? 0 : Math.ceil(Math.log2(n)));
const quantRgb = (c: Rgb): Rgb => [
  Math.max(0, Math.min(15, Math.round(c[0] / 17))),
  Math.max(0, Math.min(15, Math.round(c[1] / 17))),
  Math.max(0, Math.min(15, Math.round(c[2] / 17))),
];
const rgbKey = (c: Rgb): string => quantRgb(c).join(',');

function normalizeWeight(weight: number | undefined): number {
  if (weight === undefined) return 4; // CSS 600
  if (weight >= 100) return Math.max(0, Math.min(7, Math.round((weight - 200) / 100)));
  return Math.max(0, Math.min(7, Math.round(weight)));
}

function packBody(
  layout: OverlayLayout,
  coordBits: number,
  charset: 'utf8' | 'sjis',
  forceV1: boolean,
  encodeString?: (text: string, charset: 'utf8' | 'sjis') => Uint8Array | null,
): { flagsBase: number; body: Uint8Array } {
  const runs = layout.runs ?? [];
  const icons = layout.icons ?? [];
  const routes = layout.routes ?? [];

  if (coordBits < 8 || coordBits > 11) throw new RangeError(`coordBits must be 8..11, got ${coordBits}`);
  if (runs.length > 255) throw new RangeError('Too many text runs (max 255)');
  if (icons.length > 63) throw new RangeError('Too many icons (max 63)');
  if (routes.length > 31) throw new RangeError('Too many routes (max 31)');

  const hasVectors = icons.length > 0 || routes.length > 0;
  const version = hasVectors || forceV1 ? 1 : 0;
  const hasFonts = runs.some(r => (r.family ?? 0) !== 0 || Boolean(r.spacing));

  const allColors: Rgb[] = [
    ...runs.map(r => r.rgb),
    ...icons.map(ic => ic.rgb),
    ...routes.map(rt => rt.rgb),
  ];
  if (allColors.length === 0) allColors.push([0, 0, 0]);

  const paletteMap = new Map<string, Rgb>();
  for (const c of allColors) {
    const q = quantRgb(c);
    const k = q.join(',');
    if (!paletteMap.has(k)) paletteMap.set(k, q);
  }
  const palette = [...paletteMap.values()];
  const maxPalette = version === 1 && hasVectors ? 16 : 8;
  if (palette.length > maxPalette) {
    throw new RangeError(`Overlay palette has ${palette.length} colors (max ${maxPalette})`);
  }
  const pIndex = new Map<string, number>(palette.map((c, i) => [c.join(','), i]));
  const cb = bitsFor(palette.length);
  const scale = 1 << coordBits;
  const clampB = (v: number) => Math.max(0, Math.min(scale - 1, Math.round(v)));

  const w = new BitWriter();
  w.put(palette.length - 1, version === 1 && hasVectors ? 4 : 3);
  for (const [r, g, b] of palette) {
    w.put(r, 4);
    w.put(g, 4);
    w.put(b, 4);
  }

  w.put(runs.length, 8);
  for (const run of runs) {
    const [x, y, bw, bh] = run.box;
    w.put(clampB(x * scale), coordBits);
    w.put(clampB(y * scale), coordBits);
    w.put(Math.max(1, clampB(bw * scale)), coordBits);
    w.put(Math.max(1, clampB(bh * scale)), coordBits);
    w.put(pIndex.get(rgbKey(run.rgb))!, cb);
    w.put(normalizeWeight(run.weight), 3);
    w.put(run.vertical ? 1 : 0, 1);
    if (hasFonts) {
      w.put(Math.max(0, Math.min(7, run.family ?? 0)), 3);
      w.put(run.spacing ? 1 : 0, 1);
    }
  }

  if (hasVectors) {
    w.put(icons.length, 6);
    for (const ic of icons) {
      if (!Number.isInteger(ic.iconId) || ic.iconId < 0 || ic.iconId > 31) {
        throw new RangeError(`iconId out of range: ${ic.iconId}`);
      }
      w.put(ic.iconId, 5);
      w.put(clampB(ic.cx * scale), coordBits);
      w.put(clampB(ic.cy * scale), coordBits);
      w.put(Math.max(1, Math.min(255, Math.round(ic.size * 512))), 8);
      w.put(pIndex.get(rgbKey(ic.rgb))!, cb);
      w.put(Math.max(0, Math.min(3, ic.style ?? 0)), 2);
    }
    w.put(routes.length, 5);
    for (const rt of routes) {
      if (rt.pts.length < 2 || rt.pts.length > 17) {
        throw new RangeError(`Route must have 2..17 points, got ${rt.pts.length}`);
      }
      w.put(pIndex.get(rgbKey(rt.rgb))!, cb);
      w.put(Math.max(0, Math.min(15, Math.round(rt.width * 256) - 1)), 4);
      w.put(rt.arrow ? 1 : 0, 1);
      w.put(rt.smooth ? 1 : 0, 1);
      w.put(rt.halo ? 1 : 0, 1);
      w.put(rt.dashed ? 1 : 0, 1);
      w.put(rt.pts.length - 2, 4);
      for (const [px, py] of rt.pts) {
        w.put(clampB(px * scale), coordBits);
        w.put(clampB(py * scale), coordBits);
      }
    }
  }

  const head = w.bytes();
  const encoder = new TextEncoder();
  const encStr = encodeString ?? ((text, cs) => (cs === 'utf8' ? encoder.encode(text) : null));
  const strings: Uint8Array[] = [];
  for (const run of runs) {
    const encoded = encStr(run.text, charset);
    if (!encoded || encoded.includes(LF)) {
      throw new RangeError('Overlay run text cannot be encoded or contains LF (0x0A)');
    }
    strings.push(encoded);
  }

  const strTotal = strings.reduce((sum, s) => sum + s.length, 0) + Math.max(0, runs.length - 1);
  const body = new Uint8Array(head.length + strTotal);
  body.set(head, 0);
  let offset = head.length;
  for (let i = 0; i < strings.length; i++) {
    if (i > 0) body[offset++] = LF;
    body.set(strings[i], offset);
    offset += strings[i].length;
  }

  const flagsBase =
    (version & 0x03) |
    (charset === 'sjis' ? 0x08 : 0) |
    ((coordBits - 8) << 4) |
    (hasVectors ? 0x40 : 0) |
    (hasFonts ? 0x80 : 0);

  return { flagsBase, body };
}

async function streamTransform(
  bytes: Uint8Array,
  transform: TransformStream<Uint8Array, Uint8Array>,
  maxBytes?: number,
): Promise<Uint8Array> {
  const writer = transform.writable.getWriter();
  const writeDone = writer.write(bytes).then(() => writer.close());
  const reader = transform.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        await reader.cancel();
        throw new Error('OVERLAY section exceeds maximum decompressed size');
      }
      chunks.push(value);
    }
    await writeDone;
  } catch (error) {
    await writeDone.catch(() => {});
    throw error;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function deflateRawAsync(bytes: Uint8Array): Promise<Uint8Array> {
  return streamTransform(bytes, new CompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>);
}

export async function inflateRawAsync(bytes: Uint8Array, maxBytes = MAX_INFLATED_BYTES): Promise<Uint8Array> {
  return streamTransform(
    bytes,
    new DecompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>,
    maxBytes,
  );
}

/** Synchronously pack an overlay layout into a QV section 0x04 value. */
export function packOverlaySync(
  layout: OverlayLayout,
  options: Omit<PackOverlayOptions, 'deflate'> & { deflate?: boolean } = {},
  codecs: PackOverlayCodecs = {},
): Uint8Array {
  const { coordBits = 9, charset = 'utf8', deflate = false, forceV1 = false } = options;
  const { flagsBase, body: raw } = packBody(layout, coordBits, charset, forceV1, codecs.encodeString);
  let body = raw;
  let flags = flagsBase;
  if (deflate) {
    if (!codecs.deflateRaw) throw new Error('deflateRaw codec required for synchronous deflate');
    body = codecs.deflateRaw(raw);
    flags |= 0x04;
  }
  const out = new Uint8Array(1 + body.length);
  out[0] = flags;
  out.set(body, 1);
  return out;
}

/**
 * Pack an overlay layout into a QV section 0x04 value.
 * With `deflate: 'auto'` (default), compresses with Web CompressionStream('deflate-raw')
 * and keeps whichever of raw or deflated is smaller.
 */
export async function packOverlay(
  layout: OverlayLayout,
  options: PackOverlayOptions = {},
  codecs: PackOverlayCodecs = {},
): Promise<Uint8Array> {
  const { coordBits = 9, charset = 'utf8', deflate = 'auto', forceV1 = false } = options;
  const { flagsBase, body: raw } = packBody(layout, coordBits, charset, forceV1, codecs.encodeString);
  let body = raw;
  let flags = flagsBase;
  if (deflate === true || (deflate === 'auto' && typeof CompressionStream !== 'undefined')) {
    const deflated = codecs.deflateRaw ? codecs.deflateRaw(raw) : await deflateRawAsync(raw);
    if (deflate === true || deflated.length < raw.length) {
      body = deflated;
      flags |= 0x04;
    }
  }
  const out = new Uint8Array(1 + body.length);
  out[0] = flags;
  out.set(body, 1);
  return out;
}

/**
 * Parse a QV section 0x04 (version 0 or version 1) value.
 * Returns null if the section uses a newer reserved version (2 or 3), per spec.
 */
export async function parseOverlay(value: Uint8Array): Promise<ParsedOverlay | null> {
  if (value.length < 1) throw new Error('Empty OVERLAY section');
  const flags = value[0];
  const version = flags & 0x03;
  if (version > 1) return null;

  const coordBits = 8 + ((flags >> 4) & 3);
  let body = value.subarray(1);
  if (flags & 0x04) body = await inflateRawAsync(body);

  const r = new BitReader(body);
  const bit6 = (flags & 0x40) !== 0;
  const hasFonts = (flags & 0x80) !== 0;
  const hasLabelsV0 = version === 0 && bit6;
  const hasVectors = version === 1 && bit6;

  const P = r.get(hasLabelsV0 || hasVectors ? 4 : 3) + 1;
  const palette: Rgb[] = [];
  for (let i = 0; i < P; i++) {
    palette.push([r.get(4) * 17, r.get(4) * 17, r.get(4) * 17]);
  }
  const colorAt = (index: number): Rgb => {
    const rgb = palette[index];
    if (!rgb) throw new Error(`OVERLAY palette index ${index} out of range (${P})`);
    return rgb;
  };

  const N = r.get(8);
  const cb = bitsFor(P);
  const scale = 1 << coordBits;
  const runs: ParsedOverlayRun[] = [];
  for (let i = 0; i < N; i++) {
    const box: [number, number, number, number] = [
      r.get(coordBits) / scale,
      r.get(coordBits) / scale,
      r.get(coordBits) / scale,
      r.get(coordBits) / scale,
    ];
    const rgb = colorAt(r.get(cb));
    const weight = OVERLAY_WEIGHTS[r.get(3)];
    const vertical = r.get(1) === 1;
    let family = 0;
    let spacing = false;
    if (hasFonts) {
      family = r.get(3);
      spacing = r.get(1) === 1;
    }
    if (hasLabelsV0 && r.get(1)) {
      // Skip legacy v0 label geometry cleanly
      r.get(20);
      colorAt(r.get(cb));
      if (r.get(1)) {
        colorAt(r.get(cb));
        r.get(3);
      }
      r.get(3);
    }
    runs.push({ text: '', box, rgb, weight, vertical, family, spacing });
  }

  const icons: ParsedOverlayIcon[] = [];
  const routes: ParsedOverlayRoute[] = [];
  if (hasVectors) {
    const nIcons = r.get(6);
    for (let i = 0; i < nIcons; i++) {
      icons.push({
        iconId: r.get(5),
        cx: r.get(coordBits) / scale,
        cy: r.get(coordBits) / scale,
        size: r.get(8) / 512,
        rgb: colorAt(r.get(cb)),
        style: r.get(2) as IconStyle,
      });
    }
    const nRoutes = r.get(5);
    for (let i = 0; i < nRoutes; i++) {
      const rgb = colorAt(r.get(cb));
      const width = (r.get(4) + 1) / 256;
      const arrow = r.get(1) === 1;
      const smooth = r.get(1) === 1;
      const halo = r.get(1) === 1;
      const dashed = r.get(1) === 1;
      const nPts = r.get(4) + 2;
      const pts: Array<[number, number]> = [];
      for (let j = 0; j < nPts; j++) {
        pts.push([r.get(coordBits) / scale, r.get(coordBits) / scale]);
      }
      routes.push({ rgb, width, arrow, smooth, halo, dashed, pts });
    }
  }

  if (N > 0) {
    const decoder = new TextDecoder(flags & 0x08 ? 'shift_jis' : 'utf-8');
    const texts: string[] = [];
    let start = r.byteOffset();
    if (start > body.length) throw new Error('Truncated OVERLAY string table');
    for (let i = start; i <= body.length; i++) {
      if (i === body.length || body[i] === LF) {
        texts.push(decoder.decode(body.subarray(start, i)));
        start = i + 1;
      }
    }
    if (texts.length !== N) throw new Error(`OVERLAY has ${texts.length} strings for ${N} runs`);
    for (let i = 0; i < N; i++) runs[i].text = texts[i];
  }

  return { version: version as 0 | 1, coordBits, palette, runs, icons, routes };
}

/** Extract the raw value bytes of the first matching section in a validated QV v2 payload. */
export function findQvSection(payload: Uint8Array, sectionType: number): Uint8Array | undefined {
  if (payload.length < 3 || payload[0] !== 0x51 || payload[1] !== 0x56 || payload[2] !== 2) return undefined;
  for (let offset = 3; offset + 3 <= payload.length;) {
    const type = payload[offset];
    const len = payload[offset + 1] | (payload[offset + 2] << 8);
    if (offset + 3 + len > payload.length) return undefined;
    if (type === sectionType) return payload.subarray(offset + 3, offset + 3 + len);
    offset += 3 + len;
  }
  return undefined;
}

/** Append a section to a QV v2 payload (caller ensures ascending section type order). */
export function appendQvSection(payload: Uint8Array, sectionType: number, value: Uint8Array): Uint8Array<ArrayBuffer> {
  if (value.length > 0xffff) throw new RangeError('QV section exceeds 65535 bytes');
  const out = new Uint8Array(new ArrayBuffer(payload.length + 3 + value.length));
  out.set(payload, 0);
  out[payload.length] = sectionType;
  out[payload.length + 1] = value.length & 0xff;
  out[payload.length + 2] = (value.length >> 8) & 0xff;
  out.set(value, payload.length + 3);
  return out;
}
