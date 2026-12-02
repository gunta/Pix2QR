//! A deterministic stand-in for `p2q_av1_encode`. Size falls as the
//! quantizer rises and grows with pixels, chroma detail and lower speeds.
//! The reconstruction is the input plus noise that grows with the quantizer
//! and the speed.

use std::{cell::RefCell, ffi::c_int, slice};

/// An opaque magenta first pixel makes the encoder fail.
pub(crate) const ERROR_PIXEL: [u8; 4] = [255, 0, 255, 255];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Attempt {
    pub width: u32,
    pub height: u32,
    pub quantizer: u8,
    pub speed: c_int,
    pub options: c_int,
    pub gray_input: bool,
}

thread_local! {
    static ATTEMPTS: RefCell<Vec<Attempt>> = const { RefCell::new(Vec::new()) };
}

pub(crate) fn take_attempts() -> Vec<Attempt> {
    ATTEMPTS.take()
}

pub(crate) fn encoded_len(
    width: u32,
    height: u32,
    quantizer: u8,
    speed: c_int,
    options: c_int,
) -> usize {
    let pixels = u64::from(width) * u64::from(height);
    let detail = u64::from(64 - quantizer).pow(2);
    let chroma = match options & 3 {
        1 => 6,
        2 => 13,
        _ => 10,
    };
    let slowdown = 72 - speed as u64;
    (24 + pixels * detail * chroma * slowdown / (1024 * 10 * 64)) as usize
}

#[no_mangle]
unsafe extern "C" fn p2q_av1_encode(
    rgba: *const u8,
    width: c_int,
    height: c_int,
    quantizer: c_int,
    speed: c_int,
    options: c_int,
    out: *mut u8,
    out_cap: c_int,
    recon: *mut u8,
) -> c_int {
    let (width, height) = (width as u32, height as u32);
    let pixels = unsafe { slice::from_raw_parts(rgba, width as usize * height as usize * 4) };
    ATTEMPTS.with_borrow_mut(|attempts| {
        attempts.push(Attempt {
            width,
            height,
            quantizer: quantizer as u8,
            speed,
            options,
            gray_input: pixels
                .as_chunks::<4>()
                .0
                .iter()
                .all(|pixel| pixel[0] == pixel[1] && pixel[1] == pixel[2]),
        })
    });
    if pixels[..4] == ERROR_PIXEL {
        return 0;
    }

    let amplitude = quantizer * (8 + speed) / 16;
    let recon = unsafe { slice::from_raw_parts_mut(recon, pixels.len()) };
    for (index, (out, &source)) in recon.iter_mut().zip(pixels).enumerate() {
        let noise = (index * 7 % 5) as c_int - 2;
        *out = if index % 4 == 3 {
            255
        } else {
            (c_int::from(source) + noise * amplitude).clamp(0, 255) as u8
        };
    }

    let len = encoded_len(width, height, quantizer as u8, speed, options);
    if len > out_cap as usize {
        return -(len as c_int);
    }
    unsafe { slice::from_raw_parts_mut(out, len) }.fill(quantizer as u8);
    len as c_int
}
