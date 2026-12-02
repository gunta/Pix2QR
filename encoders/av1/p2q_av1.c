// Still-picture AV1 encoder for Pix2QR: RGBA in, bare AV1 OBUs out.
//
// Output is one sequence header OBU (reduced still-picture header) and one
// frame OBU; temporal delimiters are dropped. Colour is BT.601 full range on
// sRGB (CICP 1/13/6), which is what libavif writes for sRGB input, so the
// reader can rebuild a standard AVIF around these bytes (QV IMAGE format 4).
//
// The encoder also returns its reconstructed frame as RGBA. The core scores
// that against the source, so choosing a resolution needs no decoder.
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "aom/aom.h"
#include "aom/aom_encoder.h"
#include "aom/aomcx.h"

enum { P2Q_GRAY = 1, P2Q_YUV444 = 2, P2Q_10BIT = 4 };

static int clampi(int v, int max) { return v < 0 ? 0 : v > max ? max : v; }

static int get_sample(const aom_image_t *img, int plane, int x, int y) {
  const uint8_t *row = img->planes[plane] + (size_t)y * (size_t)img->stride[plane];
  return (img->fmt & AOM_IMG_FMT_HIGHBITDEPTH) ? ((const uint16_t *)row)[x] : row[x];
}

static void set_sample(aom_image_t *img, int plane, int x, int y, int v) {
  uint8_t *row = img->planes[plane] + (size_t)y * (size_t)img->stride[plane];
  if (img->fmt & AOM_IMG_FMT_HIGHBITDEPTH) ((uint16_t *)row)[x] = (uint16_t)v;
  else row[x] = (uint8_t)v;
}

// BT.601 full range. Coefficients carry 16 fractional bits; samples are scaled
// from 0..255 to 0..max (255 or 1023) with rounding, so 10-bit keeps the
// precision that 8-bit YUV would round away.
static int scaled(int64_t value, int64_t den, int max, int offset) {
  const int64_t num = value * max;
  const int64_t d = den * 255;
  return clampi(offset + (int)((num + (num >= 0 ? d / 2 : -d / 2)) / d), max);
}

static void rgba_to_yuv(const uint8_t *rgba, int w, int h, int options, aom_image_t *img) {
  const int max = (int)(1u << img->bit_depth) - 1, mid = (max + 1) / 2;
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      const uint8_t *p = rgba + 4 * (y * w + x);
      set_sample(img, 0, x, y, scaled(19595LL * p[0] + 38470LL * p[1] + 7471LL * p[2], 65536, max, 0));
    }
  }
  const int sub = options & P2Q_YUV444 ? 0 : 1;
  const int cw = (w + sub) >> sub, ch = (h + sub) >> sub;
  for (int y = 0; y < ch; y++) {
    for (int x = 0; x < cw; x++) {
      if (options & P2Q_GRAY) {
        set_sample(img, 1, x, y, mid);
        set_sample(img, 2, x, y, mid);
        continue;
      }
      int64_t r = 0, g = 0, b = 0, n = 0;
      // Box filter over the co-sited block: one pixel at 4:4:4, 2x2 at 4:2:0.
      for (int dy = 0; dy <= sub; dy++) {
        for (int dx = 0; dx <= sub; dx++) {
          const int sx = (x << sub) + dx, sy = (y << sub) + dy;
          if (sx >= w || sy >= h) continue;
          const uint8_t *p = rgba + 4 * (sy * w + sx);
          r += p[0]; g += p[1]; b += p[2]; n++;
        }
      }
      set_sample(img, 1, x, y, scaled(-11059 * r - 21709 * g + 32768 * b, 65536 * n, max, mid));
      set_sample(img, 2, x, y, scaled(32768 * r - 27439 * g - 5329 * b, 65536 * n, max, mid));
    }
  }
}

// Bilinear chroma upsampling with centred samples, as libavif does by default.
static int chroma_at(const aom_image_t *img, int plane, int x, int y, int sub, int cw, int ch) {
  if (!sub) return get_sample(img, plane, x, y);
  // Chroma sample i covers luma 2i..2i+1, so luma x sits at chroma (x - 0.5) / 2:
  // even x is 3/4 of the way from i-1 to i, odd x is 1/4 of the way from i to i+1.
  const int x0 = (x - 1) >> 1, y0 = (y - 1) >> 1;
  const int wx = (x & 1) ? 1 : 3, wy = (y & 1) ? 1 : 3;  // weight of x0+1 / y0+1, in quarters
  const int xa = x0 < 0 ? 0 : x0, xb = x0 + 1 >= cw ? cw - 1 : x0 + 1;
  const int ya = y0 < 0 ? 0 : y0, yb = y0 + 1 >= ch ? ch - 1 : y0 + 1;
  const int top = (4 - wx) * get_sample(img, plane, xa, ya) + wx * get_sample(img, plane, xb, ya);
  const int bottom = (4 - wx) * get_sample(img, plane, xa, yb) + wx * get_sample(img, plane, xb, yb);
  return ((4 - wy) * top + wy * bottom + 8) >> 4;
}

// The recon image from AV1_GET_NEW_FRAME_IMAGE does not set bit_depth, so the
// caller passes it.
static void yuv_to_rgba(const aom_image_t *img, int bit_depth, int w, int h, int options,
                        uint8_t *rgba) {
  const int max = (1 << bit_depth) - 1, mid = (max + 1) / 2;
  const int gray = options & P2Q_GRAY;
  const int sub = options & P2Q_YUV444 ? 0 : 1;
  const int cw = (w + sub) >> sub, ch = (h + sub) >> sub;
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      // Work in 8-bit units with 16 fractional bits.
      const int64_t yy = (int64_t)get_sample(img, 0, x, y) * 255 * 65536 / max;
      int64_t cb = 0, cr = 0;
      if (!gray) {
        cb = (int64_t)(chroma_at(img, 1, x, y, sub, cw, ch) - mid) * 255 / max;
        cr = (int64_t)(chroma_at(img, 2, x, y, sub, cw, ch) - mid) * 255 / max;
      }
      uint8_t *p = rgba + 4 * (y * w + x);
      p[0] = (uint8_t)clampi((int)((yy + 91881 * cr + 32768) >> 16), 255);
      p[1] = (uint8_t)clampi((int)((yy - 22554 * cb - 46802 * cr + 32768) >> 16), 255);
      p[2] = (uint8_t)clampi((int)((yy + 116130 * cb + 32768) >> 16), 255);
      p[3] = 255;
    }
  }
}

// Copy OBUs except temporal delimiters (type 2). Returns bytes written, or 0
// for a malformed stream. dst may be NULL to measure.
static size_t copy_obus(const uint8_t *src, size_t len, uint8_t *dst) {
  size_t at = 0, out = 0;
  while (at < len) {
    const uint8_t header = src[at];
    const int type = (header >> 3) & 15, ext = (header >> 2) & 1, has_size = (header >> 1) & 1;
    if (!has_size) return 0;
    size_t size = 0, i = 0, pos = at + 1 + (size_t)ext;
    for (;; i++) {
      if (pos + i >= len || i >= 8) return 0;
      const uint8_t byte = src[pos + i];
      size |= (size_t)(byte & 127) << (7 * i);
      if (!(byte & 128)) break;
    }
    const size_t total = 1 + (size_t)ext + i + 1 + size;
    if (at + total > len) return 0;
    if (type != 2) {
      if (dst) memcpy(dst + out, src + at, total);
      out += total;
    }
    at += total;
  }
  return out;
}

// quantizer: 0..63, lower is better. speed: libaom cpu-used 0..9.
// options: P2Q_GRAY (4:0:0) or P2Q_YUV444 (neither means 4:2:0), plus
// P2Q_10BIT to code 10-bit samples (better precision for the same bytes).
// recon: optional width*height*4 RGBA output of the decoded picture.
// Returns the OBU length, -(required length) when out_cap is too small (recon
// is still written), or 0 on failure.
int p2q_av1_encode(const uint8_t *rgba, int width, int height, int quantizer, int speed,
                   int options, uint8_t *out, int out_cap, uint8_t *recon) {
  if (width < 1 || height < 1 || width > 4096 || height > 4096 || quantizer < 0 ||
      quantizer > 63 || speed < 0 || speed > 9) {
    return 0;
  }
  const int gray = options & P2Q_GRAY, yuv444 = !gray && (options & P2Q_YUV444);
  const int hbd = options & P2Q_10BIT;
  if (gray) options &= ~P2Q_YUV444;
  aom_codec_iface_t *iface = aom_codec_av1_cx();
  aom_codec_enc_cfg_t cfg;
  if (aom_codec_enc_config_default(iface, &cfg, AOM_USAGE_ALL_INTRA)) return 0;
  cfg.g_w = (unsigned)width;
  cfg.g_h = (unsigned)height;
  cfg.g_limit = 1;
  cfg.g_threads = 1;
  cfg.g_lag_in_frames = 0;
  cfg.g_profile = yuv444 ? 1 : 0;
  cfg.g_bit_depth = hbd ? AOM_BITS_10 : AOM_BITS_8;
  cfg.g_input_bit_depth = hbd ? 10 : 8;
  cfg.monochrome = gray ? 1 : 0;
  cfg.rc_end_usage = AOM_Q;
  cfg.rc_min_quantizer = (unsigned)quantizer;
  cfg.rc_max_quantizer = (unsigned)quantizer;

  aom_codec_ctx_t codec;
  if (aom_codec_enc_init(&codec, iface, &cfg, hbd ? AOM_CODEC_USE_HIGHBITDEPTH : 0)) return 0;
  int result = 0;
  aom_image_t img;
  const aom_img_fmt_t fmt =
      (yuv444 ? AOM_IMG_FMT_I444 : AOM_IMG_FMT_I420) | (hbd ? AOM_IMG_FMT_HIGHBITDEPTH : 0);
  if (aom_codec_control(&codec, AOME_SET_CPUUSED, speed) ||
      aom_codec_control(&codec, AOME_SET_CQ_LEVEL, quantizer) ||
      aom_codec_control(&codec, AOME_SET_TUNING, AOM_TUNE_IQ) ||
      aom_codec_control(&codec, AV1E_SET_COLOR_PRIMARIES, AOM_CICP_CP_BT_709) ||
      aom_codec_control(&codec, AV1E_SET_TRANSFER_CHARACTERISTICS, AOM_CICP_TC_SRGB) ||
      aom_codec_control(&codec, AV1E_SET_MATRIX_COEFFICIENTS, AOM_CICP_MC_BT_601) ||
      aom_codec_control(&codec, AV1E_SET_COLOR_RANGE, AOM_CR_FULL_RANGE) ||
      !aom_img_alloc(&img, fmt, (unsigned)width, (unsigned)height, 16)) {
    aom_codec_destroy(&codec);
    return 0;
  }
  img.monochrome = gray;
  img.range = AOM_CR_FULL_RANGE;
  img.bit_depth = hbd ? 10 : 8;
  rgba_to_yuv(rgba, width, height, options, &img);

  uint8_t *buf = NULL;
  size_t buf_len = 0;
  int fail = 0;
  // Drain packets after each call: the next call clears the packet list.
  for (int flush = 0; !fail && flush < 2; flush++) {
    if (aom_codec_encode(&codec, flush ? NULL : &img, 0, 1, 0)) {
      fail = 1;
      break;
    }
    if (!flush && recon) {
      aom_image_t frame;
      if (aom_codec_control(&codec, AV1_GET_NEW_FRAME_IMAGE, &frame)) {
        fail = 1;
        break;
      }
      yuv_to_rgba(&frame, hbd ? 10 : 8, width, height, options, recon);
    }
    aom_codec_iter_t iter = NULL;
    const aom_codec_cx_pkt_t *pkt;
    while ((pkt = aom_codec_get_cx_data(&codec, &iter))) {
      if (pkt->kind != AOM_CODEC_CX_FRAME_PKT) continue;
      uint8_t *grown = realloc(buf, buf_len + pkt->data.frame.sz);
      if (!grown) {
        fail = 1;
        break;
      }
      buf = grown;
      memcpy(buf + buf_len, pkt->data.frame.buf, pkt->data.frame.sz);
      buf_len += pkt->data.frame.sz;
    }
  }
  if (!fail && buf_len) {
    const size_t written = copy_obus(buf, buf_len, NULL);
    if (written == 0 || written > INT32_MAX) {
      result = 0;
    } else if ((int)written > out_cap) {
      result = -(int)written;
    } else {
      copy_obus(buf, buf_len, out);
      result = (int)written;
    }
  }
  free(buf);
  aom_img_free(&img);
  aom_codec_destroy(&codec);
  return result;
}
