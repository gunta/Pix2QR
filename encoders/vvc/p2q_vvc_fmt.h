// QV IMAGE format 5: a VVC still picture without its parameter sets.
//
// Layout (see FORMAT5.md):
//   byte 0      aps_count (2 bits) << 6 | template (6 bits)
//   bytes 1..3  (width - 1) << 12 | (height - 1), 24 bits big-endian
//   aps_count x { LEB128 length, APS RBSP }      prefix APS NAL units
//   slice RBSP to the end                         the single IDR slice
// RBSP = NAL unit payload without its 2-byte header and without emulation
// prevention bytes; the slice drops trailing cabac_zero_words. The reader
// rebuilds the SPS and PPS from the template (fixed per encoder config) and
// the picture size, restores the NAL headers and emulation prevention, and
// hands VVdeC an ordinary Annex-B access unit.
#ifndef P2Q_VVC_FMT_H
#define P2Q_VVC_FMT_H
#include <stddef.h>
#include <stdint.h>

enum { P2Q_VVC_HEADER = 4, P2Q_VVC_MAX_APS = 3, P2Q_VVC_TEMPLATES = 64 };

/** template = preset * 8 + qpa * 4 + gray * 2 + (8-bit ? 1 : 0); presets 0..4.
 *  Extended preset-4 10-bit 4:2:0 templates (lab H):
 *    40, 41: --ALF 0 --CCALF 0 --SAO 0 (qpa 0, 1)
 *    42, 43: --CbQpOffset -2 --CrQpOffset -2 (qpa 0, 1)
 *    44, 45: --MaxMTTDepthI 4 (qpa 0, 1)
 *    46, 47: 10-bit integer YCgCo matrix (qpa 0, 1) */
static inline int p2q_vvc_template_id(int preset, int qpa, int gray, int eight_bit) {
  return preset * 8 + (qpa ? 4 : 0) + (gray ? 2 : 0) + (eight_bit ? 1 : 0);
}

static inline int p2q_vvc_template_gray(int id) { return id < 40 && (id & 2) != 0; }
static inline int p2q_vvc_template_ycgco(int id) { return id == 46 || id == 47; }

/** The size VVenC codes: 4:2:0 needs even sides, so odd ones gain a replicated
 *  edge that the reader crops. */
static inline int p2q_vvc_coded_side(int side, int gray) { return gray ? side : (side + 1) & ~1; }

/** 1 when the build has SPS/PPS for this template. */
int p2q_vvc_has_template(int id);

/** Writes SPS and PPS for (template, width, height) as Annex-B NAL units with
 *  4-byte start codes. Returns the length (at most 256), or 0. */
size_t p2q_vvc_param_sets(int id, int width, int height, uint8_t *out);

/** Annex-B access unit from VVenC -> format 5. Returns the length, -(length)
 *  when cap is too small, or 0 when the stream is not of the expected shape
 *  (SPS, PPS, up to 3 prefix APS, one IDR slice) or its SPS/PPS differ from
 *  the rebuilt ones. out may be NULL to measure. */
int p2q_vvc_pack(const uint8_t *annexb, size_t len, int id, int width, int height, uint8_t *out,
                 int cap);

/** Format 5 -> Annex-B access unit. Returns the length or 0 on malformed input;
 *  out may be NULL to measure. width/height/id may be NULL. */
size_t p2q_vvc_unpack(const uint8_t *data, size_t len, uint8_t *out, size_t cap, int *width,
                      int *height, int *id);

/** For the template generator: SPS and PPS RBSP (no NAL header) of an Annex-B
 *  stream. Returns 0 on success. */
int p2q_vvc_extract_ps(const uint8_t *annexb, size_t len, uint8_t *sps, size_t *sps_len,
                       uint8_t *pps, size_t *pps_len, int *slice_type);
#endif
