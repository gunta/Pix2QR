use crate::ffi::PxStatus;
use std::{cell::RefCell, ffi::c_int, slice};

pub(crate) const ERROR_PIXEL: [u8; 4] = [255, 0, 255, 0];

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Attempt(pub u32, pub u32, pub u8, pub u8);

thread_local! {
    static ATTEMPTS: RefCell<Vec<Attempt>> = const { RefCell::new(Vec::new()) };
}

pub(super) fn take_attempts() -> Vec<Attempt> {
    ATTEMPTS.take()
}

#[no_mangle]
unsafe extern "C" fn avifenc_encode(
    rgba: *const u8,
    width: u32,
    height: u32,
    quality: u8,
    grayscale: u8,
    out: *mut u8,
    out_len: *mut usize,
) -> c_int {
    ATTEMPTS.with_borrow_mut(|attempts| attempts.push(Attempt(width, height, quality, grayscale)));
    let first_pixel = unsafe { slice::from_raw_parts(rgba, 4) };
    if first_pixel == ERROR_PIXEL {
        return PxStatus::EncoderError as c_int;
    }

    let len = 64 + (u128::from(width) * u128::from(height) * u128::from(quality) / 4096) as usize;
    let capacity = unsafe { out_len.replace(len) };
    if len > capacity {
        return PxStatus::BufferTooSmall as c_int;
    }
    let output = unsafe { slice::from_raw_parts_mut(out, len) };
    for (byte, &source) in output.iter_mut().zip(first_pixel.iter().cycle()) {
        *byte = source;
    }
    PxStatus::Ok as c_int
}
