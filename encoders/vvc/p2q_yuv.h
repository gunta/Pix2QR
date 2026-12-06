// BT.601 full-range RGBA <-> YUV for Pix2QR, copied from encoders/av1/p2q_av1.c
// (same coefficients and rounding) and generalised to any plane layout, so the
// VVC encoder's input, its reconstruction and the VVC decoder's output all use
// one conversion. 4:2:0 chroma: box filter down, centred bilinear up.
#ifndef P2Q_YUV_H
#define P2Q_YUV_H
#include <stddef.h>
#include <stdint.h>

typedef struct {
  void *ptr[3];
  ptrdiff_t stride[3];  // in samples
  int bytes;            // bytes per sample, 1 or 2
  int bit_depth;        // 8 or 10
  int gray;             // 4:0:0: no chroma planes
  int ycgco;            // 1: exact 10-bit integer YCgCo; 0: BT.601 full-range
} p2q_planes;

static inline int p2q_clampi(int v, int max) { return v < 0 ? 0 : v > max ? max : v; }

static inline int p2q_get(const p2q_planes *p, int c, int x, int y) {
  const ptrdiff_t at = (ptrdiff_t)y * p->stride[c] + x;
  return p->bytes == 2 ? ((const uint16_t *)p->ptr[c])[at] : ((const uint8_t *)p->ptr[c])[at];
}

static inline void p2q_set(p2q_planes *p, int c, int x, int y, int v) {
  const ptrdiff_t at = (ptrdiff_t)y * p->stride[c] + x;
  if (p->bytes == 2) ((uint16_t *)p->ptr[c])[at] = (uint16_t)v;
  else ((uint8_t *)p->ptr[c])[at] = (uint8_t)v;
}

static inline int p2q_scaled(int64_t value, int64_t den, int max, int offset) {
  const int64_t num = value * max;
  const int64_t d = den * 255;
  return p2q_clampi(offset + (int)((num + (num >= 0 ? d / 2 : -d / 2)) / d), max);
}

// Writes w x h luma and ((w+1)/2) x ((h+1)/2) chroma (4:2:0 only).
static void p2q_rgba_to_yuv(const uint8_t *rgba, int w, int h, p2q_planes *img) {
  const int max = (1 << img->bit_depth) - 1, mid = (max + 1) / 2;
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      const uint8_t *p = rgba + 4 * ((size_t)y * w + x);
      const int yv = img->ycgco
          ? (int)p[0] + 2 * (int)p[1] + (int)p[2]
          : p2q_scaled(19595LL * p[0] + 38470LL * p[1] + 7471LL * p[2], 65536, max, 0);
      p2q_set(img, 0, x, y, yv);
    }
  }
  if (img->gray) return;
  const int cw = (w + 1) >> 1, ch = (h + 1) >> 1;
  for (int y = 0; y < ch; y++) {
    for (int x = 0; x < cw; x++) {
      int64_t r = 0, g = 0, b = 0, n = 0;
      for (int dy = 0; dy <= 1; dy++) {
        for (int dx = 0; dx <= 1; dx++) {
          const int sx = 2 * x + dx, sy = 2 * y + dy;
          if (sx >= w || sy >= h) continue;
          const uint8_t *p = rgba + 4 * ((size_t)sy * w + sx);
          r += p[0]; g += p[1]; b += p[2]; n++;
        }
      }
      if (img->ycgco) {
        const int64_t cg_num = -r + 2 * g - b;
        const int64_t co_num = 2 * r - 2 * b;
        const int cg = 512 + (int)((cg_num + (cg_num >= 0 ? n / 2 : -n / 2)) / n);
        const int co = 512 + (int)((co_num + (co_num >= 0 ? n / 2 : -n / 2)) / n);
        p2q_set(img, 1, x, y, p2q_clampi(cg, max));
        p2q_set(img, 2, x, y, p2q_clampi(co, max));
      } else {
        p2q_set(img, 1, x, y, p2q_scaled(-11059 * r - 21709 * g + 32768 * b, 65536 * n, max, mid));
        p2q_set(img, 2, x, y, p2q_scaled(32768 * r - 27439 * g - 5329 * b, 65536 * n, max, mid));
      }
    }
  }
}

static inline int p2q_chroma_at(const p2q_planes *img, int plane, int x, int y, int cw, int ch) {
  const int x0 = (x - 1) >> 1, y0 = (y - 1) >> 1;
  const int wx = (x & 1) ? 1 : 3, wy = (y & 1) ? 1 : 3;
  const int xa = x0 < 0 ? 0 : x0, xb = x0 + 1 >= cw ? cw - 1 : x0 + 1;
  const int ya = y0 < 0 ? 0 : y0, yb = y0 + 1 >= ch ? ch - 1 : y0 + 1;
  const int top = (4 - wx) * p2q_get(img, plane, xa, ya) + wx * p2q_get(img, plane, xb, ya);
  const int bottom = (4 - wx) * p2q_get(img, plane, xa, yb) + wx * p2q_get(img, plane, xb, yb);
  return ((4 - wy) * top + wy * bottom + 8) >> 4;
}

static void p2q_yuv_to_rgba(const p2q_planes *img, int w, int h, uint8_t *rgba) {
  const int max = (1 << img->bit_depth) - 1, mid = (max + 1) / 2;
  const int cw = (w + 1) >> 1, ch = (h + 1) >> 1;
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      uint8_t *p = rgba + 4 * ((size_t)y * w + x);
      if (img->ycgco && !img->gray) {
        const int yv = p2q_get(img, 0, x, y);
        const int cg = p2q_chroma_at(img, 1, x, y, cw, ch) - 512;
        const int co = p2q_chroma_at(img, 2, x, y, cw, ch) - 512;
        const int tmp = yv - cg;
        p[0] = (uint8_t)p2q_clampi((tmp + co + 2) >> 2, 255);
        p[1] = (uint8_t)p2q_clampi((yv + cg + 2) >> 2, 255);
        p[2] = (uint8_t)p2q_clampi((tmp - co + 2) >> 2, 255);
        p[3] = 255;
        continue;
      }
      const int64_t yy = (int64_t)p2q_get(img, 0, x, y) * 255 * 65536 / max;
      int64_t cb = 0, cr = 0;
      if (!img->gray) {
        cb = (int64_t)(p2q_chroma_at(img, 1, x, y, cw, ch) - mid) * 255 / max;
        cr = (int64_t)(p2q_chroma_at(img, 2, x, y, cw, ch) - mid) * 255 / max;
      }
      p[0] = (uint8_t)p2q_clampi((int)((yy + 91881 * cr + 32768) >> 16), 255);
      p[1] = (uint8_t)p2q_clampi((int)((yy - 22554 * cb - 46802 * cr + 32768) >> 16), 255);
      p[2] = (uint8_t)p2q_clampi((int)((yy + 116130 * cb + 32768) >> 16), 255);
      p[3] = 255;
    }
  }
}
#endif
