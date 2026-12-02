//! Rate-distortion search over resolution, chroma layout and AV1 quantizer.
//!
//! The reference is the source downscaled (Lanczos3) to fit `max_edge`. Every
//! candidate size and chroma layout is encoded at the lowest quantizer that
//! fits the byte budget, and the encoder's own reconstruction, upscaled to the
//! reference, is scored with SSIMULACRA2. Phase 1 ranks all candidates at a
//! fast speed; phase 2 re-encodes the leaders at the effort's speed. The best
//! score wins, so no decoder is needed.

use crate::{
    resize::{self, Filter},
    Error, Result,
};
use fast_ssim2::{PixelDescriptor, PixelSlice, Ssimulacra2Reference};
use std::ffi::c_int;

extern "C" {
    /// Supplied by the host: `encoders/av1/p2q_av1.c`. Returns the OBU length,
    /// -(required length) when `out_cap` is too small, or 0 on failure. Writes
    /// the reconstruction (width * height RGBA) to `recon` unless it fails.
    fn p2q_av1_encode(
        rgba: *const u8,
        width: c_int,
        height: c_int,
        quantizer: c_int,
        speed: c_int,
        options: c_int,
        out: *mut u8,
        out_cap: c_int,
        recon: *mut u8,
    ) -> c_int;
}

// Tuning constants.
/// Candidate long edges run from MIN_EDGE to the reference edge in EDGE_STEP steps.
const MIN_EDGE: u32 = 96;
const EDGE_STEP: u32 = 16;
/// Shortest candidate side, unless the reference itself is smaller.
const MIN_SIDE: u32 = 16;
/// Phase 1 speed, and the quantizer probed first for the smallest candidate.
const SEARCH_SPEED: c_int = 8;
const FIRST_QUANTIZER: u8 = 24;

/// Encoder option bit: code 10-bit samples, which beats 8-bit at every budget.
const TEN_BIT: c_int = 4;
const MAX_QUANTIZER: u8 = 63;
const RGBA_BYTES: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Effort {
    Fast,
    Balanced,
    Max,
    /// Re-encodes every phase-1 candidate at speed 0: speed 8 misranks the
    /// candidates speed 0 does best on (codec lab A, 2026-12-03).
    Exhaustive,
}

impl Effort {
    /// Phase 2: encoder speed and how many phase-1 leaders it re-encodes.
    pub(crate) const fn final_pass(self) -> (c_int, usize) {
        match self {
            Self::Fast => (6, 1),
            Self::Balanced => (1, 2),
            Self::Max => (0, 6),
            Self::Exhaustive => (0, usize::MAX),
        }
    }
}

/// Chroma layout. The values are the encoder's option bits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub(crate) enum Chroma {
    Yuv420 = 0,
    Yuv400 = 1,
    Yuv444 = 2,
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

    fn pair(self) -> (usize, usize) {
        (self.width as usize, self.height as usize)
    }

    fn long_edge(self) -> u32 {
        self.width.max(self.height)
    }

    /// Scale down, keeping the aspect ratio, so the long edge is at most `max_edge`.
    fn fit_within(self, max_edge: u32) -> Self {
        let long = self.long_edge();
        if long <= max_edge {
            return self;
        }
        let scale = |side: u32| {
            ((u64::from(side) * u64::from(max_edge) + u64::from(long) / 2) / u64::from(long)).max(1)
                as u32
        };
        Self {
            width: scale(self.width),
            height: scale(self.height),
        }
    }

    /// Candidate sizes for this reference, smallest first, each side even.
    pub(crate) fn candidates(self) -> Vec<Self> {
        let long = self.long_edge();
        let mut edges: Vec<u32> = (MIN_EDGE..long).step_by(EDGE_STEP as usize).collect();
        edges.push(long);
        let side = |side: u32, edge: u32| {
            if side < MIN_SIDE {
                return side;
            }
            let exact = f64::from(side) * f64::from(edge) / f64::from(long);
            ((exact / 2.0).round() as u32 * 2).clamp(MIN_SIDE, side & !1)
        };
        let mut sizes: Vec<Self> = edges
            .into_iter()
            .map(|edge| Self {
                width: side(self.width, edge),
                height: side(self.height, edge),
            })
            .collect();
        sizes.dedup();
        sizes
    }
}

pub(crate) struct Options {
    pub grayscale: bool,
    pub effort: Effort,
    pub max_edge: u32,
}

#[derive(Clone, Debug)]
pub(crate) struct EncodedImage {
    pub dimensions: Dimensions,
    pub chroma: Chroma,
    pub quantizer: u8,
    pub score: f64,
    pub data: Vec<u8>,
}

struct Fit {
    quantizer: u8,
    data: Vec<u8>,
    recon: Vec<u8>,
}

struct Search<'a> {
    reference: &'a [u8],
    reference_size: Dimensions,
    scorer: Ssimulacra2Reference,
    capacity: usize,
    /// Smallest required length seen, for the TooLarge report.
    smallest: usize,
}

fn pixels(rgba: &[u8], size: Dimensions) -> Result<PixelSlice<'_>> {
    PixelSlice::new(
        rgba,
        size.width,
        size.height,
        size.width as usize * RGBA_BYTES,
        PixelDescriptor::RGBX8_SRGB,
    )
    .map_err(|_| Error::EncoderError)
}

impl Search<'_> {
    fn candidate_pixels(&self, size: Dimensions) -> Vec<u8> {
        resize::resample(
            self.reference,
            self.reference_size.pair(),
            size.pair(),
            Filter::Lanczos3,
        )
    }

    /// Encode once. `None` means the result exceeds the budget.
    fn probe(
        &mut self,
        rgba: &[u8],
        size: Dimensions,
        chroma: Chroma,
        speed: c_int,
        quantizer: u8,
    ) -> Result<Option<Fit>> {
        let mut data = vec![0; self.capacity];
        let mut recon = vec![0; rgba.len()];
        let len = unsafe {
            p2q_av1_encode(
                rgba.as_ptr(),
                size.width as c_int,
                size.height as c_int,
                c_int::from(quantizer),
                speed,
                chroma as c_int | TEN_BIT,
                data.as_mut_ptr(),
                self.capacity as c_int,
                recon.as_mut_ptr(),
            )
        };
        let required = len.unsigned_abs() as usize;
        if len == 0 || (len > 0 && required > self.capacity) {
            return Err(Error::EncoderError);
        }
        if len < 0 {
            self.smallest = self.smallest.min(required);
            return Ok(None);
        }
        data.truncate(required);
        Ok(Some(Fit {
            quantizer,
            data,
            recon,
        }))
    }

    /// The lowest quantizer that fits, assuming size falls as the quantizer
    /// rises: gallop away from `guess` until the answer is bracketed, then bisect.
    fn lowest_fit(
        &mut self,
        rgba: &[u8],
        size: Dimensions,
        chroma: Chroma,
        speed: c_int,
        guess: u8,
    ) -> Result<Option<Fit>> {
        let (mut misses_below, mut fits_from) = (-1i32, i32::from(MAX_QUANTIZER) + 1);
        let mut best = None;
        let mut quantizer = i32::from(guess.min(MAX_QUANTIZER));
        let mut step = 1;
        loop {
            match self.probe(rgba, size, chroma, speed, quantizer as u8)? {
                Some(fit) => {
                    fits_from = quantizer;
                    best = Some(fit);
                }
                None => misses_below = quantizer,
            }
            if fits_from - misses_below <= 1 {
                return Ok(best);
            }
            quantizer = if best.is_none() {
                (misses_below + step).min(i32::from(MAX_QUANTIZER))
            } else if misses_below < 0 {
                (fits_from - step).max(0)
            } else {
                (misses_below + fits_from) / 2
            };
            step *= 2;
        }
    }

    fn score(&self, size: Dimensions, chroma: Chroma, fit: Fit) -> Result<EncodedImage> {
        let upscaled;
        let recon = if size == self.reference_size {
            &fit.recon
        } else {
            upscaled = resize::resample(
                &fit.recon,
                size.pair(),
                self.reference_size.pair(),
                Filter::CatmullRom,
            );
            &upscaled
        };
        let score = self
            .scorer
            .compare(&pixels(recon, self.reference_size)?)
            .map_err(|_| Error::EncoderError)?;
        Ok(EncodedImage {
            dimensions: size,
            chroma,
            quantizer: fit.quantizer,
            score,
            data: fit.data,
        })
    }
}

/// The caller supplies validated, tightly packed RGBA and a positive `max_edge`.
/// `capacity` is the byte budget for the encoded image.
pub(crate) fn encode(
    rgba: &[u8],
    source: Dimensions,
    options: &Options,
    capacity: usize,
) -> Result<EncodedImage> {
    let reference_size = source.fit_within(options.max_edge);
    let mut reference =
        resize::resample(rgba, source.pair(), reference_size.pair(), Filter::Lanczos3);
    if options.grayscale {
        resize::to_gray(&mut reference);
    }
    let scorer = Ssimulacra2Reference::new(&pixels(&reference, reference_size)?)
        .map_err(|_| Error::EncoderError)?;
    let mut search = Search {
        reference: &reference,
        reference_size,
        scorer,
        capacity,
        smallest: usize::MAX,
    };

    let chromas: &[Chroma] = if options.grayscale {
        &[Chroma::Yuv400]
    } else {
        &[Chroma::Yuv420, Chroma::Yuv444]
    };
    let mut ranked = Vec::new();
    let mut first_guess = FIRST_QUANTIZER;
    for &chroma in chromas {
        let mut guess = first_guess;
        for (index, size) in reference_size.candidates().into_iter().enumerate() {
            let rgba = search.candidate_pixels(size);
            // A size that misses at the coarsest quantizer rules out larger ones.
            let Some(fit) = search.lowest_fit(&rgba, size, chroma, SEARCH_SPEED, guess)? else {
                break;
            };
            guess = fit.quantizer;
            if index == 0 {
                first_guess = guess;
            }
            ranked.push(search.score(size, chroma, fit)?);
        }
    }
    if ranked.is_empty() {
        return Err(Error::TooLarge {
            len: search.smallest,
            capacity,
        });
    }

    ranked.sort_by(|a, b| b.score.total_cmp(&a.score));
    let (speed, leaders) = options.effort.final_pass();
    let mut best = ranked[0].clone();
    for leader in ranked.iter().take(leaders) {
        let rgba = search.candidate_pixels(leader.dimensions);
        let fit = search.lowest_fit(
            &rgba,
            leader.dimensions,
            leader.chroma,
            speed,
            leader.quantizer,
        )?;
        if let Some(fit) = fit {
            let encoded = search.score(leader.dimensions, leader.chroma, fit)?;
            if encoded.score > best.score {
                best = encoded;
            }
        }
    }
    Ok(best)
}

#[cfg(test)]
pub(crate) mod fake_encoder;
#[cfg(test)]
mod tests;
