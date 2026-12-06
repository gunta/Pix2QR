//! QV IMAGE format 5: a VVC still picture without its parameter sets
//! (`encoders/vvc/FORMAT5.md`). The core only checks the framing and reads the
//! size; the reader rebuilds the SPS/PPS and decodes with `p2q_vvdec.wasm`.

use crate::{Error, Result};

/// Templates 0..39 are preset x QPA x 4:0:0 x 8-bit; 40..47 are preset-4 10-bit 4:2:0
/// tuning profiles (no-ALF/SAO, chroma QP -2, MTT depth 4, exact YCgCo) x QPA.
const TEMPLATES: u8 = 48;
const HEADER_LEN: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Still {
    pub width: u32,
    pub height: u32,
    pub template: u8,
    pub gray: bool,
}

/// Validate the format-5 framing: header, template, APS lengths, a non-empty slice.
pub fn parse(data: &[u8]) -> Result<Still> {
    let Some((header, mut rest)) = data.split_first_chunk::<HEADER_LEN>() else {
        return Err(Error::Malformed("VVC still truncated"));
    };
    let template = header[0] & 63;
    if template >= TEMPLATES {
        return Err(Error::Malformed("unknown VVC template"));
    }
    for _ in 0..header[0] >> 6 {
        let (len, used) = leb128(rest).ok_or(Error::Malformed("VVC APS length"))?;
        rest = rest
            .get(used..)
            .and_then(|r| r.get(len..))
            .filter(|_| len > 0)
            .ok_or(Error::Malformed("VVC APS overruns the image"))?;
    }
    if rest.is_empty() {
        return Err(Error::Malformed("VVC slice missing"));
    }
    let dims = u32::from_be_bytes([0, header[1], header[2], header[3]]);
    Ok(Still {
        width: (dims >> 12) + 1,
        height: (dims & 4095) + 1,
        template,
        gray: template < 40 && template & 2 != 0,
    })
}

fn leb128(bytes: &[u8]) -> Option<(usize, usize)> {
    let mut value = 0usize;
    for (index, &byte) in bytes.iter().enumerate().take(4) {
        value |= usize::from(byte & 127) << (7 * index);
        if byte & 128 == 0 {
            return Some((value, index + 1));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_size_template_and_aps_framing() {
        // Template 36 (slower, QPA, 4:2:0, 10-bit), 98x142, one 3-byte APS, a 2-byte slice.
        let data = [1 << 6 | 36, 0x06, 0x10, 0x8D, 3, 0xA, 0xB, 0xC, 0xD, 0xE];
        assert_eq!(
            parse(&data).unwrap(),
            Still { width: 98, height: 142, template: 36, gray: false }
        );
        // Extended template 46 (YCgCo, 4:2:0, 10-bit) is not grayscale despite bit 1 set.
        let ycgco = [46, 0x06, 0x10, 0x8D, 0xD, 0xE];
        assert_eq!(
            parse(&ycgco).unwrap(),
            Still { width: 98, height: 142, template: 46, gray: false }
        );
    }

    #[test]
    fn rejects_bad_framing() {
        for data in [
            &[36, 0, 0][..],                     // short header
            &[48, 0, 0, 0, 1][..],               // unknown template
            &[1 << 6 | 36, 0, 0, 0, 5, 1][..],   // APS overruns
            &[1 << 6 | 36, 0, 0, 0, 1, 1][..],   // no slice
            &[36, 0, 0, 0][..],                  // empty slice
        ] {
            assert!(matches!(parse(data), Err(Error::Malformed(_))), "{data:?}");
        }
    }
}
