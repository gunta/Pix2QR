// Still-picture VVC encoder for Pix2QR: RGBA in, QV IMAGE format 5 out.
//
// Same contract as encoders/av1/p2q_av1.c: the caller gets the coded image and
// the encoder's reconstruction as RGBA, so the core can score a candidate
// without a decoder. The settings go through VVenC's own command-line parser
// with the flags codec lab B measured (preset, one intra picture, 10-bit,
// intra block copy, transform skip, BDPCM, optional perceptual QPA), so the
// configuration is vvencFFapp's, not a re-implementation of it.
//
// Output is format 5 (p2q_vvc_fmt.h): the SPS and PPS are dropped because the
// reader rebuilds them from a template and the picture size. Before returning,
// the wrapper rebuilds them itself and compares them with VVenC's; a stream the
// reader could not rebuild is refused (return 0), never emitted.
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "p2q_vvc_fmt.h"
#include "p2q_yuv.h"
#include "vvenc/vvenc.h"
#include "vvenc/vvencCfg.h"

enum {
  P2Q_GRAY = 1,      // 4:0:0
  P2Q_YUV444 = 2,    // not supported by VVenC: returns 0
  P2Q_10BIT = 4,     // 10-bit samples
  P2Q_QPA = 8,       // perceptual QP adaptation (VVenC --PerceptQPA 1)
  P2Q_RAW = 16,      // lab only: the whole Annex-B access unit instead of format 5
  P2Q_THREADED = 32  // lab only: the decisions vvencFFapp makes with --Threads 1
};

static const vvencPresetMode PRESETS[] = {VVENC_FASTER, VVENC_FAST, VVENC_MEDIUM, VVENC_SLOW,
                                          VVENC_SLOWER};
enum { MAX_ARGS = 48 };

typedef struct {
  uint8_t *rgba;
  int width, height, gray, bit_depth, done;
} recon_ctx;

static void on_recon(void *opaque, vvencYUVBuffer *yuv) {
  recon_ctx *ctx = opaque;
  if (!ctx->rgba || !yuv) return;
  p2q_planes planes = {{yuv->planes[0].ptr, yuv->planes[1].ptr, yuv->planes[2].ptr},
                       {yuv->planes[0].stride, yuv->planes[1].stride, yuv->planes[2].stride},
                       2, ctx->bit_depth, ctx->gray};
  p2q_yuv_to_rgba(&planes, ctx->width, ctx->height, ctx->rgba);
  ctx->done = 1;
}

static char *put_int(char *at, int v) {
  char digits[12];
  int n = 0;
  do digits[n++] = (char)('0' + v % 10); while ((v /= 10));
  while (n) *at++ = digits[--n];
  *at = 0;
  return at;
}

/** QP in quarter steps as vvencFFapp's --QP accepts it: "27", "27.25", ... */
static void qp_string(char *s, int quarter) {
  char *at = put_int(s, quarter / 4);
  if (quarter % 4) {
    *at++ = '.';
    put_int(at, (quarter % 4) * 25);
  }
}

// quantizer: QP in quarter steps, 0..252. preset: 0..4 = faster..slower.
// options: P2Q_GRAY, P2Q_10BIT, P2Q_QPA (P2Q_YUV444 fails: VVenC codes 4:0:0
// and 4:2:0 only). Returns the format-5 length, -(required length) when out_cap
// is too small (recon is still written), or 0 on failure.
int p2q_vvc_encode(const uint8_t *rgba, int width, int height, int quantizer, int preset,
                   int options, uint8_t *out, int out_cap, uint8_t *recon) {
  if (width < 1 || height < 1 || width > 4096 || height > 4096 || quantizer < 0 ||
      quantizer > 252 || preset < 0 || preset > 4 || (options & P2Q_YUV444)) {
    return 0;
  }
  const int gray = options & P2Q_GRAY ? 1 : 0, qpa = options & P2Q_QPA ? 1 : 0;
  const int bit_depth = options & P2Q_10BIT ? 10 : 8;
  const int cw = p2q_vvc_coded_side(width, gray), ch = p2q_vvc_coded_side(height, gray);
  const int id = p2q_vvc_template_id(preset, qpa, gray, bit_depth == 8);

  char size[24], qp[16], *at;
  at = put_int(size, cw);
  *at++ = 'x';
  put_int(at, ch);
  qp_string(qp, quantizer);
  const char *depth = bit_depth == 10 ? "10" : "8";
  const char *args[MAX_ARGS] = {
      "-s", size, "--fps", "1", "-f", "1",
      "--InputBitDepth", depth, "--InternalBitDepth", depth,
      "--ChromaFormatIDC", gray ? "400" : "420", "--IntraPeriod", "1", "--QP", qp,
      "--PerceptQPA", qpa ? "1" : "0", "--IBC", "1", "--TransformSkip", "1", "--BDPCM", "1",
      "--Level", "6.3", "--Threads", "0", "-v", "0"};
  int argc = 0;
  while (args[argc]) argc++;
  if (options & P2Q_THREADED) {
    static const char *const threaded[] = {"--WppBitEqual", "1", "--AMaxBT", "0",
                                           "--CabacInitPresent", "0", "--SaoEncodingRate", "0",
                                           "--SaoEncodingRateChroma", "0", NULL};
    for (int i = 0; threaded[i]; i++) args[argc++] = threaded[i];
  }

  vvenc_config cfg;
  vvenc_config_default(&cfg);
  // vvenc_set_param_list ignores --preset (only vvencFFapp registers the
  // callback that applies it), so apply it first. vvencFFapp applies it where
  // --preset appears; the preset touches none of the options lab B gave before
  // it, so this matches lab B's command line.
  if (vvenc_init_preset(&cfg, PRESETS[preset])) return 0;
  if (vvenc_set_param_list(&cfg, argc, (char **)args) != 0) return 0;
  if (vvenc_init_config_parameter(&cfg)) return 0;

  vvencEncoder *enc = vvenc_encoder_create();
  if (!enc) return 0;
  int result = 0;
  recon_ctx ctx = {recon, width, height, gray, bit_depth, 0};
  vvencYUVBuffer *yuv = NULL;
  vvencAccessUnit *au = NULL;
  uint8_t *stream = NULL;
  size_t stream_len = 0;
  if (vvenc_encoder_open(enc, &cfg)) goto done;
  if (recon) vvenc_encoder_set_RecYUVBufferCallback(enc, &ctx, on_recon);

  yuv = vvenc_YUVBuffer_alloc();
  vvenc_YUVBuffer_alloc_buffer(yuv, gray ? VVENC_CHROMA_400 : VVENC_CHROMA_420, cw, ch);
  p2q_planes planes = {{yuv->planes[0].ptr, yuv->planes[1].ptr, yuv->planes[2].ptr},
                       {yuv->planes[0].stride, yuv->planes[1].stride, yuv->planes[2].stride},
                       2, bit_depth, gray};
  p2q_rgba_to_yuv(rgba, width, height, &planes);
  // 4:2:0 codes even sides: replicate the last column and row into the pad.
  for (int y = 0; y < height; y++) {
    for (int x = width; x < cw; x++) p2q_set(&planes, 0, x, y, p2q_get(&planes, 0, width - 1, y));
  }
  for (int y = height; y < ch; y++) {
    for (int x = 0; x < cw; x++) p2q_set(&planes, 0, x, y, p2q_get(&planes, 0, x, height - 1));
  }
  yuv->sequenceNumber = 0;

  au = vvenc_accessUnit_alloc();
  vvenc_accessUnit_alloc_payload(au, cw * ch * 4 + 4096);
  bool done = false;
  for (int flush = 0; !done; flush = 1) {
    if (vvenc_encode(enc, flush ? NULL : yuv, au, &done)) goto done;
    if (au->payloadUsedSize > 0) {
      uint8_t *grown = realloc(stream, stream_len + (size_t)au->payloadUsedSize);
      if (!grown) goto done;
      stream = grown;
      memcpy(stream + stream_len, au->payload, (size_t)au->payloadUsedSize);
      stream_len += (size_t)au->payloadUsedSize;
    }
  }
  if (!stream_len || (recon && !ctx.done)) goto done;
  if (options & P2Q_RAW) {
    result = stream_len > (size_t)out_cap ? -(int)stream_len : (int)stream_len;
    if (result > 0) memcpy(out, stream, stream_len);
  } else {
    result = p2q_vvc_pack(stream, stream_len, id, width, height, out, out_cap);
  }

done:
  free(stream);
  if (au) vvenc_accessUnit_free(au, true);
  if (yuv) {
    vvenc_YUVBuffer_free_buffer(yuv);
    vvenc_YUVBuffer_free(yuv, false);
  }
  vvenc_encoder_close(enc);
  return result;
}
