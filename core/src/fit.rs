//! Rate-distortion search over codec, resolution, chroma layout and quantizer.
//!
//! The reference is the source downscaled (Lanczos3) to fit `max_edge`. For
//! each codec the effort runs, every candidate size and track (chroma layout,
//! codec options) is encoded at the lowest quantizer that fits the byte
//! budget, and the encoder's own reconstruction, upscaled to the reference, is
//! scored with SSIMULACRA2. Phase 1 ranks all candidates at a fast speed;
//! phase 2 re-encodes the leaders at the effort's speed. The best score over
//! both codecs wins, so no decoder is needed.

use crate::{
    qv,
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
    /// Supplied by the host: `encoders/vvc/p2q_vvc.c` (VVenC), same contract.
    /// The quantizer is the QP in quarter steps (0..252), the speed is the
    /// VVenC preset (0 faster .. 4 slower), and the output is QV IMAGE format 5.
    fn p2q_vvc_encode(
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

/// The codec of a track: which host encoder runs and which IMAGE format it writes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Codec {
    Av1,
    Vvc,
}

impl Codec {
    pub(crate) const fn format(self) -> u8 {
        match self {
            Self::Av1 => qv::IMAGE_FORMAT_AV1,
            Self::Vvc => qv::IMAGE_FORMAT_VVC,
        }
    }
}

/// One way to code a candidate size.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Track {
    pub codec: Codec,
    pub chroma: Chroma,
    /// VVC only: perceptual QP adaptation (VVenC `--PerceptQPA 1`).
    pub qpa: bool,
    /// VVC preset-4 10-bit 4:2:0 tuning option bit (templates 40..47), or 0.
    pub extra: c_int,
}

impl Track {
    const fn options(self) -> c_int {
        self.chroma as c_int | TEN_BIT | if self.qpa { VVC_QPA } else { 0 } | self.extra
    }

    /// Quantizer step and coarsest quantizer. Without QPA a fractional VVC QP
    /// only rounds up, so those tracks search whole QPs.
    const fn grid(self) -> (u8, u8) {
        match (self.codec, self.qpa) {
            (Codec::Av1, _) => (1, MAX_QUANTIZER),
            (Codec::Vvc, false) => (4, VVC_MAX_QUANTIZER),
            (Codec::Vvc, true) => (1, VVC_MAX_QUANTIZER),
        }
    }

    const fn search_speed(self) -> c_int {
        match self.codec {
            Codec::Av1 => SEARCH_SPEED,
            Codec::Vvc => VVC_SEARCH_PRESET,
        }
    }

    const fn first_quantizer(self) -> u8 {
        match self.codec {
            Codec::Av1 => FIRST_QUANTIZER,
            Codec::Vvc => VVC_FIRST_QUANTIZER,
        }
    }
}

/// The tracks a codec searches. VVenC codes 4:2:0 and 4:0:0 only; QPA wins on
/// some images and loses on others (lane G, 2026-12-03), so both are ranked.
fn tracks(codec: Codec, grayscale: bool) -> Vec<Track> {
    let track = |chroma, qpa| Track { codec, chroma, qpa, extra: 0 };
    match (codec, grayscale) {
        (Codec::Av1, true) => vec![track(Chroma::Yuv400, false)],
        (Codec::Av1, false) => vec![track(Chroma::Yuv420, false), track(Chroma::Yuv444, false)],
        (Codec::Vvc, true) => vec![track(Chroma::Yuv400, false), track(Chroma::Yuv400, true)],
        (Codec::Vvc, false) => vec![track(Chroma::Yuv420, false), track(Chroma::Yuv420, true)],
    }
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
/// VVC: phase-1 preset (faster), final preset (slower), the QP probed first
/// (37, in quarter steps), the coarsest QP (63) and the QPA option bit.
const VVC_SEARCH_PRESET: c_int = 0;
const VVC_FINAL_PRESET: c_int = 4;
const VVC_FIRST_QUANTIZER: u8 = 148;
const VVC_MAX_QUANTIZER: u8 = 252;
const VVC_QPA: c_int = 8;
/// VVC Format-5+4 polishing options at preset 4 (templates 40..47, lab H 2026-12-06).
const VVC_NOALF_NOSAO: c_int = 64;
const VVC_CHROMA_QP_M2: c_int = 128;
const VVC_MTT4: c_int = 256;
const VVC_YCGCO: c_int = 512;
const VVC_EXT_POLISH: [c_int; 4] = [VVC_NOALF_NOSAO, VVC_CHROMA_QP_M2, VVC_MTT4, VVC_YCGCO];
#[cfg(test)]
const VVC_EXT_MASK: c_int = VVC_NOALF_NOSAO | VVC_CHROMA_QP_M2 | VVC_MTT4 | VVC_YCGCO;
/// Phase-1 VVC leaders re-encoded at the final preset with effort max: 3 holds
/// most of the gain of 12 at a quarter of the time (lane G replay, 2026-12-03).
const VVC_MAX_LEADERS: usize = 3;
/// With effort exhaustive: 12 matched re-encoding every candidate (0.07 SSIMULACRA2 apart,
/// noise) at 40% of its time (lane G, 16 image-budget pairs).
const VVC_EXHAUSTIVE_LEADERS: usize = 12;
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

    /// VVC phase 2 when the caller enables VVC: preset and leaders. Fast and
    /// balanced stay AV1 only, so they never need the VVC encoder.
    pub(crate) const fn vvc_pass(self) -> Option<(c_int, usize)> {
        match self {
            Self::Fast | Self::Balanced => None,
            Self::Max => Some((VVC_FINAL_PRESET, VVC_MAX_LEADERS)),
            Self::Exhaustive => Some((VVC_FINAL_PRESET, VVC_EXHAUSTIVE_LEADERS)),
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
    /// Also search VVC (format 5); the host must supply `p2q_vvc_encode`.
    pub vvc: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct EncodedImage {
    pub codec: Codec,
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
        self.candidate_pixels_with(size, Filter::Lanczos3)
    }

    fn candidate_pixels_with(&self, size: Dimensions, filter: Filter) -> Vec<u8> {
        resize::resample(
            self.reference,
            self.reference_size.pair(),
            size.pair(),
            filter,
        )
    }

    /// Encode once. `None` means the result exceeds the budget.
    fn probe(
        &mut self,
        rgba: &[u8],
        size: Dimensions,
        track: Track,
        speed: c_int,
        quantizer: u8,
    ) -> Result<Option<Fit>> {
        let mut data = vec![0; self.capacity];
        let mut recon = vec![0; rgba.len()];
        let encode = match track.codec {
            Codec::Av1 => p2q_av1_encode,
            Codec::Vvc => p2q_vvc_encode,
        };
        let len = unsafe {
            encode(
                rgba.as_ptr(),
                size.width as c_int,
                size.height as c_int,
                c_int::from(quantizer),
                speed,
                track.options(),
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

    /// The lowest quantizer on the track's grid that fits, assuming size falls
    /// as the quantizer rises: gallop away from `guess` until the answer is
    /// bracketed, then bisect. `quantizer` below counts grid steps.
    fn lowest_fit(
        &mut self,
        rgba: &[u8],
        size: Dimensions,
        track: Track,
        speed: c_int,
        guess: u8,
    ) -> Result<Option<Fit>> {
        let (grid, max) = track.grid();
        let max = i32::from(max / grid);
        let (mut misses_below, mut fits_from) = (-1i32, max + 1);
        let mut best = None;
        let mut quantizer = i32::from(guess / grid).min(max);
        let mut step = 1;
        loop {
            match self.probe(rgba, size, track, speed, (quantizer * i32::from(grid)) as u8)? {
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
                (misses_below + step).min(max)
            } else if misses_below < 0 {
                (fits_from - step).max(0)
            } else {
                (misses_below + fits_from) / 2
            };
            step *= 2;
        }
    }

    fn score(&self, size: Dimensions, track: Track, fit: Fit) -> Result<EncodedImage> {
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
            codec: track.codec,
            dimensions: size,
            chroma: track.chroma,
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

    let passes = [
        (Codec::Av1, Some(options.effort.final_pass())),
        (Codec::Vvc, options.effort.vvc_pass().filter(|_| options.vvc)),
    ];
    let mut best: Option<EncodedImage> = None;
    for (codec, pass) in passes {
        let Some((speed, leaders)) = pass else {
            continue;
        };
        if let Some(image) = search.run(codec, options.grayscale, speed, leaders)? {
            if best.as_ref().is_none_or(|best| image.score > best.score) {
                best = Some(image);
            }
        }
    }
    best.ok_or(Error::TooLarge {
        len: search.smallest,
        capacity,
    })
}

impl Search<'_> {
    /// One codec: phase 1 over every track and size, then phase 2 over the
    /// leaders. `None` when no candidate fits.
    fn run(
        &mut self,
        codec: Codec,
        grayscale: bool,
        speed: c_int,
        leaders: usize,
    ) -> Result<Option<EncodedImage>> {
        let mut ranked = Vec::new();
        let mut first_guess = None;
        for track in tracks(codec, grayscale) {
            let mut guess = first_guess.unwrap_or(track.first_quantizer());
            for (index, size) in self.reference_size.candidates().into_iter().enumerate() {
                let rgba = self.candidate_pixels(size);
                // A size that misses at the coarsest quantizer rules out larger ones.
                let Some(fit) = self.lowest_fit(&rgba, size, track, track.search_speed(), guess)?
                else {
                    break;
                };
                guess = fit.quantizer;
                if index == 0 {
                    first_guess = Some(guess);
                }
                ranked.push((track, self.score(size, track, fit)?));
            }
        }
        if ranked.is_empty() {
            return Ok(None);
        }

        ranked.sort_by(|a, b| b.1.score.total_cmp(&a.1.score));
        let mut best_track = ranked[0].0;
        let mut best = ranked[0].1.clone();
        for (track, leader) in ranked.iter().take(leaders) {
            let rgba = self.candidate_pixels(leader.dimensions);
            let fit = self.lowest_fit(&rgba, leader.dimensions, *track, speed, leader.quantizer)?;
            if let Some(fit) = fit {
                let encoded = self.score(leader.dimensions, *track, fit)?;
                if encoded.score > best.score {
                    best_track = *track;
                    best = encoded;
                }
            }
        }
        // Single-resolution VVC Format-5+4 polish (lab H: +1.0 to +2.0 SSIM2, 0 regressions):
        // try the 4 winning preset-4 templates (no-ALF/SAO, chroma QP -2, MTT4, YCgCo)
        // plus low-ringing Catmull-Rom downscaling at the winning resolution.
        if codec == Codec::Vvc && !grayscale && speed == VVC_FINAL_PRESET {
            let win_size = best.dimensions;
            let win_qp = best.quantizer;
            let rgba = self.candidate_pixels(win_size);
            for &extra in &VVC_EXT_POLISH {
                let polish_track = Track { extra, ..best_track };
                if let Some(fit) = self.lowest_fit(&rgba, win_size, polish_track, speed, win_qp)? {
                    let encoded = self.score(win_size, polish_track, fit)?;
                    if encoded.score > best.score {
                        best = encoded;
                    }
                }
            }
            if win_size != self.reference_size {
                let soft_rgba = self.candidate_pixels_with(win_size, Filter::CatmullRom);
                if let Some(fit) = self.lowest_fit(&soft_rgba, win_size, best_track, speed, win_qp)? {
                    let encoded = self.score(win_size, best_track, fit)?;
                    if encoded.score > best.score {
                        best = encoded;
                    }
                }
            }
        }
        Ok(Some(best))
    }
}

#[cfg(test)]
pub(crate) mod fake_encoder;
#[cfg(test)]
mod tests;
