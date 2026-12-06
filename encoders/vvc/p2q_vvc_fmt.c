// QV IMAGE format 5 packing and SPS/PPS rebuilding. See p2q_vvc_fmt.h.
#include "p2q_vvc_fmt.h"

#include <stdlib.h>
#include <string.h>

typedef struct {
  uint8_t slice_type;
  uint8_t sps_len, pps_len;
  const uint8_t *sps, *pps;  // RBSP without the NAL header, coded at the template's own size
} p2q_vvc_tpl;

#ifndef P2Q_VVC_NO_TEMPLATES
#include "p2q_vvc_templates.h"
#else
static const p2q_vvc_tpl P2Q_VVC_TPL[P2Q_VVC_TEMPLATES];
#endif

enum { NAL_SPS = 15, NAL_PPS = 16, NAL_PREFIX_APS = 17, MAX_NALS = 8, MIN_CU = 8, PS_MAX = 128 };

// ---- bits -------------------------------------------------------------------

typedef struct {
  const uint8_t *p;
  size_t len, pos;  // pos in bits
  int bad;
} reader;

static uint32_t get_bits(reader *r, int n) {
  uint32_t v = 0;
  for (int i = 0; i < n; i++) {
    if (r->pos >= 8 * r->len) {
      r->bad = 1;
      return 0;
    }
    v = (v << 1) | ((r->p[r->pos >> 3] >> (7 - (r->pos & 7))) & 1);
    r->pos++;
  }
  return v;
}

static uint32_t get_ue(reader *r) {
  int zeros = 0;
  while (!r->bad && get_bits(r, 1) == 0) {
    if (++zeros > 31) r->bad = 1;
  }
  return r->bad ? 0 : ((1u << zeros) - 1) + get_bits(r, zeros);
}

static void skip_bits(reader *r, size_t n) {
  r->pos += n;
  if (r->pos > 8 * r->len) r->bad = 1;
}

static void align(reader *r) { skip_bits(r, (8 - (r->pos & 7)) & 7); }

typedef struct {
  uint8_t *p;
  size_t cap, pos;  // pos in bits
  int bad;
} writer;

static void put_bit(writer *w, int bit) {
  if (w->pos >= 8 * w->cap) {
    w->bad = 1;
    return;
  }
  uint8_t *byte = w->p + (w->pos >> 3);
  const int shift = 7 - (int)(w->pos & 7);
  *byte = (uint8_t)((*byte & ~(1 << shift)) | (bit << shift));
  w->pos++;
}

static void put_bits(writer *w, uint32_t v, int n) {
  for (int i = n - 1; i >= 0; i--) put_bit(w, (v >> i) & 1);
}

static void put_ue(writer *w, uint32_t v) {
  int len = 0;
  while ((v + 1) >> (len + 1)) len++;
  put_bits(w, 0, len);
  put_bits(w, v + 1, len + 1);
}

static void copy_bits(writer *w, const uint8_t *src, size_t from, size_t to) {
  for (size_t i = from; i < to; i++) put_bit(w, (src[i >> 3] >> (7 - (i & 7))) & 1);
}

/** Bit position of the rbsp_stop_one_bit: the last 1 bit. */
static size_t stop_bit(const uint8_t *rbsp, size_t len) {
  while (len && !rbsp[len - 1]) len--;
  if (!len) return 0;
  int bit = 0;
  while (!((rbsp[len - 1] >> bit) & 1)) bit++;
  return 8 * len - 1 - (size_t)bit;
}

// ---- emulation prevention ---------------------------------------------------

static size_t unescape(const uint8_t *src, size_t len, uint8_t *dst) {
  size_t out = 0;
  int zeros = 0;
  for (size_t i = 0; i < len; i++) {
    if (zeros >= 2 && src[i] == 3) {
      zeros = 0;
      continue;
    }
    zeros = src[i] ? 0 : zeros + 1;
    if (dst) dst[out] = src[i];
    out++;
  }
  return out;
}

static size_t escape(const uint8_t *src, size_t len, uint8_t *dst) {
  size_t out = 0;
  int zeros = 0;
  for (size_t i = 0; i < len; i++) {
    if (zeros >= 2 && src[i] <= 3) {
      if (dst) dst[out] = 3;
      out++;
      zeros = 0;
    }
    if (dst) dst[out] = src[i];
    out++;
    zeros = src[i] ? 0 : zeros + 1;
  }
  if (len && !src[len - 1]) {
    if (dst) dst[out] = 3;
    out++;
  }
  return out;
}

// ---- NAL units ---------------------------------------------------------------

typedef struct {
  const uint8_t *p;  // from the 2-byte NAL header, escaped
  size_t len;
  int type, layer_tid;
} nal;

static int split(const uint8_t *buf, size_t len, nal *out, int max) {
  int n = 0;
  size_t i = 0;
  for (;;) {
    while (i + 2 < len && !(buf[i] == 0 && buf[i + 1] == 0 && buf[i + 2] == 1)) i++;
    if (i + 2 >= len) break;
    const size_t start = i + 3;
    size_t j = start;
    while (j + 2 < len && !(buf[j] == 0 && buf[j + 1] == 0 && buf[j + 2] <= 1)) j++;
    size_t end = j + 2 < len ? j : len;
    while (end > start && buf[end - 1] == 0) end--;  // trailing_zero_8bits
    if (n == max || end - start < 3) return -1;
    out[n].p = buf + start;
    out[n].len = end - start;
    out[n].type = buf[start + 1] >> 3;
    out[n].layer_tid = (buf[start] << 8 | buf[start + 1]) & 0xFF07;
    n++;
    i = j;
  }
  return n;
}

static uint8_t nal_header_byte(int type) { return (uint8_t)(type << 3 | 1); }

// ---- SPS / PPS ----------------------------------------------------------------

typedef struct {
  size_t wh, after_conf, stop;  // bit positions in the RBSP
} ps_layout;

static void skip_ptl(reader *r, int max_sublayers_minus1) {
  skip_bits(r, 7 + 1 + 8 + 1 + 1);  // profile, tier, level, frame_only, multilayer
  if (get_bits(r, 1)) {               // gci_present_flag
    skip_bits(r, 71);
    skip_bits(r, get_bits(r, 8));     // gci_num_additional_bits
  }
  align(r);
  int present[8] = {0};
  for (int i = max_sublayers_minus1 - 1; i >= 0; i--) present[i] = (int)get_bits(r, 1);
  align(r);
  for (int i = max_sublayers_minus1 - 1; i >= 0; i--) {
    if (present[i]) skip_bits(r, 8);
  }
  skip_bits(r, 32 * (size_t)get_bits(r, 8));  // general_sub_profile_idc
}

static void skip_conf(reader *r) {
  if (get_bits(r, 1)) {
    for (int i = 0; i < 4; i++) get_ue(r);
  }
}

static int sps_layout(const uint8_t *rbsp, size_t len, ps_layout *l, int *sub_width) {
  reader r = {rbsp, len, 0, 0};
  skip_bits(&r, 4 + 4);  // sps_seq_parameter_set_id, sps_video_parameter_set_id
  const int max_sub = (int)get_bits(&r, 3);
  const int chroma = (int)get_bits(&r, 2);
  skip_bits(&r, 2);  // sps_log2_ctu_size_minus5
  if (get_bits(&r, 1)) skip_ptl(&r, max_sub);
  skip_bits(&r, 1);  // sps_gdr_enabled_flag
  if (get_bits(&r, 1)) skip_bits(&r, 1);  // ref_pic_resampling, res_change_in_clvs
  l->wh = r.pos;
  get_ue(&r);
  get_ue(&r);
  skip_conf(&r);
  l->after_conf = r.pos;
  l->stop = stop_bit(rbsp, len);
  *sub_width = chroma == 1 || chroma == 2 ? 2 : 1;
  return r.bad || l->stop < l->after_conf;
}

static int pps_layout(const uint8_t *rbsp, size_t len, ps_layout *l) {
  reader r = {rbsp, len, 0, 0};
  skip_bits(&r, 6 + 4 + 1);  // pps id, sps id, mixed_nalu_types
  l->wh = r.pos;
  get_ue(&r);
  get_ue(&r);
  skip_conf(&r);
  l->after_conf = r.pos;
  l->stop = stop_bit(rbsp, len);
  return r.bad || l->stop < l->after_conf;
}

/** Rebuild one parameter set: template bits with the size fields replaced. */
static size_t rebuild(const uint8_t *tpl, size_t tpl_len, const ps_layout *l, int coded_w,
                      int coded_h, int conf, int right, int bottom, uint8_t *rbsp) {
  writer w = {rbsp, PS_MAX, 0, 0};
  memset(rbsp, 0, PS_MAX);
  copy_bits(&w, tpl, 0, l->wh);
  put_ue(&w, (uint32_t)coded_w);
  put_ue(&w, (uint32_t)coded_h);
  put_bit(&w, conf);
  if (conf) {
    put_ue(&w, 0);
    put_ue(&w, (uint32_t)right);
    put_ue(&w, 0);
    put_ue(&w, (uint32_t)bottom);
  }
  copy_bits(&w, tpl, l->after_conf, l->stop);
  put_bit(&w, 1);
  while (w.pos & 7) put_bit(&w, 0);
  (void)tpl_len;
  return w.bad ? 0 : w.pos >> 3;
}

int p2q_vvc_has_template(int id) {
  return id >= 0 && id < P2Q_VVC_TEMPLATES && P2Q_VVC_TPL[id].sps_len;
}

static size_t put_nal(uint8_t *out, int type, const uint8_t *rbsp, size_t len) {
  if (out) {
    out[0] = out[1] = out[2] = 0;
    out[3] = 1;
    out[4] = 0;
    out[5] = nal_header_byte(type);
  }
  return 6 + escape(rbsp, len, out ? out + 6 : NULL);
}

size_t p2q_vvc_param_sets(int id, int width, int height, uint8_t *out) {
  if (!p2q_vvc_has_template(id) || width < 1 || height < 1 || width > 4096 || height > 4096) return 0;
  const p2q_vvc_tpl *t = &P2Q_VVC_TPL[id];
  ps_layout sps, pps;
  int sub;
  if (sps_layout(t->sps, t->sps_len, &sps, &sub) || pps_layout(t->pps, t->pps_len, &pps)) return 0;
  const int gray = sub == 1;
  const int w = p2q_vvc_coded_side(width, gray), h = p2q_vvc_coded_side(height, gray);
  const int cw = (w + MIN_CU - 1) / MIN_CU * MIN_CU, ch = (h + MIN_CU - 1) / MIN_CU * MIN_CU;
  const int right = (cw - w) / sub, bottom = (ch - h) / sub;
  uint8_t rbsp[PS_MAX];
  size_t n = rebuild(t->sps, t->sps_len, &sps, cw, ch, right || bottom, right, bottom, rbsp);
  if (!n) return 0;
  size_t at = put_nal(out, NAL_SPS, rbsp, n);
  // The PPS conformance window is inferred from the SPS when the sizes match.
  n = rebuild(t->pps, t->pps_len, &pps, cw, ch, 0, 0, 0, rbsp);
  if (!n) return 0;
  at += put_nal(out ? out + at : NULL, NAL_PPS, rbsp, n);
  return at;
}

// ---- format 5 -----------------------------------------------------------------

static size_t leb128(size_t v, uint8_t *out) {
  size_t n = 0;
  do {
    const uint8_t byte = (uint8_t)(v & 127);
    v >>= 7;
    if (out) out[n] = (uint8_t)(byte | (v ? 128 : 0));
    n++;
  } while (v);
  return n;
}

int p2q_vvc_pack(const uint8_t *annexb, size_t len, int id, int width, int height, uint8_t *out,
                 int cap) {
  nal nals[MAX_NALS];
  const int n = split(annexb, len, nals, MAX_NALS);
  if (n < 3 || n > 3 + P2Q_VVC_MAX_APS || !p2q_vvc_has_template(id)) return 0;
  if (width < 1 || height < 1 || width > 4096 || height > 4096) return 0;
  const p2q_vvc_tpl *t = &P2Q_VVC_TPL[id];
  if (nals[0].type != NAL_SPS || nals[1].type != NAL_PPS || nals[n - 1].type != t->slice_type) return 0;
  for (int i = 0; i < n; i++) {
    if (nals[i].layer_tid != 1) return 0;  // layer 0, temporal id 0
    if (i >= 2 && i < n - 1 && nals[i].type != NAL_PREFIX_APS) return 0;
  }
  // The reader must rebuild exactly these SPS and PPS bytes.
  uint8_t ps[4 * PS_MAX];
  const size_t ps_len = p2q_vvc_param_sets(id, width, height, ps);
  if (!ps_len || ps_len != 4 + nals[0].len + 4 + nals[1].len ||
      memcmp(ps + 4, nals[0].p, nals[0].len) || memcmp(ps + 8 + nals[0].len, nals[1].p, nals[1].len)) {
    return 0;
  }
  // Pass 1: RBSP sizes. The slice drops trailing cabac_zero_words (zero bytes
  // after the byte that holds the stop bit).
  size_t sizes[MAX_NALS], total = P2Q_VVC_HEADER;
  for (int i = 2; i < n; i++) {
    sizes[i] = unescape(nals[i].p + 2, nals[i].len - 2, NULL);
    if (i == n - 1) {
      uint8_t *rbsp = malloc(nals[i].len);
      if (!rbsp) return 0;
      unescape(nals[i].p + 2, nals[i].len - 2, rbsp);
      while (sizes[i] && !rbsp[sizes[i] - 1]) sizes[i]--;
      free(rbsp);
      if (!sizes[i]) return 0;
    } else {
      total += leb128(sizes[i], NULL);
    }
    total += sizes[i];
  }
  if (total > (size_t)cap) return -(int)total;
  if (!out) return (int)total;
  const uint32_t dims = (uint32_t)(width - 1) << 12 | (uint32_t)(height - 1);
  out[0] = (uint8_t)((n - 3) << 6 | id);
  out[1] = (uint8_t)(dims >> 16);
  out[2] = (uint8_t)(dims >> 8);
  out[3] = (uint8_t)dims;
  size_t at = P2Q_VVC_HEADER;
  for (int i = 2; i < n; i++) {
    if (i < n - 1) at += leb128(sizes[i], out + at);
    // Unescape into out, stopping at the kept length.
    uint8_t *dst = out + at;
    size_t got = 0;
    int zeros = 0;
    for (size_t k = 2; k < nals[i].len && got < sizes[i]; k++) {
      const uint8_t b = nals[i].p[k];
      if (zeros >= 2 && b == 3) {
        zeros = 0;
        continue;
      }
      zeros = b ? 0 : zeros + 1;
      dst[got++] = b;
    }
    at += sizes[i];
  }
  return (int)at;
}

size_t p2q_vvc_unpack(const uint8_t *data, size_t len, uint8_t *out, size_t cap, int *width,
                      int *height, int *id_out) {
  if (len < P2Q_VVC_HEADER + 1) return 0;
  const int id = data[0] & 63, aps = data[0] >> 6;
  const uint32_t dims = (uint32_t)data[1] << 16 | (uint32_t)data[2] << 8 | data[3];
  const int w = (int)(dims >> 12) + 1, h = (int)(dims & 4095) + 1;
  if (!p2q_vvc_has_template(id)) return 0;
  if (width) *width = w;
  if (height) *height = h;
  if (id_out) *id_out = id;
  const size_t ps_len = p2q_vvc_param_sets(id, w, h, NULL);
  if (!ps_len) return 0;
  // Measure first so a NULL or short buffer never gets written.
  size_t need = ps_len, at = P2Q_VVC_HEADER;
  size_t spans[P2Q_VVC_MAX_APS + 1][2];
  for (int i = 0; i <= aps; i++) {
    size_t n = len - at;
    if (i < aps) {
      n = 0;
      int shift = 0;
      for (;;) {
        if (at >= len || shift > 28) return 0;
        const uint8_t byte = data[at++];
        n |= (size_t)(byte & 127) << shift;
        shift += 7;
        if (!(byte & 128)) break;
      }
      if (n > len - at) return 0;
    }
    if (!n) return 0;
    spans[i][0] = at;
    spans[i][1] = n;
    need += 6 + escape(data + at, n, NULL);
    at += n;
  }
  if (!out) return need;
  if (need > cap) return 0;
  size_t o = p2q_vvc_param_sets(id, w, h, out);
  for (int i = 0; i <= aps; i++) {
    const int type = i < aps ? NAL_PREFIX_APS : P2Q_VVC_TPL[id].slice_type;
    o += put_nal(out + o, type, data + spans[i][0], spans[i][1]);
  }
  return o;
}

int p2q_vvc_extract_ps(const uint8_t *annexb, size_t len, uint8_t *sps, size_t *sps_len,
                       uint8_t *pps, size_t *pps_len, int *slice_type) {
  nal nals[MAX_NALS];
  const int n = split(annexb, len, nals, MAX_NALS);
  if (n < 3 || nals[0].type != NAL_SPS || nals[1].type != NAL_PPS) return 1;
  *sps_len = unescape(nals[0].p + 2, nals[0].len - 2, sps);
  *pps_len = unescape(nals[1].p + 2, nals[1].len - 2, pps);
  *slice_type = nals[n - 1].type;
  return 0;
}
