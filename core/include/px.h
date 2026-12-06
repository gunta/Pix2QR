/* Pix2QR shared core (pix2qr-core), C ABI.
 * All buffers are caller-owned and borrowed for the duration of a call.
 * Non-null pointers must address valid, aligned storage. Input and output
 * spans must be disjoint, and separate outputs must not overlap each other.
 */
#ifndef PIX2QR_PX_H
#define PIX2QR_PX_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    PX_OK = 0,
    PX_ERR_NOT_QV = 1,
    PX_ERR_BAD_VERSION = 2,
    PX_ERR_NO_IMAGE_SECTION = 3,
    PX_ERR_MALFORMED = 4,
    PX_ERR_TOO_LARGE = 5,
    PX_ERR_ENCODER = 6,
    PX_ERR_INVALID_ARGUMENT = 7,
    PX_ERR_BUFFER_TOO_SMALL = 8
} PxStatus;

typedef struct {
    uint8_t kind;
    size_t value_len; /* Includes the format byte for IMAGE. */
} PxSectionInfo;

typedef struct {
    uint8_t version;
    size_t section_count;    /* In: array capacity. Out: required entry count. */
    PxSectionInfo *sections; /* Caller-supplied array, or NULL to query count. */
} PxInfo;

typedef struct {
    uint8_t color_mode;   /* 0 = color, 1 = grayscale. */
    uint8_t ec_level;     /* 0 = L, 1 = M, 2 = Q, 3 = H. */
    uint8_t effort;       /* 0 = fast, 1 = balanced, 2 = max, 3 = exhaustive. */
    uint8_t codecs;       /* Bit 1: also search VVC (format 5) at efforts 2 and 3. */
    uint32_t max_edge;    /* Reference long edge in pixels, 1 to 4096 (default 384). */
    uint32_t max_payload; /* Payload byte limit below the level's capacity, or 0. */
} PxEncodeOptions;

typedef struct {
    uint32_t width;
    uint32_t height;
    uint8_t chroma;    /* 0 = 4:2:0, 1 = 4:0:0 (grayscale), 2 = 4:4:4. */
    uint8_t quantizer; /* libaom quantizer 0 to 63, or VVC QP in quarter steps 0 to 252. */
    uint8_t format;    /* IMAGE format written: 4 = AV1, 5 = VVC. */
    float score;       /* SSIMULACRA2 of the reconstruction against the reference. */
    size_t encoded_len;
    size_t payload_len;
} PxEncodeResult;

typedef struct {
    uint8_t format;  /* Stored format byte: 1 = WebP, 2 = JPEG, 3 = AVIF, 4 = AV1, 5 = VVC. */
    uint32_t width;  /* 0 when unknown (formats 1 and 2, or AVIF without ispe). */
    uint32_t height;
} PxImageInfo;

/* Version 40 byte-mode capacity for 0 = L, 1 = M, 2 = Q, 3 = H.
 * Returns zero for an unknown correction level. */
size_t px_payload_capacity(uint8_t ec_level);

/* Fit tightly packed RGBA (width * height * 4 bytes) into a QV IMAGE payload
 * holding a bare AV1 still (format 4) or, when options->codecs asks for it at
 * effort 2 or 3, a VVC still (format 5). The source is downscaled (Lanczos3)
 * to fit max_edge; the search picks the codec, size, chroma layout and
 * quantizer whose reconstruction scores best within the budget. Alpha is composited
 * over white. rgba, options, out_len and result are required. Pass capacity
 * in *out_len or pass NULL for out to query the required length. Both PX_OK
 * and PX_ERR_BUFFER_TOO_SMALL set *out_len and *result. A short buffer is
 * left untouched. */
PxStatus px_encode_photo(const uint8_t *rgba, uint32_t width, uint32_t height,
                         const PxEncodeOptions *options, uint8_t *out,
                         size_t *out_len, PxEncodeResult *result);

/* Validate QV v2 framing and list every section in wire order, including
 * unknown types. Payloads without IMAGE can be inspected. info is required.
 * On PX_OK or PX_ERR_BUFFER_TOO_SMALL, version and section_count are set.
 * When capacity is too small, the section array is untouched. A NULL
 * sections pointer is treated as a zero-capacity array. */
PxStatus px_parse_payload(const uint8_t *data, size_t len, PxInfo *info);

/* Validate the entire payload and return the first IMAGE section as a file
 * a browser can display: format 4 is wrapped as AVIF, formats 1 to 3 are
 * copied as stored. Format 5 (VVC) is copied as stored with its size; no
 * browser displays it, so readers decode it with p2q_vvdec.wasm. out_len and info are required. Pass capacity in *out_len
 * or pass NULL for out to query the required length. Both PX_OK and
 * PX_ERR_BUFFER_TOO_SMALL set *out_len and *info. A short buffer is left
 * untouched. PX_ERR_NO_IMAGE_SECTION signals a payload without IMAGE;
 * PX_ERR_MALFORMED an empty image, an unknown format or a malformed AV1 or VVC
 * still. */
PxStatus px_image_file(const uint8_t *data, size_t len, uint8_t *out,
                       size_t *out_len, PxImageInfo *info);

/* Heap blocks for hosts that share the core's WebAssembly memory. */
uint8_t *px_alloc(size_t len);
void px_free(uint8_t *data, size_t len);

/* Upscale tightly packed RGBA 4x with fused SPAN-ch48 x4 (P2SR v1 FP16
 * weights). out must hold at least (width * 4) * (height * 4) * 4 bytes. */
PxStatus px_sr_upscale(const uint8_t *rgba, uint32_t width, uint32_t height,
                       const uint8_t *weights, size_t weights_len,
                       uint8_t *out, size_t out_len);

/* Supplied by the encoder binding (encoders/av1/p2q_av1.c). rgba is tightly
 * packed and opaque. quantizer is 0 to 63, speed 0 to 9. options: 1 = 4:0:0,
 * 2 = 4:4:4, neither = 4:2:0, plus 4 for 10-bit coding. Writes the bare OBUs
 * to out and returns their length; when they exceed out_cap, returns
 * -(required length) and leaves out untouched. recon, when non-NULL,
 * receives the width * height RGBA reconstruction. Returns 0 on failure. */
int p2q_av1_encode(const uint8_t *rgba, int width, int height, int quantizer,
                   int speed, int options, uint8_t *out, int out_cap,
                   uint8_t *recon);

#ifdef __cplusplus
}
#endif

#endif /* PIX2QR_PX_H */
