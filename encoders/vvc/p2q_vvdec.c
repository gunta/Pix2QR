// QV IMAGE format 5 decoder for Pix2QR readers: format-5 bytes in, RGBA out.
// No browser decodes VVC, so the reader ships this (VVdeC, single thread).
// The SPS/PPS come from the format's templates (p2q_vvc_fmt.c); the colour
// conversion is the encoder's (p2q_yuv.h), so the picture equals the
// reconstruction the encoder scored.
#include <stdint.h>
#include <stdlib.h>

#include "p2q_vvc_fmt.h"
#include "p2q_yuv.h"
#include "vvdec/vvdec.h"

/** (width << 16 | height) of a format-5 image, or 0 when it is not one this build reads. */
int p2q_vvc_dims(const uint8_t *data, int len) {
  int w, h;
  if (len < 1 || !p2q_vvc_unpack(data, (size_t)len, NULL, 0, &w, &h, NULL)) return 0;
  return w << 16 | h;
}

/** Decode an Annex-B access unit and convert the top-left width x height to RGBA. */
static int decode_annexb(uint8_t *au_bytes, size_t len, int width, int height, int gray, int ycgco,
                         uint8_t *rgba) {
  vvdecParams params;
  vvdec_params_default(&params);
  params.threads = 0;
  params.parseDelay = 0;
  params.logLevel = VVDEC_SILENT;
  vvdecDecoder *dec = vvdec_decoder_open(&params);
  if (!dec) return 0;
  vvdecAccessUnit *au = vvdec_accessUnit_alloc();
  au->payload = au_bytes;
  au->payloadSize = (int)len;
  au->payloadUsedSize = (int)len;
  vvdecFrame *frame = NULL;
  int ok = 0;
  int rc = vvdec_decode(dec, au, &frame);
  while (!frame && (rc == VVDEC_OK || rc == VVDEC_TRY_AGAIN)) rc = vvdec_flush(dec, &frame);
  if (frame && (int)frame->width >= width && (int)frame->height >= height &&
      (gray ? frame->numPlanes >= 1 : frame->numPlanes == 3)) {
    const int bytes = (int)frame->planes[0].bytesPerSample;
    p2q_planes planes = {{frame->planes[0].ptr, frame->planes[1].ptr, frame->planes[2].ptr},
                         {frame->planes[0].stride / bytes, frame->planes[1].stride / bytes,
                          frame->planes[2].stride / bytes},
                         bytes, (int)frame->bitDepth, gray, ycgco};
    p2q_yuv_to_rgba(&planes, width, height, rgba);
    ok = 1;
  }
  if (frame) vvdec_frame_unref(dec, frame);
  au->payload = NULL;
  vvdec_accessUnit_free(au);
  vvdec_decoder_close(dec);
  return ok;
}

/** Format 5 -> RGBA (width * height * 4 bytes, see p2q_vvc_dims). Returns 1,
 *  -(required bytes) when rgba_cap is too small, or 0 on failure. */
int p2q_vvc_decode(const uint8_t *data, int len, uint8_t *rgba, int rgba_cap) {
  int w, h, id;
  if (len < 1) return 0;
  const size_t n = p2q_vvc_unpack(data, (size_t)len, NULL, 0, &w, &h, &id);
  if (!n) return 0;
  const int need = w * h * 4;
  if (need > rgba_cap) return -need;
  uint8_t *au = malloc(n);
  if (!au) return 0;
  int ok = p2q_vvc_unpack(data, (size_t)len, au, n, NULL, NULL, NULL) == n &&
           decode_annexb(au, n, w, h, p2q_vvc_template_gray(id), p2q_vvc_template_ycgco(id), rgba);
  free(au);
  return ok;
}

/** Lab only: decode a raw Annex-B stream (vvencFFapp output) to RGBA. */
int p2q_vvc_decode_annexb(const uint8_t *data, int len, int width, int height, int gray,
                          uint8_t *rgba) {
  uint8_t *copy = malloc((size_t)len);
  if (!copy) return 0;
  for (int i = 0; i < len; i++) copy[i] = data[i];
  const int ok = decode_annexb(copy, (size_t)len, width, height, gray, 0, rgba);
  free(copy);
  return ok;
}
