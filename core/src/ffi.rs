//! C ABI for the shared core. All output buffers are caller-owned.

use crate::{qv, Error, Result};
use std::{ptr, slice};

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
    pub strategy: u8,
    pub color_mode: u8,
    pub ec_level: u8,
    pub initial_max_edge: u32,
}

#[repr(C)]
pub struct PxEncodeResult {
    pub width: u32,
    pub height: u32,
    pub quality: u8,
    pub encoded_len: usize,
    pub payload_len: usize,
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

/// Copy the first IMAGE value's image bytes and return its format separately.
/// A null `out` queries the required byte count.
///
/// # Safety
/// Non-null pointers must address valid, aligned storage for the call, and
/// input and output spans must be disjoint. If `out` is non-null, `*out_len`
/// must be initialized to the number of writable bytes at `out`.
#[no_mangle]
pub unsafe extern "C" fn px_extract_image(
    data: *const u8,
    len: usize,
    out: *mut u8,
    out_len: *mut usize,
    format: *mut u8,
) -> PxStatus {
    if out_len.is_null() || format.is_null() {
        return PxStatus::InvalidArgument;
    }
    let payload = match unsafe { payload_slice(data, len) }.and_then(qv::Payload::parse) {
        Ok(payload) => payload,
        Err(error) => return error.into(),
    };
    let image = match payload.image() {
        Ok(image) => image,
        Err(error) => return error.into(),
    };

    let capacity = if out.is_null() {
        0
    } else {
        unsafe { *out_len }
    };
    unsafe {
        *out_len = image.data.len();
        *format = image.format;
    }
    if capacity < image.data.len() {
        return PxStatus::BufferTooSmall;
    }
    if !image.data.is_empty() {
        unsafe { ptr::copy_nonoverlapping(image.data.as_ptr(), out, image.data.len()) };
    }
    PxStatus::Ok
}

/// Stub for the photo encoder. Returns `EncoderError`.
///
/// # Safety
/// Follow the buffer contract in `core/include/px.h`.
#[no_mangle]
pub unsafe extern "C" fn px_encode_photo(
    _rgba: *const u8,
    _width: u32,
    _height: u32,
    _options: *const PxEncodeOptions,
    _out: *mut u8,
    _out_len: *mut usize,
    _result: *mut PxEncodeResult,
) -> PxStatus {
    PxStatus::EncoderError
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn extract_queries_retries_and_copies_only_image_bytes() {
        let payload = b"QV\x02\x7F\x01\0a\x03\x03\0\x03bc\x03\x02\0\x02d";
        let mut format = 0;
        let mut len = 0;
        let status = unsafe {
            px_extract_image(
                payload.as_ptr(),
                payload.len(),
                ptr::null_mut(),
                &mut len,
                &mut format,
            )
        };
        assert_eq!(status, PxStatus::BufferTooSmall);
        assert_eq!((len, format), (2, qv::IMAGE_FORMAT_AVIF));

        let mut out = [0; 3];
        len = 1;
        let status = unsafe {
            px_extract_image(
                payload.as_ptr(),
                payload.len(),
                out.as_mut_ptr(),
                &mut len,
                &mut format,
            )
        };
        assert_eq!(status, PxStatus::BufferTooSmall);
        assert_eq!(len, 2);
        assert_eq!(out, [0; 3]);

        len = out.len();
        let status = unsafe {
            px_extract_image(
                payload.as_ptr(),
                payload.len(),
                out.as_mut_ptr(),
                &mut len,
                &mut format,
            )
        };
        assert_eq!(status, PxStatus::Ok);
        assert_eq!((len, format), (2, qv::IMAGE_FORMAT_AVIF));
        assert_eq!(&out, b"bc\0");
    }

    #[test]
    fn invalid_payloads_and_arguments_map_to_status() {
        let mut info = PxInfo {
            version: 0,
            section_count: 0,
            sections: ptr::null_mut(),
        };
        let mut len = 0;
        let mut format = 0;
        for (payload, status) in [
            (&b"XX\x02"[..], PxStatus::NotQv),
            (&b"QV\x01"[..], PxStatus::BadVersion),
            (&b"QV\x02\x03\x02\0\x03"[..], PxStatus::Malformed),
        ] {
            assert_eq!(
                unsafe { px_parse_payload(payload.as_ptr(), payload.len(), &mut info) },
                status
            );
            assert_eq!(
                unsafe {
                    px_extract_image(
                        payload.as_ptr(),
                        payload.len(),
                        ptr::null_mut(),
                        &mut len,
                        &mut format,
                    )
                },
                status
            );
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
        assert_eq!(
            unsafe {
                px_extract_image(
                    no_image.as_ptr(),
                    no_image.len(),
                    ptr::null_mut(),
                    &mut len,
                    &mut format,
                )
            },
            PxStatus::NoImageSection
        );
        assert_eq!(
            unsafe {
                px_extract_image(
                    no_image.as_ptr(),
                    no_image.len(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    &mut format,
                )
            },
            PxStatus::InvalidArgument
        );
    }

    #[test]
    fn photo_encoder_stub_returns_encoder_error() {
        let status = unsafe {
            px_encode_photo(
                ptr::null(),
                0,
                0,
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
            )
        };
        assert_eq!(status, PxStatus::EncoderError);
    }
}
