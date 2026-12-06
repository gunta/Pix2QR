// Font classes (3 bits) and canvas ink-box fitting for QV section 0x04 Layered Overlay.

const GOTHIC = '"Hiragino Sans","Hiragino Kaku Gothic ProN","Noto Sans CJK JP","Noto Sans JP","Yu Gothic",Meiryo,system-ui,sans-serif';

export const OVERLAY_FAMILIES = [
  GOTHIC,                                                   // 0 gothic (default)
  `"Hiragino Maru Gothic ProN","Zen Maru Gothic",${GOTHIC}`, // 1 rounded gothic
  `"Tsukushi A Round Gothic","M PLUS Rounded 1c",${GOTHIC}`, // 2 rounded gothic, bold
  `"BIZ UDGothic",${GOTHIC}`,                               // 3 UD gothic
  `"Avenir Next","Montserrat",${GOTHIC}`,                   // 4 geometric Latin
  `"Futura","Jost",${GOTHIC}`,                              // 5 geometric Latin, narrow
  `"Arial Rounded MT Bold","Nunito",${GOTHIC}`,             // 6 rounded Latin
  `"Hiragino Mincho ProN","Noto Serif JP",serif`,           // 7 mincho
] as const;

export interface InkMetrics {
  width: number;
  L: number;
  R: number;
  A: number;
  D: number;
}

/** Measure glyph ink extents from canvas pixels (WebKit measureText reports advance as ink width). */
export function measureInk(
  ctx: CanvasRenderingContext2D,
  text: string,
  weight: number,
  stack: string,
): InkMetrics {
  const font = `${weight} 100px ${stack}`;
  ctx.font = font;
  const width = ctx.measureText(text).width;
  const c = ctx.canvas;
  c.width = Math.max(1, Math.ceil(width) + 200);
  c.height = 200;
  ctx.font = font;
  ctx.fillStyle = '#000';
  ctx.fillText(text, 100, 140);
  const { data } = ctx.getImageData(0, 0, c.width, c.height);
  let x0 = c.width;
  let x1 = -1;
  let y0 = c.height;
  let y1 = -1;
  for (let y = 0; y < c.height; y++) {
    for (let x = 0; x < c.width; x++) {
      if (data[(y * c.width + x) * 4 + 3] > 32) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < x0 || y1 < y0) return { width, L: 0, R: Math.max(1, width), A: 80, D: 20 };
  return { width, L: 100 - x0, R: x1 + 1 - 100, A: 140 - y0, D: y1 + 1 - 140 };
}

export interface RunLayout {
  stack: string;
  size: number;
  y: number;
  x?: number;
  k?: number;
  textLength?: number;
  xs?: number[];
}

export function layoutRun(
  ctx: CanvasRenderingContext2D,
  text: string,
  weight: number,
  family: number,
  w: number,
  h: number,
  spacing: boolean,
): RunLayout {
  const stack = OVERLAY_FAMILIES[family] ?? OVERLAY_FAMILIES[0];
  const { width, L, R, A, D } = measureInk(ctx, text, weight, stack);
  let u = h / (A + D);
  if (!spacing) {
    const k = w / ((L + R) * u);
    if (k >= 0.6 && k <= 1.5) {
      return { stack, size: u * 100, k, x: L * u * k, y: h - D * u, textLength: width * u * k };
    }
  }
  let y = h - D * u;
  if ((L + R) * u > w) {
    u = w / (L + R);
    y = h / 2 + ((A - D) / 2) * u;
  }
  const chars = [...text];
  ctx.font = `${weight} 100px ${stack}`;
  const adv = chars.map(ch => ctx.measureText(ch).width * u);
  const extra = w - (L + R) * u;
  const gap = chars.length > 1 ? extra / (chars.length - 1) : 0;
  const xs: number[] = [];
  let x = L * u + (chars.length > 1 ? 0 : extra / 2);
  for (let j = 0; j < chars.length; j++) {
    xs.push(x);
    x += adv[j] + gap;
  }
  return { stack, size: u * 100, y, xs };
}
