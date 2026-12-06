//! Zero-dependency SPAN-ch48 x4 super-resolution (P2SR v1 FP16 weights).
//!
//! Architecture: fused SPAN (Swift Parameter-free Attention Network, 48 channels,
//! 6 SPAB blocks, x4 PixelShuffle). Runs in NHWC layout with register-tiled
//! `[ky, kx, in_c, out_c]` weights so LLVM autovectorizes the 48-channel inner
//! loop directly into 12 `f32x4` SIMD operations (wasm32 SIMD128 / NEON / AVX).

use crate::{Error, Result};

const MAGIC: &[u8; 4] = b"P2SR";
const VERSION: u32 = 1;
pub(crate) const SCALE: usize = 4;
const CH: usize = 48;
const BLOCKS: usize = 6;
const MEAN: [f32; 3] = [0.4488 * 255.0, 0.4371 * 255.0, 0.4040 * 255.0];

/// Exact byte length of a valid P2SR v1 SPAN-ch48 x4 weight file.
pub(crate) const EXPECTED_WEIGHT_BYTES: usize = 16
    + (CH * 3 * 9 * 2 + CH * 4) // conv_1
    + BLOCKS * 3 * (CH * CH * 9 * 2 + CH * 4) // 6 x 3 SPAB convs
    + (CH * CH * 9 * 2 + CH * 4) // conv_2
    + (CH * (CH * 4) * 2 + CH * 4) // conv_cat (1x1)
    + (CH * CH * 9 * 2 + CH * 4); // upsampler.0

#[inline]
fn f16_to_f32(bits: u16) -> f32 {
    let sign = u32::from(bits >> 15) << 31;
    let exp = u32::from((bits >> 10) & 0x1f);
    let mant = u32::from(bits & 0x3ff);
    let out = if exp == 0 {
        if mant == 0 {
            sign
        } else {
            // Subnormal f16 -> normalized f32
            let mut m = mant;
            let mut e: i32 = -14;
            while (m & 0x400) == 0 {
                m <<= 1;
                e -= 1;
            }
            m &= 0x3ff;
            sign | (((e + 127) as u32) << 23) | (m << 13)
        }
    } else if exp == 31 {
        sign | (0xff << 23) | (mant << 13)
    } else {
        sign | ((exp + 112) << 23) | (mant << 13)
    };
    f32::from_bits(out)
}

struct Layer {
    in_c: usize,
    /// Transposed to `[ky * k + kx][in_c][out_c]` (`out_c` == CH) for SIMD accumulation.
    w: Vec<f32>,
    b: [f32; CH],
}

fn read_u32(bytes: &[u8], at: &mut usize) -> Result<u32> {
    let slice = bytes.get(*at..*at + 4).ok_or(Error::Malformed("sr header"))?;
    *at += 4;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_layer(bytes: &[u8], at: &mut usize, in_c: usize, k: usize) -> Result<Layer> {
    let kk = k * k;
    let w_elems = CH * in_c * kk;
    let w_bytes = bytes
        .get(*at..*at + w_elems * 2)
        .ok_or(Error::Malformed("sr weights"))?;
    *at += w_elems * 2;

    // Input layout in file: [oc, ic, ky*k + kx] -> transpose to [ky*k + kx, ic, oc].
    let mut w = vec![0.0f32; kk * in_c * CH];
    for oc in 0..CH {
        for ic in 0..in_c {
            for tap in 0..kk {
                let src = ((oc * in_c + ic) * kk + tap) * 2;
                let bits = u16::from_le_bytes([w_bytes[src], w_bytes[src + 1]]);
                w[(tap * in_c + ic) * CH + oc] = f16_to_f32(bits);
            }
        }
    }

    let b_bytes = bytes
        .get(*at..*at + CH * 4)
        .ok_or(Error::Malformed("sr bias"))?;
    *at += CH * 4;
    let mut b = [0.0f32; CH];
    for oc in 0..CH {
        let o = oc * 4;
        b[oc] = f32::from_le_bytes([b_bytes[o], b_bytes[o + 1], b_bytes[o + 2], b_bytes[o + 3]]);
    }
    Ok(Layer { in_c, w, b })
}

struct SpanModel {
    conv_1: Layer,
    blocks: [[Layer; 3]; BLOCKS],
    conv_2: Layer,
    conv_cat: Layer,
    upsampler: Layer,
}

impl SpanModel {
    fn parse(bytes: &[u8]) -> Result<Self> {
        if bytes.len() != EXPECTED_WEIGHT_BYTES || &bytes[0..4] != MAGIC {
            return Err(Error::Malformed("sr magic or size"));
        }
        let mut at = 4;
        let version = read_u32(bytes, &mut at)?;
        let scale = read_u32(bytes, &mut at)?;
        let channels = read_u32(bytes, &mut at)?;
        if version != VERSION || scale != SCALE as u32 || channels != CH as u32 {
            return Err(Error::Malformed("sr version or shape"));
        }
        let conv_1 = read_layer(bytes, &mut at, 3, 3)?;
        let mut blocks = Vec::with_capacity(BLOCKS);
        for _ in 0..BLOCKS {
            blocks.push([
                read_layer(bytes, &mut at, CH, 3)?,
                read_layer(bytes, &mut at, CH, 3)?,
                read_layer(bytes, &mut at, CH, 3)?,
            ]);
        }
        let conv_2 = read_layer(bytes, &mut at, CH, 3)?;
        let conv_cat = read_layer(bytes, &mut at, CH * 4, 1)?;
        let upsampler = read_layer(bytes, &mut at, CH, 3)?;
        let blocks: [[Layer; 3]; BLOCKS] = blocks
            .try_into()
            .map_err(|_| Error::Malformed("sr blocks"))?;
        Ok(Self {
            conv_1,
            blocks,
            conv_2,
            conv_cat,
            upsampler,
        })
    }
}

#[inline(always)]
fn fma_ch(acc: &mut [f32; CH], v: f32, weights: &[f32]) {
    let w: &[f32; CH] = weights[..CH].try_into().unwrap();
    for i in 0..CH {
        acc[i] += v * w[i];
    }
}

#[inline]
fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

/// 3x3 Conv2d with zero padding = 1 in NHWC layout (`in_c` -> `CH`).
fn conv3x3(inp: &[f32], width: usize, height: usize, layer: &Layer, out: &mut [f32], silu: bool) {
    let in_c = layer.in_c;
    let stride_tap = in_c * CH;
    for y in 0..height {
        for x in 0..width {
            let mut acc = layer.b;
            for ky in 0..3usize {
                let ny = y as isize + ky as isize - 1;
                if ny < 0 || ny >= height as isize {
                    continue;
                }
                let row = ny as usize * width;
                for kx in 0..3usize {
                    let nx = x as isize + kx as isize - 1;
                    if nx < 0 || nx >= width as isize {
                        continue;
                    }
                    let tap = ky * 3 + kx;
                    let pix = &inp[(row + nx as usize) * in_c..];
                    let wt = &layer.w[tap * stride_tap..];
                    for ic in 0..in_c {
                        fma_ch(&mut acc, pix[ic], &wt[ic * CH..]);
                    }
                }
            }
            let dst = &mut out[(y * width + x) * CH..(y * width + x + 1) * CH];
            if silu {
                for i in 0..CH {
                    let z = acc[i];
                    dst[i] = z * sigmoid(z);
                }
            } else {
                dst.copy_from_slice(&acc);
            }
        }
    }
}

/// 1x1 Conv2d over four concatenated CH-channel NHWC tensors (`4 * CH` -> `CH`).
fn conv1x1_cat4(
    a: &[f32],
    b: &[f32],
    c: &[f32],
    d: &[f32],
    pixels: usize,
    layer: &Layer,
    out: &mut [f32],
) {
    let sources = [a, b, c, d];
    for p in 0..pixels {
        let mut acc = layer.b;
        let off = p * CH;
        for (src_idx, src) in sources.iter().enumerate() {
            let pix = &src[off..off + CH];
            let w_base = src_idx * CH * CH;
            for ic in 0..CH {
                fma_ch(&mut acc, pix[ic], &layer.w[w_base + ic * CH..]);
            }
        }
        out[off..off + CH].copy_from_slice(&acc);
    }
}

/// Upscale an RGBA image 4x using fused SPAN-ch48 x4 (`weights` = P2SR v1 binary).
/// Returns `(width * 4) * (height * 4) * 4` RGBA bytes.
pub(crate) fn upscale_span_x4(
    rgba: &[u8],
    width: usize,
    height: usize,
    weights: &[u8],
) -> Result<Vec<u8>> {
    if width == 0 || height == 0 || rgba.len() != width * height * 4 {
        return Err(Error::InvalidArgument("sr rgba dimensions"));
    }
    let model = SpanModel::parse(weights)?;
    let pixels = width * height;

    // Input RGB NHWC: (u8 - mean * 255)
    let mut x0 = vec![0.0f32; pixels * 3];
    for p in 0..pixels {
        x0[p * 3] = f32::from(rgba[p * 4]) - MEAN[0];
        x0[p * 3 + 1] = f32::from(rgba[p * 4 + 1]) - MEAN[1];
        x0[p * 3 + 2] = f32::from(rgba[p * 4 + 2]) - MEAN[2];
    }

    let mut c1 = vec![0.0f32; pixels * CH];
    conv3x3(&x0, width, height, &model.conv_1, &mut c1, false);
    drop(x0);

    let mut cur = c1.clone();
    let mut t1 = vec![0.0f32; pixels * CH];
    let mut t2 = vec![0.0f32; pixels * CH];
    let mut t3 = vec![0.0f32; pixels * CH];
    let mut b1_out = Vec::new();
    let mut b6_c1 = Vec::new();

    for (idx, block) in model.blocks.iter().enumerate() {
        conv3x3(&cur, width, height, &block[0], &mut t1, true);
        if idx == BLOCKS - 1 {
            b6_c1 = t1.clone();
        }
        conv3x3(&t1, width, height, &block[1], &mut t2, true);
        conv3x3(&t2, width, height, &block[2], &mut t3, false);
        for i in 0..pixels * CH {
            let v = t3[i];
            cur[i] = (v + cur[i]) * (sigmoid(v) - 0.5);
        }
        if idx == 0 {
            b1_out = cur.clone();
        }
    }

    // conv_2 -> t1, conv_cat -> t2, upsampler -> t3
    conv3x3(&cur, width, height, &model.conv_2, &mut t1, false);
    conv1x1_cat4(&c1, &t1, &b1_out, &b6_c1, pixels, &model.conv_cat, &mut t2);
    conv3x3(&t2, width, height, &model.upsampler, &mut t3, false);

    // DepthToSpace (CRD, blocksize = 4): channel = rgb * 16 + dy * 4 + dx
    let out_w = width * SCALE;
    let out_h = height * SCALE;
    let mut out = vec![255u8; out_w * out_h * 4];
    for y in 0..height {
        for x in 0..width {
            let feat = &t3[(y * width + x) * CH..];
            for dy in 0..SCALE {
                let oy = y * SCALE + dy;
                for dx in 0..SCALE {
                    let ox = x * SCALE + dx;
                    let dst = (oy * out_w + ox) * 4;
                    let sub = dy * SCALE + dx;
                    out[dst] = (feat[sub].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
                    out[dst + 1] = (feat[16 + sub].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
                    out[dst + 2] = (feat[32 + sub].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
                }
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn f16_conversion_handles_normal_zero_and_subnormal() {
        assert_eq!(f16_to_f32(0x0000), 0.0);
        assert_eq!(f16_to_f32(0x3c00), 1.0);
        assert_eq!(f16_to_f32(0xbc00), -1.0);
        assert_eq!(f16_to_f32(0x3800), 0.5);
        assert!((f16_to_f32(0x0001) - 5.9604645e-8).abs() < 1e-12);
    }

    #[test]
    fn rejects_invalid_weights() {
        let rgba = [128u8; 4 * 4 * 4];
        assert!(matches!(
            upscale_span_x4(&rgba, 4, 4, b"NOPE"),
            Err(Error::Malformed(_))
        ));
    }

    #[test]
    fn runs_on_real_weights_when_present() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../encoders/sr/span_ch48_x4.f16");
        let Ok(weights) = std::fs::read(&path) else {
            return;
        };
        assert_eq!(weights.len(), EXPECTED_WEIGHT_BYTES);
        let rgba = vec![120u8; 8 * 6 * 4];
        let out = upscale_span_x4(&rgba, 8, 6, &weights).unwrap();
        assert_eq!(out.len(), 32 * 24 * 4);
        assert!(out.chunks_exact(4).all(|p| p[3] == 255));
    }
}
