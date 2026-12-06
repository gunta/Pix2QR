# QV Layered SVG v2 Specification (IMAGE Format 5 + Section `0x04` Overlay v1)

Status: Lab J reference specification & working implementation (`layout-v2.mjs`, `renderer-v2.mjs`, `icons-catalog.mjs`, `fonts.mjs`), verified round-trip and rendered live in Chromium 159 and WebKit 27.2 with `p2q_vvdec.wasm`.

## 1. Overview & Motivation

Layered SVG v2 combines:
1. **QV IMAGE Format 5 (`0x03`, format byte `0x05`)**: bare VVC (H.266) intra picture without SPS/PPS parameter sets (`FORMAT5.md`), decoded in-browser via `p2q_vvdec.wasm` (~2–4 ms).
2. **QV LAYERED OVERLAY (`0x04`, version `1`)**: a backwards-structured extension of Lane E's `0x04 TEXT LAYOUT` (version `0`) that shares one 12-bit RGB palette and one optional raw DEFLATE stream across:
   - **Ink-box-fitted vector text runs** (with mixed-size splitting, 3-bit weight, vertical flag, 3-bit font class, 1-bit fit mode)
   - **Built-in vector icon stamps** (~4.5–5.6 B each: 5-bit catalog ID, center coordinates, size, palette color, 2-bit badge/halo style)
   - **Compact vector routes / arrows** (~6–16 B each: palette color, width, arrow/smooth/halo/dashed flags, quantized point list)

Putting icons and routes inside `0x04` version `1` (rather than a separate `0x05` section) saves **3 bytes of QV section framing**, **shares the 12-bit RGB color palette** across text/icons/routes, and **compresses all layers together** when DEFLATE wins.

## 2. QV Container Placement & Byte Accounting

```
offset  size  field
0       3     "QV" 0x02                         (QV v2 magic + version)
3       3     0x03, u16 LE (1 + len(img))       (IMAGE section header)
6       1     0x04 (AV1) or 0x05 (VVC Format 5) (IMAGE format byte)
7       ...   image bytes                       (bare AV1 OBU or Format 5 VVC)
...     3     0x04, u16 LE len(overlay)         (OVERLAY section header, ascending type order)
...     ...   overlay value                     (section 0x04 v0 or v1)
```

Total QV container overhead:
- Plain image: **7 bytes** (`budget - 7` image bytes: `1,185 B` at 1,192 B; `1,257 B` at 1,264 B; `2,324 B` at 2,331 B)
- Layered image: **10 bytes** (`7 + 3`, so `imageBytes + overlayBytes + 10 <= totalBudget`)

Compatibility:
- Legacy QV readers skip unknown sections (`0x04`) by length; readers that do not recognize `0x04` version `1` (`(flags & 0x03) > 0`) skip the section cleanly.
- A `0x04` v1 reader MUST support both version `0` (Lane E text-only) and version `1` (text + vector icons & routes).
- Section type `0x04` is agnostic to the underlying IMAGE format (`0x04` AV1 or `0x05` VVC Format 5).

## 3. Section `0x04` Binary Layout (v0 & v1)

```
byte 0  flags
        bits 0-1  version:
                    0 = v0 (Lane E text-only; bit 6 reserved/rejected label shapes)
                    1 = v1 (text + vector icons & routes; bit 6 = vectors present)
                    2..3 = reserved (unknown version -> skip section)
        bit 2     body is raw DEFLATE (RFC 1951); inflate via DecompressionStream('deflate-raw')
        bit 3     text strings are Shift_JIS (WHATWG "shift_jis") instead of UTF-8
        bits 4-5  coordinate precision B = 8 + value  (8..11 bits; writer default B = 9 -> 1/512)
        bit 6     (v1) vector layer present (icons and/or routes follow text runs)
        bit 7     font class (3 bits) and fit mode (1 bit) per text run present

body    bit-packed, MSB-first (inflated first if bit 2 is set):

        --- Shared Palette ---
        P - 1           4 bits if (version == 1 && bit 6) else 3 bits   (P = 1..16 or 1..8)
        P x RGB         12 bits each (R:4, G:4, B:4; channel = value * 17)

        --- Text Runs ---
        N_text          8 bits                                          (0..255 runs)
        N_text x run:
          x, y, w, h    B bits each                                     (ink box / image W, H * 2^B)
          color         ceil(log2 P) bits                               (0 bits when P = 1)
          weight        3 bits                                          (CSS 200 + 100 * value)
          vertical      1 bit                                           (writing-mode: vertical-rl)
          if bit 7:
            family      3 bits                                          (font class 0..7)
            spacing     1 bit                                           (0 = stretch, 1 = letter spacing)

        --- Vector Layer (ONLY when version == 1 && bit 6 == 1) ---
        N_icons         6 bits                                          (0..63 icons)
        N_icons x icon:
          iconId        5 bits                                          (0..31 built-in catalog ID)
          cx, cy        B bits each                                     (center / image W, H * 2^B)
          size          8 bits                                          (height = value / 512 * min(VW, VH))
          color         ceil(log2 P) bits                               (palette index)
          style         2 bits                                          (badge/halo style, table below)

        N_routes        5 bits                                          (0..31 routes)
        N_routes x route:
          color         ceil(log2 P) bits                               (palette index)
          width         4 bits                                          (stroke = (value + 1) / 256 * min(VW, VH))
          arrow         1 bit                                           (1 = triangular arrowhead at end)
          smooth        1 bit                                           (1 = Catmull-Rom cubic Bezier, 0 = polyline)
          halo          1 bit                                           (1 = white casing stroke behind route)
          dashed        1 bit                                           (1 = dashed stroke pattern)
          nPts - 2      4 bits                                          (2..17 control points)
          nPts x point:
            px, py      B bits each                                     (point / image W, H * 2^B)

        --- Alignment & Strings ---
        pad             0..7 zero bits to next byte boundary
        strings         if N_text > 0: N_text strings separated by LF (0x0A), no trailing LF
```

### Bit Cost Summary (at `B = 9`, `P <= 8` so `cb = 3`)
- **Text run**: `4*9 + 3 + 3 + 1 + 4 = 47 bits` (**5.9 B**) + string bytes (+ 1 B LF)
- **Icon stamp**: `5 + 9 + 9 + 8 + 3 + 2 = 36 bits` (**4.5 B**)
- **Route**: `3 + 4 + 4 + 4 + 18*nPts` bits = **6.4 B** (2-pt straight arrow), **10.9 B** (4-pt curved arrow), **13.1 B** (5-pt exit path)
- **Vector layer header overhead**: `1 bit` (palette count 3->4 bits) + `6 bits` (`N_icons`) + `5 bits` (`N_routes`) = **1.5 B** total!

## 4. Icon Styles (2 bits)

| `style` | Name | Rendering | Typical Use |
|---:|---|---|---|
| `0` | `BARE` | Transparent background; icon tinted with `color` (`currentColor`) | Medical card icons, floor-plan pictograms, shelter & tsunami symbols |
| `1` | `HALO` | Crisp white casing stroke (`stroke-width: 2.8` in 24×24 units) behind bare icon | Map markers over textured streets (`hotel-card` star) |
| `2` | `WHITE_BADGE` | White rounded-square badge (`rx = 0.18*sz`, `#181818` border `max(1.2, 0.048*sz)`) + colored icon (`pad = 0.11*sz`). For `restroom` (ID 1), switches to dual-tone blue/red figures. | Map legend & POI badges (`hanabi-map`, `evacuation` header) |
| `3` | `COLOR_BADGE` | Solid rounded-square badge filled with `color` (`rx = 0.22*sz`) + white icon (`pad = 0.14*sz`) | Call-to-action buttons (`medical-card` emergency phone) |

## 5. Built-in 32-Icon `<symbol>` Catalog (`icons-catalog.mjs`)

All symbols live in the viewer bundle on a `0 0 24 24` viewBox (< 4 KB raw, < 1.5 KB gzipped) and cost **0 bytes** in the QR code:

| ID | Name | ID | Name | ID | Name | ID | Name |
|---:|---|---:|---|---:|---|---:|---|
| 0 | `first_aid` | 8 | `phone` | 16 | `arrow_left` | 24 | `bus` |
| 1 | `restroom` | 9 | `blood_drop` | 17 | `arrow_up` | 25 | `hospital` |
| 2 | `lost_child` | 10 | `allergy_peanut` | 18 | `arrow_down` | 26 | `wheelchair` |
| 3 | `running_exit` | 11 | `pill` | 19 | `info` | 27 | `wifi` |
| 4 | `shelter` | 12 | `cafe` | 20 | `warning` | 28 | `water` |
| 5 | `tsunami` | 13 | `stairs` | 21 | `prohibited` | 29 | `fire` |
| 6 | `map_pin` | 14 | `elevator` | 22 | `parking` | 30 | `flag` |
| 7 | `star` | 15 | `arrow_right` | 23 | `train` | 31 | `cross_x` |

## 6. Route Geometry & Rendering (`renderer-v2.mjs`)

1. **Coordinate space**: `<svg viewBox="0 0 VW VH">` with `max(VW, VH) = 1024`, preserving aspect ratio of the decoded raster. `shortSide = min(VW, VH)`.
2. **Z-order** (bottom to top):
   1. `<image>` raster background (`preserveAspectRatio="none"`)
   2. Vector **routes** (`<g>` per route: white halo pass first if `halo=1`, then colored stroke + arrowhead)
   3. Vector **icon stamps** (`<defs><symbol>` + `<use>`, 0 CSS-variable shadow-DOM dependencies so Chromium and WebKit match pixel-for-pixel)
   4. Ink-box-fitted **`<text>` runs** (topmost, never occluded by routes or icons)
3. **Smooth curves**: When `smooth=1` and `nPts >= 3`, convert points `P_0..P_{n-1}` into cubic Beziers using Catmull-Rom tangents (`tension = 1/6`):
   - `C1_i = P_i + (P_{i+1} - P_{i-1}) / 6`
   - `C2_i = P_{i+1} - (P_{i+2} - P_i) / 6`
   (clamping out-of-range indices to `0` and `n-1`).
4. **Arrowheads**: Oriented along the final chord `dir = normalize(P_{n-1} - P_{n-2})`. Triangle length = `2.15 * sw`, half-width = `1.38 * sw`. The stroke path endpoint is trimmed back by `min(1.45 * sw, 0.75 * lastSegLen)` along `dir` so round linecaps never poke past the sharp tip. When `halo=1`, a white casing path (`1.75 * sw`) and white-stroked arrowhead (`0.72 * sw`) render underneath.

## 7. Authoring & SDK Integration Notes

- **Mixed-size run splitting**: During text extraction (`extract-v2.py`), horizontal space-separated runs whose whitespace-separated glyph ink heights differ by `>= 1.20x` are automatically split into separate runs (e.g. `"血液型 A"` -> `"血液型"` [80 px] + `"A"` [102 px], ratio `1.27x`).
- **Inpainting**: Text, flat-background icons (filled with border/background median), and map routes/markers (color+halo mask -> Telea radius 7) are removed from the raster before VVC Format 5 `p0k3` encoding so VVC spends zero bits on duplicated sharp geometry.
- **Wiring into `sdk/` and `web/app/`**:
  - `sdk/`: Import `layout-v2.mjs` (`pack`, `parse`, `packQV`, `SECTION_OVERLAY`), pass `overlay` bytes into `encode()` so `imageBudget = maxBytes - 10 - overlay.length`, and emit `packQV(image.format, image.bytes, overlay)`.
  - `web/app/`: Import `renderer-v2.mjs` + `icons-catalog.mjs` + `fonts.mjs` into the reader view; decode Format 5 via the existing `p2q_vvdec.wasm` loader and mount the returned `<svg>` directly (11–18 ms end-to-end in Chromium and WebKit).
