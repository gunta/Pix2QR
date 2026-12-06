# QV IMAGE format 5: VVC still picture without parameter sets (draft)

Status: draft, 2026-12-03. Reference implementation: `p2q_vvc_fmt.c` (pack, rebuild,
unpack), `p2q_vvc.c` (encoder, VVenC 5f597cc), `p2q_vvdec.c` (reader, VVdeC ee4f539).

Format 5 is an IMAGE section value (QV v2, section type 0x03), like format 4 (bare AV1). It
carries one VVC (H.266) intra picture. The SPS and PPS are left out: they depend only on the
encoder configuration and the picture size, so the reader rebuilds them from a small table
(the *templates*) and the size stored here. A reader turns the value back into an ordinary
Annex-B access unit that any conforming VVC decoder accepts.

## Layout

```
offset  size  field
0       1     aps_count (bits 7..6, 0..3) | template (bits 5..0, 0..63)
1       3     (width - 1) << 12 | (height - 1), big-endian; width, height 1..4096
4       ...   aps_count times: LEB128 length L, then L bytes of APS RBSP
...     ...   slice RBSP, to the end of the value
```

- **RBSP** here means a NAL unit's payload with its 2-byte NAL unit header removed and its
  emulation-prevention bytes (`0x03` after `00 00`) removed.
- Every APS is a `PREFIX_APS_NUT` (17) NAL unit with `nuh_layer_id` 0 and `TemporalId` 0, in
  the order the encoder wrote them. VVenC writes one ALF APS per picture (about 20 bytes).
- The slice is the picture's single slice (picture header in the slice header). Trailing
  `cabac_zero_words` are not stored: the slice RBSP ends at the byte that holds
  `rbsp_stop_one_bit`. Its NAL unit type comes from the template (IDR_N_LP, 8, for every
  template so far).
- Against a raw Annex-B stream, format 5 drops the SPS and PPS (50 to 68 bytes with their NAL
  headers and start codes), every other start code, NAL unit header and emulation-prevention
  byte, and adds 4 header bytes and one LEB128 length per APS. Measured: 72 bytes less than
  raw (median of 63 streams, range 66 to 74).

## Templates

`template = preset * 8 + qpa * 4 + gray * 2 + eight_bit`, for presets 0..4 (VVenC faster, fast,
medium, slow, slower). Templates `40..47` are preset-4 10-bit 4:2:0 tuning profiles (Lab H, 2026-12-06):
- `40, 41`: `--ALF 0 --CCALF 0 --SAO 0` (`qpa = 0, 1`) — drops the ~20 B ALF APS
- `42, 43`: `--CbQpOffset -2 --CrQpOffset -2` (`qpa = 0, 1`)
- `44, 45`: `--MaxMTTDepthI 4` (`qpa = 0, 1`)
- `46, 47`: exact 10-bit integer YCgCo matrix (`qpa = 0, 1`; `Y = R + 2G + B`, `Cg = 512 - R + 2G - B`, `Co = 512 + 2R - 2B`)

Ids `48..63` are unassigned. Every template is the configuration codec
lab B measured, with three changes (see "Encoder configuration"): a fixed level (one header
byte), one thread (other encoder decisions, no measurable effect) and the preset applied
before the other flags (no effect on lab B's flags):

| field | values |
| --- | --- |
| preset | 0 faster, 1 fast, 2 medium, 3 slow, 4 slower |
| qpa | 0: `--PerceptQPA 0`; 1: `--PerceptQPA 1` |
| gray | 0: 4:2:0; 1: 4:0:0 |
| eight_bit | 0: 10-bit; 1: 8-bit |

Each template stores the SPS RBSP and the PPS RBSP VVenC wrote for a 64x64 picture (so no
conformance window), and the slice NAL unit type. 40 templates share 20 distinct SPS (presets
change CTU size and tool flags) and 8 distinct PPS (QPA turns on `cu_qp_delta`): 789 bytes in
all (`p2q_vvc_templates.h`). All SPS use profile 65 (Main 10 Still Picture), level 6.3
(`general_level_idc` 105), one sublayer, no GCI, no sub-profiles.

### Rebuilding the SPS and PPS

The reader needs only the size fields. With `w`, `h` from the header:

1. 4:2:0 codes even sides: `cw = gray ? w : (w + 1) & ~1`, `ch` likewise. An odd side gets one
   replicated row or column that the reader crops after decoding.
2. Coded size, a multiple of 8 (VVC's minimum for `MinCbSizeY` 4):
   `pw = ceil(cw / 8) * 8`, `ph = ceil(ch / 8) * 8`.
3. Conformance window, in chroma units (`SubWidthC` = 2 for 4:2:0, 1 for 4:0:0):
   `right = (pw - cw) / SubWidthC`, `bottom = (ph - ch) / SubHeightC`, left = top = 0.
4. **SPS:** parse the template SPS up to `sps_pic_width_max_in_luma_samples` (the fields
   before it: ids, `sps_max_sublayers_minus1`, `sps_chroma_format_idc`,
   `sps_log2_ctu_size_minus5`, `profile_tier_level()`, `sps_gdr_enabled_flag`,
   `sps_ref_pic_resampling_enabled_flag` [+ `sps_res_change_in_clvs_allowed_flag`]). Copy those
   bits; write `ue(pw)`, `ue(ph)`, `sps_conformance_window_flag` = (right || bottom) and, when
   set, `ue(0) ue(right) ue(0) ue(bottom)`; then copy the template's bits from after its own
   conformance-window fields up to (not including) its `rbsp_stop_one_bit`; then write
   `rbsp_trailing_bits()`.
5. **PPS:** the same after `pps_pic_parameter_set_id` u(6), `pps_seq_parameter_set_id` u(4),
   `pps_mixed_nalu_types_in_pic_flag` u(1): write `ue(pw)`, `ue(ph)` and
   `pps_conformance_window_flag` = 0 (the window is inferred from the SPS when the sizes
   match), then copy the rest of the template.
6. NAL unit headers: `00 79` (SPS), `00 81` (PPS), `00 89` (prefix APS), `00 41` (IDR_N_LP slice):
   forbidden bit 0, layer 0, `nuh_temporal_id_plus1` 1.
7. Emulation prevention: insert `0x03` before any byte `<= 0x03` that follows two zero bytes,
   and after a final zero byte (H.266 7.4.2).
8. Access unit: `00 00 00 01` + SPS, PPS, each APS, the slice.

The encoder rebuilds the SPS and PPS this way for every picture it writes and compares them
byte for byte with VVenC's own; on any difference it returns an error instead of a stream.
So a format-5 value always rebuilds to the encoder's exact stream (checked on every encode of
the search below; see the lane G report).

## Colour

Samples are BT.601 full-range YCbCr of sRGB, the same as format 4 (`encoders/av1/p2q_av1.c`).
The format fixes the conversion back to RGB, because no VUI is stored:

- `Y' = Y * 255 / max`, `Cb' = (Cb - mid) * 255 / max` (integers, 16 fractional bits, as
  `p2q_av1.c`), `R = Y' + 1.402 Cr'`, `G = Y' - 0.344136 Cb' - 0.714136 Cr'`,
  `B = Y' + 1.772 Cb'` with the exact integer coefficients of `p2q_yuv.h`.
- 4:2:0 chroma is upsampled bilinearly with centred sample positions (the encoder downsamples
  with a 2x2 box filter). This is what `p2q_av1.c` does for its reconstruction.
- Output is the top-left `w x h` of the decoded picture.

The encoder's reconstruction, converted this way, equals the reader's output byte for byte
(checked natively and in wasm, Node, Chromium and WebKit; see the lane G report).

## Encoder configuration (templates 0..39)

VVenC 5f597cc through `vvenc_init_preset(preset)` and then `vvenc_set_param_list` with
vvencFFapp's own flags:

```
-s WxH --fps 1 -f 1 --InputBitDepth B --InternalBitDepth B --ChromaFormatIDC 420|400
--IntraPeriod 1 --QP Q --PerceptQPA 0|1 --IBC 1 --TransformSkip 1 --BDPCM 1
--Level 6.3 --Threads 0 -v 0
```

- Against lab B's command line: `--Level 6.3` replaces the size-dependent auto level (only
  `general_level_idc` changes), and `--Threads 0` replaces `--Threads 1` (a browser worker has
  one thread).
- With `--Threads 0`, VVenC also changes four encoder decisions (WPP bit equality, adaptive
  max BT, CABAC init, SAO early termination). The lab option `P2Q_THREADED` restores
  `--Threads 1`'s choices; with it the wrapper's raw bytes equal lab B's
  `vvencFFapp --Threads 1` exactly. It also clears `pps_cabac_init_present_flag`, so it would
  need its own templates. Over 54 paired encodes (6 images x 3 sizes x 3 QPs, preset slower)
  the two modes differ by -0.03% in bytes and 0.01 in mean SSIMULACRA2, so templates 0..39
  are `--Threads 0` only and `P2Q_THREADED` stays a lab check (raw output only).
- `--QP` takes quarter steps. Without QPA a fractional QP rounds up for the one picture, so
  the search uses whole QPs there.

## Reader cost

No browser decodes VVC. The reader ships `p2q_vvdec.wasm` (VVdeC, one thread, standalone, no
JS glue); sizes and timings are in the lane G report.

## Versioning

The templates are part of the format. A different VVenC that writes other SPS or PPS bits
for the same settings fails the encoder's self-check and must get new template ids (40..63),
never a changed table. Readers that do not know a template id reject the value.
