//! Search the resolution and quality ladders using the host's AVIF encoder.

use crate::{ffi::PxStatus, Error, Result};
use std::{borrow::Cow, ffi::c_int};

const QUALITIES: [u8; 7] = [85, 75, 65, 55, 45, 35, 25];
const RESOLUTION_PERCENT: [u64; 5] = [100, 85, 72, 61, 52];
const MIN_EDGE: u32 = 96;
const RGBA_BYTES: usize = 4;

extern "C" {
    // out_len is the output capacity on entry and the encoded (or required)
    // length on PX_OK (or PX_ERR_BUFFER_TOO_SMALL).
    fn avifenc_encode(
        rgba: *const u8,
        width: u32,
        height: u32,
        quality: u8,
        grayscale: u8,
        out: *mut u8,
        out_len: *mut usize,
    ) -> c_int;
}

#[derive(Clone, Copy)]
pub(crate) enum Strategy {
    QualityFirst,
    ResolutionFirst,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Dimensions {
    pub width: u32,
    pub height: u32,
}

impl Dimensions {
    pub(crate) fn rgba_len(self) -> Option<usize> {
        if self.width == 0 || self.height == 0 {
            return None;
        }
        (self.width as usize)
            .checked_mul(self.height as usize)?
            .checked_mul(RGBA_BYTES)
            .filter(|&len| len <= isize::MAX as usize)
    }

    fn ladder(self, initial_max_edge: u32) -> Vec<Self> {
        let source_edge = self.width.max(self.height);
        let initial_edge = source_edge.min(initial_max_edge);
        let floor = initial_edge.min(MIN_EDGE);
        let mut dimensions = Vec::with_capacity(RESOLUTION_PERCENT.len());
        for percent in RESOLUTION_PERCENT {
            let edge = ((u64::from(initial_edge) * percent + 50) / 100) as u32;
            let edge = edge.max(floor);
            let divisor = u64::from(source_edge);
            let scale = |axis| ((u64::from(axis) * u64::from(edge) + divisor / 2) / divisor) as u32;
            dimensions.push(Self {
                width: scale(self.width).max(1),
                height: scale(self.height).max(1),
            });
            if edge == floor {
                break;
            }
        }
        dimensions
    }
}

#[derive(Debug)]
pub(crate) struct EncodedImage {
    pub dimensions: Dimensions,
    pub quality: u8,
    pub data: Vec<u8>,
}

/// The caller supplies validated, tightly packed RGBA and a positive initial
/// edge limit. Encode each candidate once with a buffer sized to the budget.
pub(crate) fn encode(
    rgba: &[u8],
    source: Dimensions,
    initial_max_edge: u32,
    strategy: Strategy,
    grayscale: bool,
    capacity: usize,
) -> Result<EncodedImage> {
    let sizes = source.ladder(initial_max_edge);
    let mut pixels = vec![None; sizes.len()];
    let mut data = vec![0; capacity];
    let mut smallest = usize::MAX;

    for step in 0..sizes.len() * QUALITIES.len() {
        let (resolution_index, quality_index) = match strategy {
            Strategy::QualityFirst => (step % sizes.len(), step / sizes.len()),
            Strategy::ResolutionFirst => (step / QUALITIES.len(), step % QUALITIES.len()),
        };
        let dimensions = sizes[resolution_index];
        let quality = QUALITIES[quality_index];
        let pixels = pixels[resolution_index]
            .get_or_insert_with(|| prepare_pixels(rgba, source, dimensions, grayscale));
        let mut len = capacity;
        let status = unsafe {
            avifenc_encode(
                pixels.as_ptr(),
                dimensions.width,
                dimensions.height,
                quality,
                u8::from(grayscale),
                data.as_mut_ptr(),
                &mut len,
            )
        };
        if status == PxStatus::Ok as c_int && (1..=capacity).contains(&len) {
            data.truncate(len);
            return Ok(EncodedImage {
                dimensions,
                quality,
                data,
            });
        }
        if status != PxStatus::BufferTooSmall as c_int || len <= capacity {
            return Err(Error::EncoderError);
        }
        smallest = smallest.min(len);
    }

    Err(Error::TooLarge {
        len: smallest,
        capacity,
    })
}

fn prepare_pixels(
    rgba: &[u8],
    source: Dimensions,
    target: Dimensions,
    grayscale: bool,
) -> Cow<'_, [u8]> {
    let mut pixels = if target == source {
        if !grayscale {
            return Cow::Borrowed(rgba);
        }
        rgba.to_vec()
    } else {
        let mut scaled = Vec::with_capacity(target.rgba_len().expect("target fits in source"));
        // Nearest neighbor with top-left alignment, sampled from the original
        // at every resolution to avoid accumulating resampling artifacts.
        for y in 0..target.height {
            let source_y =
                (u64::from(y) * u64::from(source.height) / u64::from(target.height)) as usize;
            let row = source_y * source.width as usize * RGBA_BYTES;
            for x in 0..target.width {
                let source_x =
                    (u64::from(x) * u64::from(source.width) / u64::from(target.width)) as usize;
                let offset = row + source_x * RGBA_BYTES;
                scaled.extend_from_slice(&rgba[offset..offset + RGBA_BYTES]);
            }
        }
        scaled
    };
    if grayscale {
        for pixel in pixels.chunks_mut(RGBA_BYTES) {
            let [r, g, b] = [pixel[0], pixel[1], pixel[2]].map(u32::from);
            // BT.601 luma with integer rounding. Keep the alpha channel.
            let luma = (299 * r + 587 * g + 114 * b + 500) / 1000;
            pixel[..3].fill(luma as u8);
        }
    }
    Cow::Owned(pixels)
}

#[cfg(test)]
pub(crate) mod fake_encoder;
#[cfg(test)]
mod tests;
