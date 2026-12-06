use super::fake_encoder::{encoded_len, take_attempts, Attempt, ERROR_PIXEL};
use super::*;
use std::collections::BTreeSet;

const BUDGET: usize = 2324;

fn photo(width: u32, height: u32) -> Vec<u8> {
    (0..height)
        .flat_map(|y| {
            (0..width).flat_map(move |x| {
                let edge = if (x / 9 + y / 7) % 2 == 0 { 40 } else { 0 };
                [
                    (x * 255 / width) as u8,
                    (y * 255 / height) as u8,
                    90 + edge,
                    255,
                ]
            })
        })
        .collect()
}

fn options(effort: Effort) -> Options {
    Options {
        grayscale: false,
        effort,
        max_edge: 384,
        vvc: false,
    }
}

fn run(
    source: Dimensions,
    options: &Options,
    capacity: usize,
) -> (Result<EncodedImage>, Vec<Attempt>) {
    let rgba = photo(source.width, source.height);
    let result = encode(&rgba, source, options, capacity);
    (result, take_attempts())
}

const SOURCE: Dimensions = Dimensions {
    width: 800,
    height: 600,
};

#[test]
fn result_fits_at_the_lowest_fitting_quantizer_of_its_speed() {
    for effort in [
        Effort::Fast,
        Effort::Balanced,
        Effort::Max,
        Effort::Exhaustive,
    ] {
        let (image, attempts) = run(SOURCE, &options(effort), BUDGET);
        let image = image.unwrap();
        assert!(image.data.len() <= BUDGET);
        let Dimensions { width, height } = image.dimensions;
        let option = image.chroma as c_int | TEN_BIT;
        let (final_speed, _) = effort.final_pass();
        assert!(
            [SEARCH_SPEED, final_speed].into_iter().any(|speed| {
                encoded_len(width, height, image.quantizer, speed, option) == image.data.len()
                    && (image.quantizer == 0
                        || encoded_len(width, height, image.quantizer - 1, speed, option) > BUDGET)
                    && attempts.contains(&Attempt {
                        vvc: false,
                        width,
                        height,
                        quantizer: image.quantizer,
                        speed,
                        options: option,
                        gray_input: false,
                    })
            }),
            "{effort:?}: {image:?}"
        );
        assert!(image.score.is_finite());
    }
}

#[test]
fn candidates_cover_every_edge_step_in_both_chroma_layouts_at_ten_bits() {
    let (image, attempts) = run(SOURCE, &options(Effort::Fast), 2953);
    image.unwrap();
    let edges: BTreeSet<u32> = attempts.iter().map(|a| a.width.max(a.height)).collect();
    assert_eq!(edges, (96..=384).step_by(16).collect());
    for attempt in &attempts {
        assert_eq!(attempt.options & TEN_BIT, TEN_BIT);
        assert!(
            attempt.width % 2 == 0 && attempt.height % 2 == 0,
            "{attempt:?}"
        );
        let aspect = f64::from(attempt.width) / f64::from(attempt.height);
        assert!((aspect - 4.0 / 3.0).abs() < 0.03, "{attempt:?}");
    }
    let layouts: BTreeSet<c_int> = attempts.iter().map(|a| a.options & 3).collect();
    assert_eq!(
        layouts,
        [Chroma::Yuv420 as c_int, Chroma::Yuv444 as c_int].into()
    );
}

#[test]
fn grayscale_encodes_gray_pixels_in_monochrome_only() {
    let (image, attempts) = run(
        SOURCE,
        &Options {
            grayscale: true,
            ..options(Effort::Fast)
        },
        BUDGET,
    );
    assert_eq!(image.unwrap().chroma, Chroma::Yuv400);
    assert!(attempts
        .iter()
        .all(|a| a.options == Chroma::Yuv400 as c_int | TEN_BIT && a.gray_input));
}

#[test]
fn effort_sets_the_final_speed_and_how_many_leaders_it_revisits() {
    for effort in [
        Effort::Fast,
        Effort::Balanced,
        Effort::Max,
        Effort::Exhaustive,
    ] {
        let (speed, leaders) = effort.final_pass();
        let (image, attempts) = run(SOURCE, &options(effort), BUDGET);
        image.unwrap();
        let ranked: BTreeSet<(u32, u32, c_int)> = attempts
            .iter()
            .filter(|a| a.speed == SEARCH_SPEED)
            .map(|a| (a.width, a.height, a.options))
            .collect();
        let revisited: BTreeSet<(u32, u32, c_int)> = attempts
            .iter()
            .filter(|a| a.speed != SEARCH_SPEED)
            .map(|a| {
                assert_eq!(a.speed, speed);
                (a.width, a.height, a.options)
            })
            .collect();
        let fitting = ranked
            .iter()
            .filter(|&&(width, height, option)| {
                encoded_len(width, height, MAX_QUANTIZER, SEARCH_SPEED, option) <= BUDGET
            })
            .count();
        assert_eq!(revisited.len(), leaders.min(fitting), "{effort:?}");
    }
}

#[test]
fn more_bytes_never_score_lower() {
    let mut previous = f64::NEG_INFINITY;
    for capacity in [1266, 1656, 2324, 2946] {
        let (image, _) = run(SOURCE, &options(Effort::Fast), capacity);
        let image = image.unwrap();
        assert!(
            image.score >= previous,
            "{capacity}: {} < {previous}",
            image.score
        );
        previous = image.score;
    }
}

#[test]
fn small_sources_are_never_upscaled() {
    let (image, attempts) = run(
        Dimensions {
            width: 90,
            height: 120,
        },
        &options(Effort::Fast),
        BUDGET,
    );
    let image = image.unwrap();
    let sizes: BTreeSet<(u32, u32)> = attempts.iter().map(|a| (a.width, a.height)).collect();
    assert_eq!(sizes, [(72, 96), (84, 112), (90, 120)].into());
    assert!(sizes.contains(&(image.dimensions.width, image.dimensions.height)));

    let (image, attempts) = run(
        Dimensions {
            width: 1,
            height: 40,
        },
        &options(Effort::Fast),
        BUDGET,
    );
    image.unwrap();
    assert!(attempts.iter().all(|a| (a.width, a.height) == (1, 40)));
}

#[test]
fn max_edge_caps_the_reference() {
    let (image, attempts) = run(
        SOURCE,
        &Options {
            max_edge: 200,
            ..options(Effort::Fast)
        },
        2953,
    );
    assert!(image.unwrap().dimensions.width <= 200);
    let sizes: BTreeSet<(u32, u32)> = attempts.iter().map(|a| (a.width, a.height)).collect();
    assert_eq!(sizes.last(), Some(&(200, 150)));
    let edges: BTreeSet<u32> = sizes.iter().map(|&(width, _)| width).collect();
    assert_eq!(edges, [96, 112, 128, 144, 160, 176, 192, 200].into());
}

#[test]
fn too_large_reports_the_smallest_required_length() {
    let smallest = encoded_len(96, 72, MAX_QUANTIZER, SEARCH_SPEED, Chroma::Yuv420 as c_int);
    let (image, attempts) = run(SOURCE, &options(Effort::Fast), smallest - 1);
    assert_eq!(
        image.unwrap_err(),
        Error::TooLarge {
            len: smallest,
            capacity: smallest - 1
        }
    );
    // Each layout stops at the first size that misses at the coarsest quantizer.
    assert!(attempts.iter().all(|a| a.width.max(a.height) == 96));
}

#[test]
fn encoder_failure_is_an_encoder_error() {
    let source = Dimensions {
        width: 4,
        height: 4,
    };
    let result = encode(
        &ERROR_PIXEL.repeat(16),
        source,
        &options(Effort::Fast),
        BUDGET,
    );
    assert_eq!(result.unwrap_err(), Error::EncoderError);
    assert_eq!(take_attempts().len(), 1);
}

fn vvc_options(effort: Effort, grayscale: bool) -> Options {
    Options {
        grayscale,
        effort,
        max_edge: 384,
        vvc: true,
    }
}

#[test]
fn vvc_runs_only_when_enabled_at_efforts_max_and_exhaustive() {
    for effort in [Effort::Fast, Effort::Balanced, Effort::Max, Effort::Exhaustive] {
        for vvc in [false, true] {
            let (image, attempts) = run(SOURCE, &Options { vvc, ..options(effort) }, BUDGET);
            let image = image.unwrap();
            let searched = attempts.iter().any(|a| a.vvc);
            assert_eq!(searched, vvc && effort.vvc_pass().is_some(), "{effort:?} vvc={vvc}");
            if !searched {
                assert_eq!(image.codec, Codec::Av1);
            }
        }
    }
}

#[test]
fn the_best_score_over_both_codecs_wins() {
    // The fake VVC encoder makes smaller, cleaner pictures, so it must win.
    let (image, _) = run(SOURCE, &vvc_options(Effort::Exhaustive, false), BUDGET);
    let image = image.unwrap();
    assert_eq!(image.codec, Codec::Vvc);
    assert_eq!(image.codec.format(), crate::qv::IMAGE_FORMAT_VVC);
    let (av1, _) = run(SOURCE, &options(Effort::Exhaustive), BUDGET);
    assert!(image.score > av1.unwrap().score);
}

#[test]
fn vvc_searches_whole_qps_without_qpa_and_quarter_steps_with_it() {
    let (_, attempts) = run(SOURCE, &vvc_options(Effort::Max, false), BUDGET);
    let vvc: Vec<_> = attempts.iter().filter(|a| a.vvc).collect();
    assert!(vvc.iter().any(|a| a.options & VVC_QPA != 0 && a.quantizer % 4 != 0));
    for a in &vvc {
        assert_eq!(a.options & 3, Chroma::Yuv420 as c_int);
        assert_eq!(a.options & TEN_BIT, TEN_BIT);
        assert!(a.quantizer <= VVC_MAX_QUANTIZER);
        if a.options & VVC_QPA == 0 {
            assert_eq!(a.quantizer % 4, 0, "{a:?}");
        }
        assert!([VVC_SEARCH_PRESET, VVC_FINAL_PRESET].contains(&a.speed));
    }
}

#[test]
fn vvc_max_revisits_its_leaders_at_the_final_preset() {
    let (_, attempts) = run(SOURCE, &vvc_options(Effort::Max, false), BUDGET);
    let revisited: BTreeSet<(u32, u32, c_int)> = attempts
        .iter()
        .filter(|a| a.vvc && a.speed == VVC_FINAL_PRESET && (a.options & VVC_EXT_MASK) == 0)
        .map(|a| (a.width, a.height, a.options))
        .collect();
    assert_eq!(revisited.len(), VVC_MAX_LEADERS);
    // Format-5+4 polish probes all four extended templates at the winning resolution.
    let polished: BTreeSet<c_int> = attempts
        .iter()
        .filter(|a| a.vvc && a.speed == VVC_FINAL_PRESET && (a.options & VVC_EXT_MASK) != 0)
        .map(|a| a.options & VVC_EXT_MASK)
        .collect();
    assert_eq!(polished, VVC_EXT_POLISH.into_iter().collect());
}

#[test]
fn vvc_grayscale_codes_monochrome() {
    let (image, attempts) = run(SOURCE, &vvc_options(Effort::Max, true), BUDGET);
    image.unwrap();
    assert!(attempts
        .iter()
        .filter(|a| a.vvc)
        .all(|a| a.options & 3 == Chroma::Yuv400 as c_int && a.gray_input));
}
