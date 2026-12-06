//! Bare AV1 still pictures (QV IMAGE format 4) and the AVIF file built
//! around them for display.
//!
//! The encoder writes exactly two OBUs, both with a size field and no
//! extension header: a reduced still-picture sequence header and one frame.
//! Anything else is rejected as malformed.

use crate::{Error, Result};

const OBU_SEQUENCE_HEADER: u8 = 1;
const OBU_FRAME: u8 = 6;

/// The sequence header fields that the AVIF item properties repeat.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StillPicture<'a> {
    pub width: u32,
    pub height: u32,
    pub bit_depth: u8,
    pub monochrome: bool,
    profile: u8,
    level: u8,
    subsampling_x: bool,
    subsampling_y: bool,
    chroma_sample_position: u8,
    color_primaries: u8,
    transfer_characteristics: u8,
    matrix_coefficients: u8,
    full_range: bool,
    /// The whole sequence header OBU, which `av1C` carries as its config OBU.
    sequence_header: &'a [u8],
}

struct Obu<'a> {
    kind: u8,
    whole: &'a [u8],
    payload: &'a [u8],
}

fn malformed(reason: &'static str) -> Error {
    Error::Malformed(reason)
}

/// Split one OBU off the front of `bytes`.
fn next_obu(bytes: &[u8]) -> Result<(Obu<'_>, &[u8])> {
    let (&header, rest) = bytes.split_first().ok_or(malformed("AV1 OBU missing"))?;
    // forbidden(1) type(4) extension(1) has_size(1) reserved(1)
    if header & 0b1000_0111 != 0b0000_0010 {
        return Err(malformed("AV1 OBU header"));
    }
    let mut size = 0u64;
    let mut used = 0;
    loop {
        let &byte = rest.get(used).ok_or(malformed("AV1 OBU size truncated"))?;
        size |= u64::from(byte & 0x7F) << (7 * used);
        used += 1;
        if byte & 0x80 == 0 {
            break;
        }
        if used == 8 {
            return Err(malformed("AV1 OBU size too long"));
        }
    }
    let end = usize::try_from(size)
        .ok()
        .and_then(|size| size.checked_add(used))
        .filter(|&end| end <= rest.len())
        .ok_or(malformed("AV1 OBU overruns image"))?;
    let obu = Obu {
        kind: (header >> 3) & 0xF,
        whole: &bytes[..1 + end],
        payload: &rest[used..end],
    };
    Ok((obu, &rest[end..]))
}

struct Bits<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Bits<'_> {
    fn read(&mut self, count: u32) -> Result<u32> {
        let mut value = 0;
        for _ in 0..count {
            let &byte = self
                .bytes
                .get(self.at / 8)
                .ok_or(malformed("AV1 sequence header truncated"))?;
            value = value << 1 | u32::from(byte >> (7 - self.at % 8) & 1);
            self.at += 1;
        }
        Ok(value)
    }

    fn flag(&mut self) -> Result<bool> {
        Ok(self.read(1)? == 1)
    }
}

/// Validate the OBU stream and read its sequence header (AV1 spec 5.5).
pub fn parse(obus: &[u8]) -> Result<StillPicture<'_>> {
    let (sequence, rest) = next_obu(obus)?;
    let (frame, rest) = next_obu(rest)?;
    if sequence.kind != OBU_SEQUENCE_HEADER || frame.kind != OBU_FRAME || !rest.is_empty() {
        return Err(malformed(
            "AV1 still must be a sequence header and one frame",
        ));
    }
    if frame.payload.is_empty() {
        return Err(malformed("AV1 frame empty"));
    }

    let mut bits = Bits {
        bytes: sequence.payload,
        at: 0,
    };
    let profile = bits.read(3)? as u8;
    let still_picture = bits.flag()?;
    let reduced = bits.flag()?;
    if profile > 2 || !still_picture || !reduced {
        return Err(malformed(
            "AV1 sequence header is not a reduced still picture",
        ));
    }
    let level = bits.read(5)? as u8;
    let width_bits = bits.read(4)? + 1;
    let height_bits = bits.read(4)? + 1;
    let width = bits.read(width_bits)? + 1;
    let height = bits.read(height_bits)? + 1;
    // 128x128 superblock, filter intra, intra edge, superres, CDEF, restoration.
    bits.read(6)?;

    // color_config()
    let high_bitdepth = bits.flag()?;
    let twelve_bit = profile == 2 && high_bitdepth && bits.flag()?;
    let bit_depth = match (high_bitdepth, twelve_bit) {
        (false, _) => 8,
        (true, false) => 10,
        (true, true) => 12,
    };
    let monochrome = profile != 1 && bits.flag()?;
    let (mut color_primaries, mut transfer_characteristics, mut matrix_coefficients) = (2, 2, 2);
    if bits.flag()? {
        color_primaries = bits.read(8)? as u8;
        transfer_characteristics = bits.read(8)? as u8;
        matrix_coefficients = bits.read(8)? as u8;
    }
    let (full_range, subsampling_x, subsampling_y, chroma_sample_position);
    if monochrome {
        full_range = bits.flag()?;
        (subsampling_x, subsampling_y, chroma_sample_position) = (true, true, 0);
    } else if (
        color_primaries,
        transfer_characteristics,
        matrix_coefficients,
    ) == (1, 13, 0)
    {
        full_range = true;
        (subsampling_x, subsampling_y, chroma_sample_position) = (false, false, 0);
    } else {
        full_range = bits.flag()?;
        (subsampling_x, subsampling_y) = match profile {
            0 => (true, true),
            1 => (false, false),
            _ if bit_depth == 12 => {
                let x = bits.flag()?;
                (x, x && bits.flag()?)
            }
            _ => (true, false),
        };
        chroma_sample_position = if subsampling_x && subsampling_y {
            bits.read(2)? as u8
        } else {
            0
        };
    }

    Ok(StillPicture {
        width,
        height,
        bit_depth,
        monochrome,
        profile,
        level,
        subsampling_x,
        subsampling_y,
        chroma_sample_position,
        color_primaries,
        transfer_characteristics,
        matrix_coefficients,
        full_range,
        sequence_header: sequence.whole,
    })
}

fn boxed(out: &mut Vec<u8>, kind: &[u8; 4], body: impl FnOnce(&mut Vec<u8>)) {
    let start = out.len();
    out.extend_from_slice(&[0; 4]);
    out.extend_from_slice(kind);
    body(out);
    let len = (out.len() - start) as u32;
    out[start..start + 4].copy_from_slice(&len.to_be_bytes());
}

fn full_box(out: &mut Vec<u8>, kind: &[u8; 4], version: u8, body: impl FnOnce(&mut Vec<u8>)) {
    boxed(out, kind, |out| {
        out.extend_from_slice(&[version, 0, 0, 0]);
        body(out);
    });
}

/// Build the smallest AVIF (ISO/IEC 23000-22) that holds the still: one
/// `av01` primary item with ispe, pixi, av1C and nclx colr properties.
pub fn avif_from_av1(obus: &[u8]) -> Result<Vec<u8>> {
    let still = parse(obus)?;
    let obus_len = u32::try_from(obus.len()).map_err(|_| malformed("AV1 still too large"))?;
    let mut out = Vec::with_capacity(obus.len() + 320);
    boxed(&mut out, b"ftyp", |out| {
        out.extend_from_slice(b"avif\0\0\0\0avifmif1miaf");
    });
    let mut extent_offset = 0;
    full_box(&mut out, b"meta", 0, |out| {
        full_box(out, b"hdlr", 0, |out| {
            out.extend_from_slice(&[0; 4]);
            out.extend_from_slice(b"pict");
            out.extend_from_slice(&[0; 13]);
        });
        full_box(out, b"pitm", 0, |out| {
            out.extend_from_slice(&1u16.to_be_bytes())
        });
        full_box(out, b"iloc", 0, |out| {
            // 4-byte offsets and lengths, no base offset; one item with one extent.
            out.extend_from_slice(&[0x44, 0x00, 0, 1, 0, 1, 0, 0, 0, 1]);
            extent_offset = out.len();
            out.extend_from_slice(&[0; 4]);
            out.extend_from_slice(&obus_len.to_be_bytes());
        });
        full_box(out, b"iinf", 0, |out| {
            out.extend_from_slice(&1u16.to_be_bytes());
            full_box(out, b"infe", 2, |out| {
                out.extend_from_slice(&[0, 1, 0, 0]);
                out.extend_from_slice(b"av01\0");
            });
        });
        boxed(out, b"iprp", |out| {
            boxed(out, b"ipco", |out| {
                full_box(out, b"ispe", 0, |out| {
                    out.extend_from_slice(&still.width.to_be_bytes());
                    out.extend_from_slice(&still.height.to_be_bytes());
                });
                full_box(out, b"pixi", 0, |out| {
                    let channels = if still.monochrome { 1 } else { 3 };
                    out.push(channels);
                    out.extend(std::iter::repeat_n(still.bit_depth, usize::from(channels)));
                });
                boxed(out, b"av1C", |out| {
                    out.push(0x81);
                    out.push(still.profile << 5 | still.level);
                    out.push(
                        u8::from(still.bit_depth > 8) << 6
                            | u8::from(still.bit_depth == 12) << 5
                            | u8::from(still.monochrome) << 4
                            | u8::from(still.subsampling_x) << 3
                            | u8::from(still.subsampling_y) << 2
                            | still.chroma_sample_position,
                    );
                    out.push(0);
                    out.extend_from_slice(still.sequence_header);
                });
                boxed(out, b"colr", |out| {
                    out.extend_from_slice(b"nclx");
                    for value in [
                        still.color_primaries,
                        still.transfer_characteristics,
                        still.matrix_coefficients,
                    ] {
                        out.extend_from_slice(&u16::from(value).to_be_bytes());
                    }
                    out.push(u8::from(still.full_range) << 7);
                });
            });
            // Item 1: ispe, pixi, av1C (essential), colr.
            full_box(out, b"ipma", 0, |out| {
                out.extend_from_slice(&[0, 0, 0, 1, 0, 1, 4, 0x01, 0x02, 0x83, 0x04]);
            });
        });
    });
    let data_offset = out.len() as u32 + 8;
    out[extent_offset..extent_offset + 4].copy_from_slice(&data_offset.to_be_bytes());
    out.extend_from_slice(&(obus_len + 8).to_be_bytes());
    out.extend_from_slice(b"mdat");
    out.extend_from_slice(obus);
    Ok(out)
}

/// Return the body of the first box of `kind` among `bytes`' top-level boxes.
fn find_box<'a>(mut bytes: &'a [u8], kind: &[u8; 4]) -> Option<&'a [u8]> {
    while bytes.len() >= 8 {
        let size = u32::from_be_bytes(bytes[..4].try_into().ok()?);
        let (header, size) = match size {
            0 => (8, bytes.len()),
            1 => (
                16,
                usize::try_from(u64::from_be_bytes(bytes.get(8..16)?.try_into().ok()?)).ok()?,
            ),
            size => (8, size as usize),
        };
        let body = bytes.get(header..size)?;
        if &bytes[4..8] == kind {
            return Some(body);
        }
        bytes = &bytes[size..];
    }
    None
}

/// The `ispe` dimensions of an AVIF file (QV IMAGE format 3), if present.
pub fn avif_dimensions(avif: &[u8]) -> Option<(u32, u32)> {
    let meta = find_box(avif, b"meta")?.get(4..)?;
    let ipco = find_box(find_box(meta, b"iprp")?, b"ipco")?;
    let ispe = find_box(ipco, b"ispe")?.get(4..12)?;
    let width = u32::from_be_bytes(ispe[..4].try_into().ok()?);
    let height = u32::from_be_bytes(ispe[4..].try_into().ok()?);
    Some((width, height))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 40x24 stills from encoders/av1/p2q_av1.wasm (quantizer 40, speed 8) and
    // the AVIF files that the reference wrapper built around them. dav1d
    // decodes each AVIF to the encoder's reconstruction.
    const FIXTURES: [(&[u8], &[u8], u8, bool, bool); 4] = [
        (
            include_bytes!("../tests/fixtures/still-420.obu"),
            include_bytes!("../tests/fixtures/still-420.avif"),
            10,
            false,
            true,
        ),
        (
            include_bytes!("../tests/fixtures/still-444.obu"),
            include_bytes!("../tests/fixtures/still-444.avif"),
            10,
            false,
            false,
        ),
        (
            include_bytes!("../tests/fixtures/still-400.obu"),
            include_bytes!("../tests/fixtures/still-400.avif"),
            10,
            true,
            true,
        ),
        (
            include_bytes!("../tests/fixtures/still-420-8bit.obu"),
            include_bytes!("../tests/fixtures/still-420-8bit.avif"),
            8,
            false,
            true,
        ),
    ];

    #[test]
    fn parses_encoder_output_and_rebuilds_the_reference_avif() {
        for (obus, avif, bit_depth, monochrome, subsampled) in FIXTURES {
            let still = parse(obus).unwrap();
            assert_eq!((still.width, still.height), (40, 24));
            assert_eq!((still.bit_depth, still.monochrome), (bit_depth, monochrome));
            assert_eq!(still.subsampling_x && still.subsampling_y, subsampled);
            assert_eq!(
                (
                    still.color_primaries,
                    still.transfer_characteristics,
                    still.matrix_coefficients,
                    still.full_range
                ),
                (1, 13, 6, true)
            );
            assert_eq!(avif_from_av1(obus).unwrap(), avif);
            assert_eq!(avif_dimensions(avif), Some((40, 24)));
        }
    }

    #[test]
    fn rejects_streams_other_than_one_sequence_header_and_one_frame() {
        let obus = FIXTURES[0].0;
        let header_len = 2 + usize::from(obus[1]);
        let (sequence, frame) = obus.split_at(header_len);
        let mut with_extension = obus.to_vec();
        with_extension[0] |= 0b100;
        let mut temporal_delimiter = vec![0x12, 0x00];
        temporal_delimiter.extend_from_slice(obus);
        let mut trailing = obus.to_vec();
        trailing.push(0);
        let mut overrun = obus.to_vec();
        overrun[header_len + 1] += 1;
        let mut not_reduced = obus.to_vec();
        not_reduced[2] &= !0b0000_1000;
        let mut empty_frame = sequence.to_vec();
        empty_frame.extend_from_slice(&[0x32, 0x00]);
        for bytes in [
            &[][..],
            sequence,
            frame,
            &[sequence, sequence].concat(),
            &with_extension,
            &temporal_delimiter,
            &trailing,
            &overrun,
            &obus[..obus.len() - 1],
            &not_reduced,
            &empty_frame,
            &[0x0A, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01],
        ] {
            assert!(
                matches!(parse(bytes), Err(Error::Malformed(_))),
                "{bytes:02x?}"
            );
            assert!(matches!(avif_from_av1(bytes), Err(Error::Malformed(_))));
        }
    }

    #[test]
    fn avif_dimensions_tolerate_missing_or_truncated_boxes() {
        let avif = FIXTURES[0].1;
        assert_eq!(avif_dimensions(&[]), None);
        assert_eq!(avif_dimensions(&avif[..100]), None);
        assert_eq!(avif_dimensions(b"\0\0\0\x08ftyp"), None);
        let mut zero_size_mdat = avif[..avif.len() - FIXTURES[0].0.len() - 8].to_vec();
        zero_size_mdat.extend_from_slice(b"\0\0\0\0mdat");
        assert_eq!(avif_dimensions(&zero_size_mdat), Some((40, 24)));
    }
}
