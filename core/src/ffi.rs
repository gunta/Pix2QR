//! C ABI for the shared core. All output buffers are caller-owned.

use crate::{av1, fit, qv, sr, vvc, Error, Result};
use std::{
    alloc::{self, Layout},
    borrow::Cow,
    ptr, slice,
};

/// Status values shared with `core/include/px.h`.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PxStatus {
    Ok = 0,
    NotQv = 1,
    BadVersion = 2,
    NoImageSection = 3,
    Malformed = 4,
    TooLarge = 5,
    EncoderError = 6,
    InvalidArgument = 7,
    BufferTooSmall = 8,
}

impl From<Error> for PxStatus {
    fn from(error: Error) -> Self {
        match error {
            Error::NotQv => Self::NotQv,
            Error::BadVersion(_) => Self::BadVersion,
            Error::NoImageSection => Self::NoImageSection,
            Error::Malformed(_) => Self::Malformed,
            Error::TooLarge { .. } => Self::TooLarge,
            Error::EncoderError => Self::EncoderError,
            Error::InvalidArgument(_) => Self::InvalidArgument,
            Error::BufferTooSmall => Self::BufferTooSmall,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PxSectionInfo {
    pub kind: u8,
    pub value_len: usize,
}

#[repr(C)]
pub struct PxInfo {
    pub version: u8,
    /// Input capacity, then the number of sections in the payload.
    pub section_count: usize,
    pub sections: *mut PxSectionInfo,
}

#[repr(C)]
pub struct PxEncodeOptions {
    pub color_mode: u8,
    pub ec_level: u8,
    pub effort: u8,
    /// Bit 1: also search VVC (format 5) at efforts max and exhaustive.
    pub codecs: u8,
    pub max_edge: u32,
    pub max_payload: u32,
}

#[repr(C)]
#[derive(Debug, PartialEq)]
pub struct PxEncodeResult {
    pub width: u32,
    pub height: u32,
    pub chroma: u8,
    pub quantizer: u8,
    /// The IMAGE format written: 4 = AV1, 5 = VVC.
    pub format: u8,
    pub score: f32,
    pub encoded_len: usize,
    pub payload_len: usize,
}

#[repr(C)]
#[derive(Debug, PartialEq, Eq)]
pub struct PxImageInfo {
    pub format: u8,
    pub width: u32,
    pub height: u32,
}

/// # Safety
/// When `len` is nonzero and `data` is non-null, the caller must provide a
/// readable span of `len` bytes that remains valid for the lifetime of the slice.
unsafe fn payload_slice<'a>(data: *const u8, len: usize) -> Result<&'a [u8]> {
    if len == 0 {
        return Ok(&[]);
    }
    if data.is_null() || len > isize::MAX as usize {
        return Err(Error::InvalidArgument("invalid payload buffer"));
    }
    Ok(unsafe { slice::from_raw_parts(data, len) })
}

/// Return the QR version 40 byte-mode capacity for the given correction level.
#[no_mangle]
pub extern "C" fn px_payload_capacity(ec_level: u8) -> usize {
    qv::payload_capacity(ec_level)
}

/// Return the payload version and the full list of sections in wire order.
/// The version and required count are returned even if the list buffer is short.
///
/// # Safety
/// Non-null pointers must address valid, aligned storage for the call, and
/// input and output spans must be disjoint. `info.sections` must be initialized.
/// If `info.sections` is non-null, `info.section_count` must be initialized and
/// its value must be the number of writable entries in `info.sections`.
#[no_mangle]
pub unsafe extern "C" fn px_parse_payload(
    data: *const u8,
    len: usize,
    info: *mut PxInfo,
) -> PxStatus {
    if info.is_null() {
        return PxStatus::InvalidArgument;
    }
    let payload = match unsafe { payload_slice(data, len) }.and_then(qv::Payload::parse) {
        Ok(payload) => payload,
        Err(error) => return error.into(),
    };

    let sections = unsafe { (*info).sections };
    let capacity = if sections.is_null() {
        0
    } else {
        unsafe { (*info).section_count }
    };
    unsafe {
        (*info).version = payload.version;
        (*info).section_count = payload.sections.len();
    }
    if capacity < payload.sections.len() {
        return PxStatus::BufferTooSmall;
    }
    for (index, section) in payload.sections.iter().enumerate() {
        unsafe {
            sections.add(index).write(PxSectionInfo {
                kind: section.kind(),
                value_len: section.value_len(),
            });
        }
    }
    PxStatus::Ok
}

/// Return the first IMAGE as a file a browser can display: an AV1 still
/// (format 4) is wrapped as AVIF, formats 1 to 3 and VVC (format 5) are copied
/// as stored.
/// A null `out` queries the required byte count.
///
/// # Safety
/// Non-null pointers must address valid, aligned storage for the call, and
/// input and output spans must be disjoint. If `out` is non-null, `*out_len`
/// must be initialized to the number of writable bytes at `out`.
#[no_mangle]
pub unsafe extern "C" fn px_image_file(
    data: *const u8,
    len: usize,
    out: *mut u8,
    out_len: *mut usize,
    info: *mut PxImageInfo,
) -> PxStatus {
    if out_len.is_null() || info.is_null() {
        return PxStatus::InvalidArgument;
    }
    let file = unsafe { payload_slice(data, len) }
        .and_then(qv::Payload::parse)
        .and_then(|payload| image_file(*payload.image()?));
    let (file, image) = match file {
        Ok(file) => file,
        Err(error) => return error.into(),
    };

    let capacity = if out.is_null() {
        0
    } else {
        unsafe { *out_len }
    };
    unsafe {
        *out_len = file.len();
        info.write(image);
    }
    if capacity < file.len() {
        return PxStatus::BufferTooSmall;
    }
    unsafe { ptr::copy_nonoverlapping(file.as_ptr(), out, file.len()) };
    PxStatus::Ok
}

fn image_file(image: qv::ImageSection<'_>) -> Result<(Cow<'_, [u8]>, PxImageInfo)> {
    let info = |(width, height)| PxImageInfo {
        format: image.format,
        width,
        height,
    };
    if image.data.is_empty() {
        return Err(Error::Malformed("image empty"));
    }
    Ok(match image.format {
        qv::IMAGE_FORMAT_AV1 => {
            let still = av1::parse(image.data)?;
            let file = av1::avif_from_av1(image.data)?;
            (Cow::Owned(file), info((still.width, still.height)))
        }
        qv::IMAGE_FORMAT_VVC => {
            let still = vvc::parse(image.data)?;
            (Cow::Borrowed(image.data), info((still.width, still.height)))
        }
        qv::IMAGE_FORMAT_AVIF => {
            let size = av1::avif_dimensions(image.data).unwrap_or((0, 0));
            (Cow::Borrowed(image.data), info(size))
        }
        qv::IMAGE_FORMAT_WEBP | qv::IMAGE_FORMAT_JPEG => (Cow::Borrowed(image.data), info((0, 0))),
        qv::IMAGE_FORMAT_SVG => {
            if image.data.len() < 2 || (image.data[0] & !3) != 0 {
                return Err(Error::Malformed("svg image header"));
            }
            (Cow::Borrowed(image.data), info((0, 0)))
        }
        _ => return Err(Error::Malformed("unknown image format")),
    })
}

/// `PxEncodeOptions::codecs` bit that adds the VVC search.
const CODEC_VVC: u8 = 2;

/// `p2q_av1_encode` accepts sides up to this length.
const MAX_EDGE: u32 = 4096;

/// Fit tightly packed RGBA into a single QV IMAGE payload: format 4 (AV1), or
/// format 5 (VVC) when `options.codecs` enables VVC and it scores higher.
/// A null `out` queries the required length. A short buffer is left untouched.
///
/// # Safety
/// Non-null pointers must address valid, aligned storage for the call and their
/// spans must be disjoint. `rgba` must provide `width * height * 4` bytes and
/// `options` must be initialized. If `out` is non-null, `*out_len` must be
/// initialized to the number of writable bytes at `out`.
#[no_mangle]
pub unsafe extern "C" fn px_encode_photo(
    rgba: *const u8,
    width: u32,
    height: u32,
    options: *const PxEncodeOptions,
    out: *mut u8,
    out_len: *mut usize,
    result: *mut PxEncodeResult,
) -> PxStatus {
    if rgba.is_null() || options.is_null() || out_len.is_null() || result.is_null() {
        return PxStatus::InvalidArgument;
    }
    let dimensions = fit::Dimensions { width, height };
    let Some(rgba_len) = dimensions.rgba_len() else {
        return PxStatus::InvalidArgument;
    };
    let options = unsafe { &*options };
    let grayscale = match options.color_mode {
        0 => false,
        1 => true,
        _ => return PxStatus::InvalidArgument,
    };
    let effort = match options.effort {
        0 => fit::Effort::Fast,
        1 => fit::Effort::Balanced,
        2 => fit::Effort::Max,
        3 => fit::Effort::Exhaustive,
        _ => return PxStatus::InvalidArgument,
    };
    let level_capacity = px_payload_capacity(options.ec_level);
    let capacity = match options.max_payload {
        0 => level_capacity,
        max => level_capacity.min(max as usize),
    };
    if level_capacity == 0
        || capacity <= qv::IMAGE_OVERHEAD
        || !(1..=MAX_EDGE).contains(&options.max_edge)
    {
        return PxStatus::InvalidArgument;
    }

    let rgba = unsafe { slice::from_raw_parts(rgba, rgba_len) };
    if options.codecs & !CODEC_VVC != 0 {
        return PxStatus::InvalidArgument;
    }
    let fit_options = fit::Options {
        grayscale,
        effort,
        max_edge: options.max_edge,
        vvc: options.codecs & CODEC_VVC != 0,
    };
    let image = match fit::encode(
        rgba,
        dimensions,
        &fit_options,
        capacity - qv::IMAGE_OVERHEAD,
    ) {
        Ok(image) => image,
        Err(error) => return error.into(),
    };
    let payload = match qv::Payload::new_image(image.codec.format(), &image.data).build() {
        Ok(payload) => payload,
        Err(error) => return error.into(),
    };
    let capacity = if out.is_null() {
        0
    } else {
        unsafe { *out_len }
    };
    unsafe {
        *out_len = payload.len();
        result.write(PxEncodeResult {
            width: image.dimensions.width,
            height: image.dimensions.height,
            chroma: image.chroma as u8,
            quantizer: image.quantizer,
            format: image.codec.format(),
            score: image.score as f32,
            encoded_len: image.data.len(),
            payload_len: payload.len(),
        });
    }
    if capacity < payload.len() {
        return PxStatus::BufferTooSmall;
    }
    unsafe { ptr::copy_nonoverlapping(payload.as_ptr(), out, payload.len()) };
    PxStatus::Ok
}

/// Allocate `len` bytes from the core's heap, for hosts that share its linear
/// memory (WebAssembly). Returns null for a zero length or on failure.
#[no_mangle]
pub extern "C" fn px_alloc(len: usize) -> *mut u8 {
    match Layout::array::<u8>(len) {
        Ok(layout) if len > 0 => unsafe { alloc::alloc(layout) },
        _ => ptr::null_mut(),
    }
}

/// Release a `px_alloc` block.
///
/// # Safety
/// `data` must be null or a block returned by `px_alloc(len)` that has not
/// been released.
#[no_mangle]
pub unsafe extern "C" fn px_free(data: *mut u8, len: usize) {
    if let (false, Ok(layout)) = (data.is_null(), Layout::array::<u8>(len)) {
        unsafe { alloc::dealloc(data, layout) };
    }
}

/// Upscale tightly packed RGBA 4x using fused SPAN-ch48 x4 (`weights` = P2SR v1).
/// `out` must hold at least `(width * 4) * (height * 4) * 4` bytes.
///
/// # Safety
/// Pointers must address valid disjoint buffers of the stated lengths.
#[no_mangle]
pub unsafe extern "C" fn px_sr_upscale(
    rgba: *const u8,
    width: u32,
    height: u32,
    weights: *const u8,
    weights_len: usize,
    out: *mut u8,
    out_len: usize,
) -> PxStatus {
    if rgba.is_null() || weights.is_null() || out.is_null() || width == 0 || height == 0 {
        return PxStatus::InvalidArgument;
    }
    let Some(in_len) = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(4))
    else {
        return PxStatus::InvalidArgument;
    };
    let Some(req_out) = in_len.checked_mul(sr::SCALE * sr::SCALE) else {
        return PxStatus::InvalidArgument;
    };
    if out_len < req_out {
        return PxStatus::BufferTooSmall;
    }
    let rgba = unsafe { slice::from_raw_parts(rgba, in_len) };
    let weights = unsafe { slice::from_raw_parts(weights, weights_len) };
    match sr::upscale_span_x4(rgba, width as usize, height as usize, weights) {
        Ok(upscaled) => {
            unsafe { ptr::copy_nonoverlapping(upscaled.as_ptr(), out, upscaled.len()) };
            PxStatus::Ok
        }
        Err(error) => error.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fit::fake_encoder::{take_attempts, ERROR_PIXEL};

    const DEFAULT_OPTIONS: PxEncodeOptions = PxEncodeOptions {
        color_mode: 0,
        ec_level: 1,
        effort: 0,
        codecs: 0,
        max_edge: 384,
        max_payload: 0,
    };

    const EMPTY_RESULT: PxEncodeResult = PxEncodeResult {
        width: 0,
        height: 0,
        chroma: 0,
        quantizer: 0,
        format: 0,
        score: 0.0,
        encoded_len: 0,
        payload_len: 0,
    };

    const EMPTY_INFO: PxImageInfo = PxImageInfo {
        format: 0,
        width: 0,
        height: 0,
    };

    const STILL: &[u8] = include_bytes!("../tests/fixtures/still-420.obu");
    const STILL_AVIF: &[u8] = include_bytes!("../tests/fixtures/still-420.avif");

    fn image_payload(format: u8, data: &[u8]) -> Vec<u8> {
        qv::Payload::new_image(format, data).build().unwrap()
    }

    fn image_file_of(payload: &[u8]) -> std::result::Result<(Vec<u8>, PxImageInfo), PxStatus> {
        let mut len = 0;
        let mut info = EMPTY_INFO;
        let status = unsafe {
            px_image_file(
                payload.as_ptr(),
                payload.len(),
                ptr::null_mut(),
                &mut len,
                &mut info,
            )
        };
        if status != PxStatus::BufferTooSmall {
            return Err(status);
        }
        let mut file = vec![0; len];
        let status = unsafe {
            px_image_file(
                payload.as_ptr(),
                payload.len(),
                file.as_mut_ptr(),
                &mut len,
                &mut info,
            )
        };
        assert_eq!((status, len), (PxStatus::Ok, file.len()));
        Ok((file, info))
    }

    #[test]
    fn payload_capacity_matches_qr_version_40_byte_mode() {
        for (level, capacity) in [(0, 2953), (1, 2331), (2, 1663), (3, 1273)] {
            assert_eq!(px_payload_capacity(level), capacity);
        }
        assert_eq!(px_payload_capacity(4), 0);
        assert_eq!(px_payload_capacity(u8::MAX), 0);
    }

    #[test]
    fn parse_queries_and_writes_section_list() {
        let payload = b"QV\x02\x7F\x01\0a\x03\x03\0\x03bc";
        let mut info = PxInfo {
            version: 0,
            section_count: 0,
            sections: ptr::null_mut(),
        };
        let status = unsafe { px_parse_payload(payload.as_ptr(), payload.len(), &mut info) };
        assert_eq!(status, PxStatus::BufferTooSmall);
        assert_eq!(info.version, 2);
        assert_eq!(info.section_count, 2);

        let mut sections = [PxSectionInfo {
            kind: 0,
            value_len: 0,
        }; 2];
        info.sections = sections.as_mut_ptr();
        let status = unsafe { px_parse_payload(payload.as_ptr(), payload.len(), &mut info) };
        assert_eq!(status, PxStatus::Ok);
        assert_eq!(info.section_count, 2);
        assert_eq!(
            sections[0],
            PxSectionInfo {
                kind: 0x7F,
                value_len: 1
            }
        );
        assert_eq!(
            sections[1],
            PxSectionInfo {
                kind: 0x03,
                value_len: 3
            }
        );
    }

    #[test]
    fn image_file_wraps_av1_and_passes_other_formats_through() {
        let (file, info) = image_file_of(&image_payload(qv::IMAGE_FORMAT_AV1, STILL)).unwrap();
        assert_eq!(file, STILL_AVIF);
        assert_eq!(
            info,
            PxImageInfo {
                format: 4,
                width: 40,
                height: 24
            }
        );

        let (file, info) =
            image_file_of(&image_payload(qv::IMAGE_FORMAT_AVIF, STILL_AVIF)).unwrap();
        assert_eq!(file, STILL_AVIF);
        assert_eq!((info.format, info.width, info.height), (3, 40, 24));

        for format in [
            qv::IMAGE_FORMAT_WEBP,
            qv::IMAGE_FORMAT_JPEG,
            qv::IMAGE_FORMAT_AVIF,
        ] {
            let (file, info) = image_file_of(&image_payload(format, b"opaque")).unwrap();
            assert_eq!(file, b"opaque");
            assert_eq!((info.format, info.width, info.height), (format, 0, 0));
        }

        // The image comes from the first IMAGE section, after other sections.
        let mut payload = b"QV\x02\x01\x01\0x".to_vec();
        payload.extend_from_slice(&image_payload(qv::IMAGE_FORMAT_AV1, STILL)[3..]);
        payload.extend_from_slice(b"\x03\x02\0\x03y");
        assert_eq!(image_file_of(&payload).unwrap().0, STILL_AVIF);
    }

    #[test]
    fn image_file_rejects_unknown_empty_and_malformed_images() {
        for payload in [
            image_payload(9, b"data"),
            image_payload(qv::IMAGE_FORMAT_AVIF, b""),
            image_payload(qv::IMAGE_FORMAT_AV1, &STILL[..STILL.len() - 1]),
            image_payload(qv::IMAGE_FORMAT_AV1, STILL_AVIF),
        ] {
            assert_eq!(image_file_of(&payload), Err(PxStatus::Malformed));
        }
    }

    #[test]
    fn image_file_leaves_a_short_buffer_untouched() {
        let payload = image_payload(qv::IMAGE_FORMAT_AV1, STILL);
        let mut out = vec![0xA5; STILL_AVIF.len() - 1];
        let mut len = out.len();
        let mut info = EMPTY_INFO;
        let status = unsafe {
            px_image_file(
                payload.as_ptr(),
                payload.len(),
                out.as_mut_ptr(),
                &mut len,
                &mut info,
            )
        };
        assert_eq!((status, len), (PxStatus::BufferTooSmall, STILL_AVIF.len()));
        assert_eq!(info.format, 4);
        assert!(out.iter().all(|&byte| byte == 0xA5));
    }

    #[test]
    fn invalid_payloads_and_arguments_map_to_status() {
        let mut info = PxInfo {
            version: 0,
            section_count: 0,
            sections: ptr::null_mut(),
        };
        for (payload, status) in [
            (&b"XX\x02"[..], PxStatus::NotQv),
            (&b"QV\x01"[..], PxStatus::BadVersion),
            (&b"QV\x02\x03\x02\0\x03"[..], PxStatus::Malformed),
        ] {
            assert_eq!(
                unsafe { px_parse_payload(payload.as_ptr(), payload.len(), &mut info) },
                status
            );
            assert_eq!(image_file_of(payload), Err(status));
        }
        assert_eq!(
            unsafe { px_parse_payload(ptr::null(), 3, &mut info) },
            PxStatus::InvalidArgument
        );
        assert_eq!(
            unsafe { px_parse_payload(ptr::null(), 0, ptr::null_mut()) },
            PxStatus::InvalidArgument
        );
        assert_eq!(
            unsafe { px_parse_payload(ptr::null(), 0, &mut info) },
            PxStatus::NotQv
        );

        let no_image = b"QV\x02";
        assert_eq!(
            unsafe { px_parse_payload(no_image.as_ptr(), no_image.len(), &mut info) },
            PxStatus::Ok
        );
        assert_eq!(info.section_count, 0);
        assert_eq!(image_file_of(no_image), Err(PxStatus::NoImageSection));
        let mut len = 0usize;
        let mut image = EMPTY_INFO;
        for (out_len, info) in [
            (ptr::null_mut(), &mut image as *mut PxImageInfo),
            (&mut len as *mut usize, ptr::null_mut()),
        ] {
            assert_eq!(
                unsafe {
                    px_image_file(STILL.as_ptr(), STILL.len(), ptr::null_mut(), out_len, info)
                },
                PxStatus::InvalidArgument
            );
        }
    }

    #[test]
    fn photo_encoder_propagates_encoder_error() {
        let mut len = 10;
        let mut result = EMPTY_RESULT;
        let status = unsafe {
            px_encode_photo(
                ERROR_PIXEL.as_ptr(),
                1,
                1,
                &DEFAULT_OPTIONS,
                ptr::null_mut(),
                &mut len,
                &mut result,
            )
        };
        take_attempts();
        assert_eq!(status, PxStatus::EncoderError);
        assert_eq!((len, result), (10, EMPTY_RESULT));
    }

    #[test]
    fn photo_encode_queries_retries_and_writes_a_format_4_payload() {
        let rgba: Vec<u8> = (0..346 * 315)
            .flat_map(|index| [(index % 251) as u8, (index % 346) as u8, 56, 255])
            .collect();
        for (options, capacity) in [
            (DEFAULT_OPTIONS, 2331),
            (
                PxEncodeOptions {
                    ec_level: 0,
                    max_payload: 1000,
                    effort: 1,
                    color_mode: 1,
                    ..DEFAULT_OPTIONS
                },
                1000,
            ),
        ] {
            let encode = |out, len, result| unsafe {
                px_encode_photo(rgba.as_ptr(), 346, 315, &options, out, len, result)
            };
            let mut len = 0;
            let mut expected = EMPTY_RESULT;
            assert_eq!(
                encode(ptr::null_mut(), &mut len, &mut expected),
                PxStatus::BufferTooSmall
            );
            take_attempts();
            assert_eq!(len, expected.payload_len);
            assert_eq!(
                expected.payload_len,
                expected.encoded_len + qv::IMAGE_OVERHEAD
            );
            assert!(expected.payload_len <= capacity);
            assert_eq!(expected.chroma == 1, options.color_mode == 1);
            assert!(expected.width <= 346 && expected.height <= 315);

            let mut payload = vec![0xA5; len];
            len -= 1;
            let mut result = EMPTY_RESULT;
            assert_eq!(
                encode(payload.as_mut_ptr(), &mut len, &mut result),
                PxStatus::BufferTooSmall
            );
            take_attempts();
            assert_eq!((len, &result), (expected.payload_len, &expected));
            assert!(payload.iter().all(|&byte| byte == 0xA5));

            assert_eq!(
                encode(payload.as_mut_ptr(), &mut len, &mut result),
                PxStatus::Ok
            );
            take_attempts();
            assert_eq!((len, &result), (expected.payload_len, &expected));
            let parsed = qv::Payload::parse(&payload).unwrap();
            let image = parsed.image().unwrap();
            assert_eq!(image.format, qv::IMAGE_FORMAT_AV1);
            assert_eq!(image.data.len(), result.encoded_len);
        }
    }

    #[test]
    fn photo_encode_rejects_invalid_arguments() {
        let rgba = [0; 4];
        let mut len = 12;
        let mut result = EMPTY_RESULT;
        let len_ptr = &mut len as *mut usize;
        let result_ptr = &mut result as *mut PxEncodeResult;
        let options_ptr = &DEFAULT_OPTIONS as *const PxEncodeOptions;
        for (rgba, width, height, options, out_len, result) in [
            (ptr::null(), 1, 1, options_ptr, len_ptr, result_ptr),
            (rgba.as_ptr(), 0, 1, options_ptr, len_ptr, result_ptr),
            (rgba.as_ptr(), 1, 0, options_ptr, len_ptr, result_ptr),
            (
                rgba.as_ptr(),
                u32::MAX,
                u32::MAX,
                options_ptr,
                len_ptr,
                result_ptr,
            ),
            (rgba.as_ptr(), 1, 1, ptr::null(), len_ptr, result_ptr),
            (
                rgba.as_ptr(),
                1,
                1,
                options_ptr,
                ptr::null_mut(),
                result_ptr,
            ),
            (rgba.as_ptr(), 1, 1, options_ptr, len_ptr, ptr::null_mut()),
        ] {
            assert_eq!(
                unsafe {
                    px_encode_photo(
                        rgba,
                        width,
                        height,
                        options,
                        ptr::null_mut(),
                        out_len,
                        result,
                    )
                },
                PxStatus::InvalidArgument
            );
        }
        for options in [
            PxEncodeOptions {
                color_mode: 2,
                ..DEFAULT_OPTIONS
            },
            PxEncodeOptions {
                effort: 4,
                ..DEFAULT_OPTIONS
            },
            PxEncodeOptions {
                ec_level: 4,
                ..DEFAULT_OPTIONS
            },
            PxEncodeOptions {
                max_edge: 0,
                ..DEFAULT_OPTIONS
            },
            PxEncodeOptions {
                max_edge: MAX_EDGE + 1,
                ..DEFAULT_OPTIONS
            },
            PxEncodeOptions {
                max_payload: qv::IMAGE_OVERHEAD as u32,
                ..DEFAULT_OPTIONS
            },
        ] {
            assert_eq!(
                unsafe {
                    px_encode_photo(
                        rgba.as_ptr(),
                        1,
                        1,
                        &options,
                        ptr::null_mut(),
                        &mut len,
                        &mut result,
                    )
                },
                PxStatus::InvalidArgument
            );
        }
        assert_eq!((len, result), (12, EMPTY_RESULT));
        assert!(take_attempts().is_empty());
    }

    #[test]
    fn alloc_and_free_round_trip() {
        assert!(px_alloc(0).is_null());
        let block = px_alloc(1 << 20);
        assert!(!block.is_null());
        unsafe {
            block.write_bytes(7, 1 << 20);
            px_free(block, 1 << 20);
            px_free(ptr::null_mut(), 0);
        }
    }

    #[test]
    fn vvc_image_file_is_returned_as_stored_with_its_size() {
        let still = [1 << 6 | 36, 0x06, 0x10, 0x8D, 3, 0xA, 0xB, 0xC, 0xD, 0xE];
        let (file, info) = image_file_of(&image_payload(qv::IMAGE_FORMAT_VVC, &still)).unwrap();
        assert_eq!(file, still);
        assert_eq!((info.format, info.width, info.height), (qv::IMAGE_FORMAT_VVC, 98, 142));
        assert_eq!(
            image_file_of(&image_payload(qv::IMAGE_FORMAT_VVC, &still[..5])),
            Err(PxStatus::Malformed)
        );
    }

    #[test]
    fn svg_image_file_is_returned_as_stored_and_validates_flag_byte() {
        let raw_svg = b"\x00<svg viewBox='0 0 10 10'/>";
        let (file, info) = image_file_of(&image_payload(qv::IMAGE_FORMAT_SVG, raw_svg)).unwrap();
        assert_eq!(file, raw_svg);
        assert_eq!((info.format, info.width, info.height), (qv::IMAGE_FORMAT_SVG, 0, 0));
        let deflated = [1u8, 0x78, 0x9c];
        let (file, info) = image_file_of(&image_payload(qv::IMAGE_FORMAT_SVG, &deflated)).unwrap();
        assert_eq!(file, deflated);
        assert_eq!(info.format, qv::IMAGE_FORMAT_SVG);
        assert_eq!(
            image_file_of(&image_payload(qv::IMAGE_FORMAT_SVG, &[0])),
            Err(PxStatus::Malformed)
        );
        assert_eq!(
            image_file_of(&image_payload(qv::IMAGE_FORMAT_SVG, &[3, 0x78, 0x9c])).unwrap().1.format,
            qv::IMAGE_FORMAT_SVG
        );
        assert_eq!(
            image_file_of(&image_payload(qv::IMAGE_FORMAT_SVG, &[4, b'<'])),
            Err(PxStatus::Malformed)
        );
    }

    #[test]
    fn photo_encode_writes_format_5_when_vvc_wins_and_rejects_unknown_codecs() {
        let rgba: Vec<u8> = (0..346 * 315)
            .flat_map(|index| [(index % 251) as u8, (index % 346) as u8, 56, 255])
            .collect();
        let encode = |options: &PxEncodeOptions| {
            let mut out = vec![0; 2331];
            let mut len = out.len();
            let mut result = EMPTY_RESULT;
            let status = unsafe {
                px_encode_photo(rgba.as_ptr(), 346, 315, options, out.as_mut_ptr(), &mut len, &mut result)
            };
            take_attempts();
            out.truncate(len);
            (status, out, result)
        };
        let (status, payload, result) = encode(&PxEncodeOptions { effort: 3, codecs: CODEC_VVC, ..DEFAULT_OPTIONS });
        assert_eq!(status, PxStatus::Ok);
        assert_eq!(result.format, qv::IMAGE_FORMAT_VVC);
        assert_eq!(*qv::Payload::parse(&payload).unwrap().image().unwrap(), qv::ImageSection {
            format: qv::IMAGE_FORMAT_VVC,
            data: &payload[qv::IMAGE_OVERHEAD..],
        });
        let (_, _, result) = encode(&PxEncodeOptions { effort: 1, codecs: CODEC_VVC, ..DEFAULT_OPTIONS });
        assert_eq!(result.format, qv::IMAGE_FORMAT_AV1);
        let (status, _, _) = encode(&PxEncodeOptions { codecs: 4, ..DEFAULT_OPTIONS });
        assert_eq!(status, PxStatus::InvalidArgument);
    }
}
