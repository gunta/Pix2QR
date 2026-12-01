use super::fake_encoder::{take_attempts, Attempt};
use super::*;

const SOURCE: Dimensions = Dimensions {
    width: 384,
    height: 288,
};

#[test]
fn quality_first_resets_resolution_and_stops_at_first_fit() {
    let rgba = vec![0; SOURCE.rgba_len().unwrap()];
    let capacity = 613;
    let image = encode(&rgba, SOURCE, 384, Strategy::QualityFirst, false, capacity).unwrap();

    assert_eq!(
        take_attempts(),
        [
            Attempt(384, 288, 85, 0),
            Attempt(326, 245, 85, 0),
            Attempt(276, 207, 85, 0),
            Attempt(234, 176, 85, 0),
            Attempt(200, 150, 85, 0),
            Attempt(384, 288, 75, 0),
            Attempt(326, 245, 75, 0),
            Attempt(276, 207, 75, 0),
            Attempt(234, 176, 75, 0),
            Attempt(200, 150, 75, 0),
        ]
    );
    assert_eq!(
        (image.dimensions.width, image.dimensions.height),
        (200, 150)
    );
    assert_eq!((image.quality, image.data.len()), (75, capacity));
}

#[test]
fn resolution_first_resets_quality_and_stops_at_first_fit() {
    let rgba = vec![0; SOURCE.rgba_len().unwrap()];
    let capacity = 551;
    let image = encode(
        &rgba,
        SOURCE,
        384,
        Strategy::ResolutionFirst,
        false,
        capacity,
    )
    .unwrap();

    assert_eq!(
        take_attempts(),
        [
            Attempt(384, 288, 85, 0),
            Attempt(384, 288, 75, 0),
            Attempt(384, 288, 65, 0),
            Attempt(384, 288, 55, 0),
            Attempt(384, 288, 45, 0),
            Attempt(384, 288, 35, 0),
            Attempt(384, 288, 25, 0),
            Attempt(326, 245, 85, 0),
            Attempt(326, 245, 75, 0),
            Attempt(326, 245, 65, 0),
            Attempt(326, 245, 55, 0),
            Attempt(326, 245, 45, 0),
            Attempt(326, 245, 35, 0),
            Attempt(326, 245, 25, 0),
        ]
    );
    assert_eq!(
        (image.dimensions.width, image.dimensions.height),
        (326, 245)
    );
    assert_eq!((image.quality, image.data.len()), (25, capacity));
}

#[test]
fn both_strategies_exhaust_the_ladders_in_at_most_35_calls() {
    let rgba = vec![0; SOURCE.rgba_len().unwrap()];
    for strategy in [Strategy::QualityFirst, Strategy::ResolutionFirst] {
        assert_eq!(
            encode(&rgba, SOURCE, 384, strategy, false, 246).unwrap_err(),
            Error::TooLarge {
                len: 247,
                capacity: 246,
            }
        );
        let attempts = take_attempts();
        assert_eq!(attempts.len(), 35);
        assert_eq!(attempts.first(), Some(&Attempt(384, 288, 85, 0)));
        assert_eq!(attempts.last(), Some(&Attempt(200, 150, 25, 0)));
    }
}

#[test]
fn resolution_ladder_stops_at_96_and_does_not_upscale_small_inputs() {
    let source = Dimensions {
        width: 90,
        height: 120,
    };
    let rgba = vec![0; source.rgba_len().unwrap()];
    assert!(matches!(
        encode(&rgba, source, 384, Strategy::QualityFirst, false, 63),
        Err(Error::TooLarge { .. })
    ));
    let attempts = take_attempts();
    assert_eq!(attempts.len(), 21);
    for (group, quality) in attempts.chunks(3).zip([85, 75, 65, 55, 45, 35, 25]) {
        assert_eq!(
            group,
            [
                Attempt(90, 120, quality, 0),
                Attempt(77, 102, quality, 0),
                Attempt(72, 96, quality, 0),
            ]
        );
    }

    let source = Dimensions {
        width: 1,
        height: 40,
    };
    let rgba = vec![0; source.rgba_len().unwrap()];
    assert!(matches!(
        encode(&rgba, source, 384, Strategy::ResolutionFirst, false, 63),
        Err(Error::TooLarge { .. })
    ));
    assert_eq!(
        take_attempts(),
        [85, 75, 65, 55, 45, 35, 25].map(|quality| Attempt(1, 40, quality, 0))
    );
}

#[test]
fn nearest_neighbor_applies_initial_cap_and_grayscale_before_encoding() {
    let source = Dimensions {
        width: 4,
        height: 2,
    };
    let target = Dimensions {
        width: 2,
        height: 1,
    };
    let rgba = [
        [255, 0, 0, 111],
        [0, 0, 0, 222],
        [0, 255, 0, 123],
        [0, 0, 0, 234],
        [0, 0, 255, 11],
        [0, 0, 0, 22],
        [255, 255, 255, 12],
        [0, 0, 0, 23],
    ]
    .concat();
    assert_eq!(
        prepare_pixels(&rgba, source, target, false).as_ref(),
        [255, 0, 0, 111, 0, 255, 0, 123]
    );
    assert_eq!(
        prepare_pixels(&rgba, source, target, true).as_ref(),
        [76, 76, 76, 111, 150, 150, 150, 123]
    );
    let image = encode(&rgba, source, 2, Strategy::QualityFirst, true, 64).unwrap();
    assert_eq!(take_attempts(), [Attempt(2, 1, 85, 1)]);
    assert_eq!(image.dimensions, target);
    assert_eq!(image.data, [76, 76, 76, 111].repeat(16));
}
