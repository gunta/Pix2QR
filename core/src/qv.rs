//! The QV v2 container specified in Voice2QR's `docs/format.md`, with the
//! image format bytes assigned in Pix2QR's `docs/requirements.md` §3.

use crate::{Error, Result};

pub const QV_VERSION: u8 = 2;
pub const SECTION_IMAGE: u8 = 0x03;
pub const IMAGE_FORMAT_WEBP: u8 = 1;
pub const IMAGE_FORMAT_JPEG: u8 = 2;
pub const IMAGE_FORMAT_AVIF: u8 = 3;
/// Bare AV1 still-picture OBUs (`crate::av1`), written by Pix2QR 2.
pub const IMAGE_FORMAT_AV1: u8 = 4;
/// VVC still without parameter sets (`crate::vvc`), written by Pix2QR 2.1.
pub const IMAGE_FORMAT_VVC: u8 = 5;
/// Compressed minified SVG (`flag byte` + raw-DEFLATE or UTF-8 `<svg>`), written by SVG-only mode.
pub const IMAGE_FORMAT_SVG: u8 = 6;

const MAGIC: [u8; 2] = *b"QV";
const HEADER_LEN: usize = 3;
const SECTION_HEADER_LEN: usize = 3;

/// QV header, section header, and format byte for a single IMAGE payload.
pub const IMAGE_OVERHEAD: usize = HEADER_LEN + SECTION_HEADER_LEN + 1;

/// QR version 40 byte-mode capacities, indexed by correction level (L, M, Q, H).
const QR_CAPACITIES: [usize; 4] = [2953, 2331, 1663, 1273];

/// Maximum QR payload size in bytes, or zero for an unknown correction level.
pub fn payload_capacity(ec_level: u8) -> usize {
    QR_CAPACITIES
        .get(usize::from(ec_level))
        .copied()
        .unwrap_or(0)
}

/// An IMAGE section with the original format byte and encoded image bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImageSection<'a> {
    pub format: u8,
    pub data: &'a [u8],
}

/// Other section types are kept as borrowed bytes so they can be skipped or
/// written back verbatim.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Section<'a> {
    Image(ImageSection<'a>),
    Unknown { kind: u8, data: &'a [u8] },
}

impl Section<'_> {
    pub fn kind(&self) -> u8 {
        match self {
            Self::Image(_) => SECTION_IMAGE,
            Self::Unknown { kind, .. } => *kind,
        }
    }

    /// The length on the wire, including the format byte for IMAGE.
    pub fn value_len(&self) -> usize {
        match self {
            Self::Image(image) => 1 + image.data.len(),
            Self::Unknown { data, .. } => data.len(),
        }
    }
}

/// A QV payload with section values borrowed from the input.
#[derive(Debug, PartialEq, Eq)]
pub struct Payload<'a> {
    pub version: u8,
    pub sections: Vec<Section<'a>>,
}

impl<'a> Payload<'a> {
    /// Create a payload with a single IMAGE section.
    pub fn new_image(format: u8, data: &'a [u8]) -> Self {
        Self {
            version: QV_VERSION,
            sections: vec![Section::Image(ImageSection { format, data })],
        }
    }

    /// Validate the entire payload, keeping section metadata in wire order.
    /// IMAGE values must have a format byte. The image bytes are opaque.
    pub fn parse(bytes: &'a [u8]) -> Result<Self> {
        if !bytes.starts_with(&MAGIC) {
            return Err(Error::NotQv);
        }
        let Some(&version) = bytes.get(MAGIC.len()) else {
            return Err(Error::Malformed("header truncated"));
        };
        if version != QV_VERSION {
            return Err(Error::BadVersion(version));
        }

        let mut sections = Vec::new();
        let mut remaining = &bytes[HEADER_LEN..];
        while !remaining.is_empty() {
            let Some(header) = remaining.get(..SECTION_HEADER_LEN) else {
                return Err(Error::Malformed("section header truncated"));
            };
            let kind = header[0];
            let len = usize::from(u16::from_le_bytes([header[1], header[2]]));
            remaining = &remaining[SECTION_HEADER_LEN..];
            let Some(value) = remaining.get(..len) else {
                return Err(Error::Malformed("section length overruns payload"));
            };
            let section = match kind {
                SECTION_IMAGE => {
                    let Some((&format, data)) = value.split_first() else {
                        return Err(Error::Malformed("image value empty"));
                    };
                    Section::Image(ImageSection { format, data })
                }
                _ => Section::Unknown { kind, data: value },
            };
            sections.push(section);
            remaining = &remaining[len..];
        }
        Ok(Self { version, sections })
    }

    /// Serialize sections in their current order. Writers creating multiple
    /// sections use ascending type order as specified by the format.
    pub fn build(&self) -> Result<Vec<u8>> {
        let mut out = MAGIC.to_vec();
        out.push(self.version);
        for section in &self.sections {
            let value_len = section.value_len();
            let len = u16::try_from(value_len).map_err(|_| Error::TooLarge {
                len: value_len,
                capacity: usize::from(u16::MAX),
            })?;
            out.push(section.kind());
            out.extend_from_slice(&len.to_le_bytes());
            match section {
                Section::Image(image) => {
                    out.push(image.format);
                    out.extend_from_slice(image.data);
                }
                Section::Unknown { data, .. } => out.extend_from_slice(data),
            }
        }
        Ok(out)
    }

    /// Return the first IMAGE section, in wire order.
    pub fn image(&self) -> Result<&ImageSection<'a>> {
        self.sections
            .iter()
            .find_map(|section| match section {
                Section::Image(image) => Some(image),
                _ => None,
            })
            .ok_or(Error::NoImageSection)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_only_round_trip_matches_qv_layout() {
        let image = [0xA5; 260];
        let payload = Payload::new_image(IMAGE_FORMAT_AV1, &image);
        let bytes = payload.build().unwrap();
        assert_eq!(bytes.len(), IMAGE_OVERHEAD + image.len());
        assert_eq!(&bytes[..IMAGE_OVERHEAD], b"QV\x02\x03\x05\x01\x04");
        assert_eq!(Payload::parse(&bytes).unwrap(), payload);
    }

    #[test]
    fn skips_other_sections_and_takes_first_image_in_wire_order() {
        let bytes =
            b"QV\x02\x01\x04\0\xB0\x04\0\0\x02\x01\0x\x7F\x02\0ab\x03\x02\0\x09a\x03\x02\0\x03b";
        let payload = Payload::parse(bytes).unwrap();
        assert_eq!(payload.sections.len(), 5);
        assert_eq!(
            payload.sections[2],
            Section::Unknown {
                kind: 0x7F,
                data: b"ab",
            }
        );
        assert_eq!(
            *payload.image().unwrap(),
            ImageSection {
                format: 9,
                data: b"a"
            }
        );
        assert_eq!(payload.build().unwrap(), bytes);
    }

    #[test]
    fn rejects_bad_magic_and_version() {
        assert_eq!(Payload::parse(b"XX\x02"), Err(Error::NotQv));
        assert_eq!(Payload::parse(b"Q"), Err(Error::NotQv));
        assert_eq!(Payload::parse(b"QV\x01"), Err(Error::BadVersion(1)));
    }

    #[test]
    fn rejects_truncated_headers_and_values() {
        for bytes in [
            &b"QV"[..],
            &b"QV\x02\x03\x01"[..],
            &b"QV\x02\x03\x02\0\x03"[..],
            &b"QV\x02\x03\x02\0\x03a\x7F\x01\0"[..],
            &b"QV\x02\x03\0\0"[..],
        ] {
            assert!(matches!(Payload::parse(bytes), Err(Error::Malformed(_))));
        }
    }

    #[test]
    fn image_required_only_for_extraction() {
        for bytes in [&b"QV\x02"[..], &b"QV\x02\x02\x01\0x"[..]] {
            assert_eq!(
                Payload::parse(bytes).unwrap().image(),
                Err(Error::NoImageSection)
            );
        }
    }

    #[test]
    fn section_length_must_fit_in_two_bytes() {
        let image = vec![0; usize::from(u16::MAX)];
        let largest = Payload::new_image(IMAGE_FORMAT_AV1, &image[1..])
            .build()
            .unwrap();
        assert_eq!(&largest[4..6], &[0xFF, 0xFF]);
        assert!(matches!(
            Payload::new_image(IMAGE_FORMAT_AV1, &image).build(),
            Err(Error::TooLarge { .. })
        ));
    }
}
