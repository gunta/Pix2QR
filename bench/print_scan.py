"""Simulated print-and-scan robustness for Pix2QR QR codes.

Real-world reading of a printed photo QR depends on the thermal printer and the
phone camera, which this machine does not have. This script approximates both:

1. Print: the QR is drawn at the printer's dots per module (M02S 300 dpi: 3,
   T02 203 dpi: 2) with thermal artifacts: horizontal dot gain, missing dots
   and light streaks from a worn head.
2. Photograph: the print is projected with a perspective tilt to a target
   number of camera pixels per module, then defocus blur, uneven lighting,
   sensor noise and JPEG compression are applied.
3. Read: zxing-cpp (the same C++ library the app runs as wasm) must return the
   exact payload bytes or text.

Usage: python bench/print_scan.py <out.json> <qr.png ...>
Needs: pip install opencv-python-headless numpy zxing-cpp
"""

import itertools
import json
import sys

import cv2
import numpy as np
import zxingcpp

PRINTERS = {"M02S 300dpi": 3, "T02 203dpi": 2}
CAMERA_PPM = [1.5, 2.0, 2.5, 3.0, 4.0]  # camera pixels per QR module
TILTS = [0, 15, 30]  # degrees, rotation about the horizontal axis
DEFOCUS = [0.5, 1.0]  # Gaussian sigma in camera pixels
SEEDS = range(4)


def modules_of(path):
    """Recover the module grid (1 = dark) from a clean, integer-scaled QR PNG."""
    gray = cv2.imread(path, cv2.IMREAD_GRAYSCALE)
    clean = zxingcpp.read_barcodes(gray)
    if not clean:
        raise SystemExit(f"{path}: the clean image does not read")
    dark = gray < 128
    rows = np.where(dark.any(axis=1))[0]
    cols = np.where(dark.any(axis=0))[0]
    top, left = rows[0], cols[0]
    # The top-left finder pattern starts with 7 dark modules.
    run = 0
    while dark[top, left + run]:
        run += 1
    scale = run // 7
    size = (rows[-1] - top + 1) // scale
    grid = dark[top:top + size * scale:scale, left:left + size * scale:scale]
    return grid.astype(np.uint8), clean[0]


def print_sim(grid, dots, rng):
    quiet = 4
    padded = np.pad(grid, quiet)
    ink = np.kron(padded, np.ones((dots, dots), np.uint8))
    # Thermal heads bleed along the print line.
    if rng.random() < 0.6:
        ink = cv2.dilate(ink, np.ones((1, 2), np.uint8))
    ink[rng.random(ink.shape) < 0.02] = 0  # missing dots
    for _ in range(rng.integers(0, 3)):  # light streaks along the feed direction
        col = rng.integers(0, ink.shape[1])
        ink[:, col:col + 1] = (ink[:, col:col + 1] * (rng.random() < 0.5)).astype(np.uint8)
    return (232 - ink.astype(np.float32) * 200).astype(np.uint8)


def camera_sim(printed, dots, ppm, tilt, sigma, rng):
    h, w = printed.shape
    k = ppm / dots
    out_w, out_h = int(w * k * 1.6), int(h * k * 1.6)
    src = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    # Tilting about the horizontal axis shortens the far edge.
    t = np.radians(tilt)
    shrink = 1 - 0.35 * np.sin(t)
    cx, cy = out_w / 2, out_h / 2
    half_w, half_h = w * k / 2, h * k * np.cos(t) / 2
    jitter = rng.normal(0, 0.01 * w * k, (4, 2))
    dst = np.float32([
        [cx - half_w * shrink, cy - half_h], [cx + half_w * shrink, cy - half_h],
        [cx + half_w, cy + half_h], [cx - half_w, cy + half_h],
    ]) + jitter.astype(np.float32)
    homography = cv2.getPerspectiveTransform(src, dst)
    paper = np.full((h, w), 232, np.uint8)
    photo = cv2.warpPerspective(printed, homography, (out_w, out_h), flags=cv2.INTER_AREA,
                                borderMode=cv2.BORDER_CONSTANT, borderValue=232)
    del paper
    photo = cv2.GaussianBlur(photo.astype(np.float32), (0, 0), sigma)
    gradient = np.linspace(rng.uniform(0.6, 0.85), 1.0, out_w, dtype=np.float32)[None, :]
    photo = photo * gradient + rng.normal(0, 4, photo.shape)
    photo = np.clip(photo, 0, 255).astype(np.uint8)
    ok, jpeg = cv2.imencode(".jpg", photo, [cv2.IMWRITE_JPEG_QUALITY, 80])
    return cv2.imdecode(jpeg, cv2.IMREAD_GRAYSCALE)


def same(result, expected):
    return result.bytes == expected.bytes


def main():
    out, *paths = sys.argv[1:]
    report = []
    for path in paths:
        grid, expected = modules_of(path)
        version = (grid.shape[0] - 17) // 4
        for printer, dots in PRINTERS.items():
            for ppm in CAMERA_PPM:
                trials = ok = 0
                by_tilt = {tilt: 0 for tilt in TILTS}
                for tilt, sigma, seed in itertools.product(TILTS, DEFOCUS, SEEDS):
                    rng = np.random.default_rng(seed * 1000 + int(ppm * 10) + tilt)
                    photo = camera_sim(print_sim(grid, dots, rng), dots, ppm, tilt, sigma, rng)
                    trials += 1
                    read = any(same(r, expected) for r in zxingcpp.read_barcodes(photo))
                    ok += read
                    by_tilt[tilt] += read
                row = {"qr": path, "version": version, "printer": printer, "ppm": ppm,
                       "read": ok, "trials": trials, "readByTilt": by_tilt}
                report.append(row)
                print(json.dumps(row), flush=True)
    with open(out, "w") as f:
        json.dump(report, f, indent=2)


if __name__ == "__main__":
    main()
