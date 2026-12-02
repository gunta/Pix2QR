//! Separable resampling of tightly packed 8-bit RGBA, in sRGB space.
//! Output is opaque: alpha is composited over white on the way in.

use std::f32::consts::PI;

#[derive(Clone, Copy, Debug)]
pub(crate) enum Filter {
    /// Downscaling the reference and each candidate.
    Lanczos3,
    /// Upscaling a candidate's reconstruction back to the reference for scoring.
    CatmullRom,
}

impl Filter {
    fn support(self) -> f32 {
        match self {
            Self::Lanczos3 => 3.0,
            Self::CatmullRom => 2.0,
        }
    }

    fn weight(self, x: f32) -> f32 {
        let x = x.abs();
        match self {
            Self::Lanczos3 if x < 3.0 => sinc(x) * sinc(x / 3.0),
            Self::CatmullRom if x < 1.0 => (1.5 * x - 2.5) * x * x + 1.0,
            Self::CatmullRom if x < 2.0 => ((-0.5 * x + 2.5) * x - 4.0) * x + 2.0,
            _ => 0.0,
        }
    }
}

fn sinc(x: f32) -> f32 {
    if x == 0.0 {
        1.0
    } else {
        (PI * x).sin() / (PI * x)
    }
}

/// Normalized filter taps for each output sample: first source index and weights.
fn taps(source: usize, target: usize, filter: Filter) -> Vec<(usize, Vec<f32>)> {
    let scale = source as f32 / target as f32;
    let stretch = scale.max(1.0);
    let radius = filter.support() * stretch;
    (0..target)
        .map(|index| {
            let center = (index as f32 + 0.5) * scale;
            let first = (center - radius).floor().max(0.0) as usize;
            let end = ((center + radius).ceil() as usize).min(source);
            let mut weights: Vec<f32> = (first..end)
                .map(|at| filter.weight((at as f32 + 0.5 - center) / stretch))
                .collect();
            let total: f32 = weights.iter().sum();
            weights.iter_mut().for_each(|weight| *weight /= total);
            (first, weights)
        })
        .collect()
}

/// Resample `rgba` from `source` to `target` (width, height) with `filter`.
pub(crate) fn resample(
    rgba: &[u8],
    source: (usize, usize),
    target: (usize, usize),
    filter: Filter,
) -> Vec<u8> {
    let (source_width, source_height) = source;
    let (width, height) = target;
    let columns = taps(source_width, width, filter);
    let rows = taps(source_height, height, filter);

    // Horizontal pass into RGB floats, one row per source row.
    let mut horizontal = vec![0f32; width * source_height * 3];
    for (row, out) in rgba
        .chunks_exact(source_width * 4)
        .zip(horizontal.chunks_exact_mut(width * 3))
    {
        for ((first, weights), out) in columns.iter().zip(out.chunks_exact_mut(3)) {
            let mut sum = [0f32; 3];
            for (pixel, &weight) in row[first * 4..].as_chunks::<4>().0.iter().zip(weights) {
                let alpha = f32::from(pixel[3]) / 255.0;
                for (sum, &channel) in sum.iter_mut().zip(&pixel[..3]) {
                    *sum += weight * (f32::from(channel) * alpha + 255.0 * (1.0 - alpha));
                }
            }
            out.copy_from_slice(&sum);
        }
    }

    let mut out = vec![255u8; width * height * 4];
    for ((first, weights), out) in rows.iter().zip(out.chunks_exact_mut(width * 4)) {
        let mut sum = vec![0f32; width * 3];
        for (row, &weight) in horizontal[first * width * 3..]
            .chunks_exact(width * 3)
            .zip(weights)
        {
            for (sum, &value) in sum.iter_mut().zip(row) {
                *sum += weight * value;
            }
        }
        for (pixel, sum) in out
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(sum.chunks_exact(3))
        {
            for (channel, &value) in pixel.iter_mut().zip(sum) {
                *channel = value.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    out
}

/// Replace RGB with BT.601 luma, computed as the AV1 encoder computes Y.
pub(crate) fn to_gray(rgba: &mut [u8]) {
    for pixel in rgba.as_chunks_mut::<4>().0 {
        let [r, g, b] = [pixel[0], pixel[1], pixel[2]].map(u32::from);
        let luma = (19595 * r + 38470 * g + 7471 * b + 32768) >> 16;
        pixel[..3].fill(luma as u8);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ramp(width: usize, height: usize) -> Vec<u8> {
        (0..width * height)
            .flat_map(|index| {
                let x = (index % width) as u8;
                [x * 8, 100, 255 - x * 8, 255]
            })
            .collect()
    }

    #[test]
    fn same_size_is_the_identity_for_opaque_input() {
        let image = ramp(20, 3);
        for filter in [Filter::Lanczos3, Filter::CatmullRom] {
            assert_eq!(resample(&image, (20, 3), (20, 3), filter), image);
        }
    }

    #[test]
    fn alpha_is_composited_over_white() {
        let image = [0, 0, 0, 0, 0, 0, 0, 255, 200, 0, 0, 51];
        assert_eq!(
            resample(&image, (3, 1), (3, 1), Filter::Lanczos3),
            [255, 255, 255, 255, 0, 0, 0, 255, 244, 204, 204, 255]
        );
    }

    #[test]
    fn flat_images_stay_flat_and_ramps_stay_ramps() {
        let flat = [7, 99, 201, 255].repeat(30 * 20);
        for (target, filter) in [((7, 5), Filter::Lanczos3), ((61, 47), Filter::CatmullRom)] {
            let out = resample(&flat, (30, 20), target, filter);
            assert_eq!(out, [7, 99, 201, 255].repeat(target.0 * target.1));
        }

        // Halving a ramp samples it at the centre of each pair of pixels.
        let out = resample(&ramp(32, 2), (32, 2), (16, 1), Filter::Lanczos3);
        for x in 3..13 {
            let expected = 8.0 * (2.0 * x as f32 + 0.5);
            assert!((f32::from(out[x * 4]) - expected).abs() <= 1.0, "{x}");
            assert_eq!(out[x * 4 + 1], 100);
        }
        // Doubling it lands between the source samples.
        let out = resample(&ramp(16, 1), (16, 1), (32, 2), Filter::CatmullRom);
        for x in 4..28 {
            let expected = 8.0 * (x as f32 - 0.5) / 2.0;
            assert!((f32::from(out[x * 4]) - expected).abs() <= 1.0, "{x}");
        }
    }

    #[test]
    fn gray_matches_the_encoder_luma() {
        let mut pixels = [
            255, 0, 0, 9, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
        ];
        to_gray(&mut pixels);
        assert_eq!(
            pixels,
            [76, 76, 76, 9, 150, 150, 150, 255, 29, 29, 29, 255, 255, 255, 255, 255]
        );
    }
}
