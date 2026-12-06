// Native twin of p2q_vvc.wasm / p2q_vvdec.wasm (same C, native VVenC/VVdeC), for
// build.sh templates and for checking the wasm against native bytes.
//   cli enc <in.rgba> <w> <h> <q4> <preset> <options> <out.bin> [recon.rgba]
//   cli dec <in.bin> <out.rgba>                 format 5 -> RGBA, prints "w h"
//   cli decraw <in.266> <w> <h> <gray> <out.rgba>
//   cli ps <in.266>                             SPS/PPS RBSP hex and slice type
//   cli regen <template> <w> <h>                rebuilt SPS+PPS Annex-B hex
//   cli yuv <in.rgba> <w> <h> <bits> <gray> <out.yuv>   the encoder's input planes (16-bit LE)
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "p2q_vvc_fmt.h"
#include "p2q_yuv.h"

int p2q_vvc_encode(const uint8_t *rgba, int width, int height, int quantizer, int preset,
                   int options, uint8_t *out, int out_cap, uint8_t *recon);
int p2q_vvc_decode(const uint8_t *data, int len, uint8_t *rgba, int rgba_cap);
int p2q_vvc_dims(const uint8_t *data, int len);
int p2q_vvc_decode_annexb(const uint8_t *data, int len, int width, int height, int gray,
                          uint8_t *rgba);

static uint8_t *slurp(const char *path, size_t *len) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  fseek(f, 0, SEEK_END);
  *len = (size_t)ftell(f);
  fseek(f, 0, SEEK_SET);
  uint8_t *buf = malloc(*len + 1);
  if (fread(buf, 1, *len, f) != *len) *len = 0;
  fclose(f);
  return buf;
}

static int spit(const char *path, const uint8_t *buf, size_t len) {
  FILE *f = fopen(path, "wb");
  if (!f) return 1;
  fwrite(buf, 1, len, f);
  return fclose(f);
}

static void hex(const uint8_t *p, size_t n) {
  for (size_t i = 0; i < n; i++) printf("%02x", p[i]);
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  size_t len = 0;
  if (!strcmp(argv[1], "enc") && argc >= 9) {
    uint8_t *rgba = slurp(argv[2], &len);
    const int w = atoi(argv[3]), h = atoi(argv[4]);
    if (!rgba || len != (size_t)w * h * 4) return 3;
    const int cap = 1 << 22;
    uint8_t *out = malloc(cap), *recon = argc > 9 ? malloc((size_t)w * h * 4) : NULL;
    const int r = p2q_vvc_encode(rgba, w, h, atoi(argv[5]), atoi(argv[6]), atoi(argv[7]), out, cap, recon);
    printf("%d\n", r);
    if (r > 0) spit(argv[8], out, (size_t)r);
    if (r > 0 && recon) spit(argv[9], recon, (size_t)w * h * 4);
    return r > 0 ? 0 : 1;
  }
  if (!strcmp(argv[1], "dec") && argc >= 4) {
    uint8_t *data = slurp(argv[2], &len);
    const int dims = data ? p2q_vvc_dims(data, (int)len) : 0;
    if (!dims) return 3;
    const int w = dims >> 16, h = dims & 0xFFFF;
    uint8_t *rgba = malloc((size_t)w * h * 4);
    if (p2q_vvc_decode(data, (int)len, rgba, w * h * 4) != 1) return 1;
    printf("%d %d\n", w, h);
    return spit(argv[3], rgba, (size_t)w * h * 4);
  }
  if (!strcmp(argv[1], "decraw") && argc >= 7) {
    uint8_t *data = slurp(argv[2], &len);
    const int w = atoi(argv[3]), h = atoi(argv[4]);
    uint8_t *rgba = malloc((size_t)w * h * 4);
    if (!data || !p2q_vvc_decode_annexb(data, (int)len, w, h, atoi(argv[5]), rgba)) return 1;
    return spit(argv[6], rgba, (size_t)w * h * 4);
  }
  if (!strcmp(argv[1], "ps") && argc >= 3) {
    uint8_t *data = slurp(argv[2], &len);
    uint8_t sps[256], pps[256];
    size_t sl, pl;
    int slice;
    if (!data || p2q_vvc_extract_ps(data, len, sps, &sl, pps, &pl, &slice)) return 1;
    printf("sps ");
    hex(sps, sl);
    printf("\npps ");
    hex(pps, pl);
    printf("\nslice %d\n", slice);
    return 0;
  }
  if (!strcmp(argv[1], "yuv") && argc >= 8) {
    uint8_t *rgba = slurp(argv[2], &len);
    const int w = atoi(argv[3]), h = atoi(argv[4]), gray = atoi(argv[6]);
    const int cw = p2q_vvc_coded_side(w, gray), ch = p2q_vvc_coded_side(h, gray);
    const size_t luma = (size_t)cw * ch, chroma = gray ? 0 : luma / 4;
    uint16_t *buf = calloc(luma + 2 * chroma, 2);
    p2q_planes planes = {{buf, buf + luma, buf + luma + chroma}, {cw, cw / 2, cw / 2}, 2, atoi(argv[5]), gray};
    p2q_rgba_to_yuv(rgba, w, h, &planes);
    for (int y = 0; y < h; y++)
      for (int x = w; x < cw; x++) p2q_set(&planes, 0, x, y, p2q_get(&planes, 0, w - 1, y));
    for (int y = h; y < ch; y++)
      for (int x = 0; x < cw; x++) p2q_set(&planes, 0, x, y, p2q_get(&planes, 0, x, h - 1));
    return spit(argv[7], (uint8_t *)buf, 2 * (luma + 2 * chroma));
  }
  if (!strcmp(argv[1], "regen") && argc >= 5) {
    uint8_t out[1024];
    const size_t n = p2q_vvc_param_sets(atoi(argv[2]), atoi(argv[3]), atoi(argv[4]), out);
    if (!n) return 1;
    hex(out, n);
    printf("\n");
    return 0;
  }
  return 2;
}
