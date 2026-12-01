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
    uint8_t strategy;          /* 0 = quality first, 1 = resolution first. */
    uint8_t color_mode;        /* 0 = color, 1 = grayscale. */
    uint8_t ec_level;          /* 0 = L, 1 = M, 2 = Q, 3 = H. */
    uint32_t initial_max_edge; /* Positive longest-edge limit in pixels (default 384). */
} PxEncodeOptions;

typedef struct {
    uint32_t width;
    uint32_t height;
    uint8_t quality;
    size_t encoded_len;
    size_t payload_len;
} PxEncodeResult;

/* Version 40 byte-mode capacity for 0 = L, 1 = M, 2 = Q, 3 = H.
 * Returns zero for an unknown correction level. */
size_t px_payload_capacity(uint8_t ec_level);

/* Fit tightly packed RGBA (width * height * 4 bytes) into a QV IMAGE payload.
 * rgba, options, out_len and result are required. Pass capacity in *out_len
 * or pass NULL for out to query the required length. Both PX_OK and
 * PX_ERR_BUFFER_TOO_SMALL set *out_len and *result. A short buffer is left
 * untouched. */
PxStatus px_encode_photo(const uint8_t *rgba, uint32_t width, uint32_t height,
                         const PxEncodeOptions *options, uint8_t *out,
                         size_t *out_len, PxEncodeResult *result);

/* Validate QV v2 framing and list every section in wire order, including
 * unknown types. Payloads without IMAGE can be inspected. info is required.
 * On PX_OK or PX_ERR_BUFFER_TOO_SMALL, version and section_count are set.
 * When capacity is too small, the section array is untouched. A NULL
 * sections pointer is treated as a zero-capacity array. */
PxStatus px_parse_payload(const uint8_t *data, size_t len, PxInfo *info);

/* Validate the entire payload and copy the image bytes from the first IMAGE
 * section. out_len and format are required. Pass capacity in *out_len or
 * pass NULL for out to query the required length. Both PX_OK and
 * PX_ERR_BUFFER_TOO_SMALL set *out_len and *format. A short buffer is left
 * untouched. PX_ERR_NO_IMAGE_SECTION signals a payload without IMAGE.
 * The format byte is returned as stored (3 = AVIF). */
PxStatus px_extract_image(const uint8_t *data, size_t len, uint8_t *out,
                          size_t *out_len, uint8_t *format);

/* Supplied by the encoder binding. Input is tightly packed RGBA, converted
 * to gray RGB when grayscale is 1. quality ranges from 0 to 100.
 * On entry *out_len is the available capacity. Return PX_OK and set *out_len
 * to the nonzero encoded length after writing the image. If the image exceeds
 * capacity, leave out untouched, set *out_len to the required length, and
 * return PX_ERR_BUFFER_TOO_SMALL. Other failures return PX_ERR_ENCODER. */
int avifenc_encode(const uint8_t *rgba, uint32_t width, uint32_t height,
                   uint8_t quality, uint8_t grayscale, uint8_t *out,
                   size_t *out_len);

#ifdef __cplusplus
}
#endif

#endif /* PIX2QR_PX_H */
