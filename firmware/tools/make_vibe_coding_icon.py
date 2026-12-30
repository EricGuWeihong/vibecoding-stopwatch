#!/usr/bin/env python3
"""Draws the VibeCoding launcher icon as an LVGL v9 RGB565 C asset.

The icon is generated rather than sourced, so the shared look of the launcher -
black ground, coloured bloom, frosted rounded tile, bold white glyph - stays a
set of parameters instead of a binary nobody can adjust. It also sidesteps the
PNG toolchain: `png_to_lvgl_rgb565.py` needs Pillow, which this machine has not
got, and the output here is byte-identical in shape to what that script emits.

    python3 firmware/tools/make_vibe_coding_icon.py \
        firmware/vibecoding-stopwatch/main/assets/images/icon_vibe_coding.c

Pass --png to also write a preview next to the output.
"""

from __future__ import annotations

import argparse
import math
import struct
import zlib
from pathlib import Path

SIZE = 200
SYMBOL = "icon_vibe_coding"
# Violet: the launcher already spends green on Stopwatch, pink on FFT and cyan
# on Settings, and the glyph has to stay legible against the tile beneath it.
ACCENT = (0x7C, 0x5C, 0xFF)
TILE_HALF = 60.0
TILE_RADIUS = 27.0


def clamp(value: float, low: float = 0.0, high: float = 1.0) -> float:
    return low if value < low else high if value > high else value


def smoothstep(edge0: float, edge1: float, x: float) -> float:
    t = clamp((x - edge0) / (edge1 - edge0))
    return t * t * (3.0 - 2.0 * t)


def sd_round_rect(px: float, py: float, half_w: float, half_h: float, radius: float) -> float:
    qx = abs(px) - (half_w - radius)
    qy = abs(py) - (half_h - radius)
    return math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - radius


def sd_segment(px: float, py: float, ax: float, ay: float,
               bx: float, by: float, radius: float) -> float:
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    t = clamp((wx * vx + wy * vy) / (vx * vx + vy * vy))
    return math.hypot(wx - vx * t, wy - vy * t) - radius


def glyph(px: float, py: float) -> float:
    """A shell prompt: the chevron of `>` over a cursor underscore."""
    distance = sd_segment(px, py, -26.0, -22.0, -4.0, 0.0, 6.5)
    distance = min(distance, sd_segment(px, py, -4.0, 0.0, -26.0, 22.0, 6.5))
    return min(distance, sd_round_rect(px - 16.0, py - 24.0, 17.0, 5.5, 5.5))


def render() -> bytes:
    pixels = bytearray()
    for row in range(SIZE):
        for column in range(SIZE):
            x = column - (SIZE - 1) / 2.0
            y = row - (SIZE - 1) / 2.0

            # Bloom, strongest around the tile and gone by the border.
            bloom = math.exp(-((math.hypot(x, y) / 74.0) ** 2.2)) * 0.85
            red = ACCENT[0] / 255.0 * bloom
            green = ACCENT[1] / 255.0 * bloom
            blue = ACCENT[2] / 255.0 * bloom

            tile = sd_round_rect(x, y, TILE_HALF, TILE_HALF, TILE_RADIUS)
            inside = 1.0 - smoothstep(-1.2, 1.2, tile)
            if inside > 0.0:
                # Frosted fill: lit from above, deepening towards the bottom.
                t = clamp((y + TILE_HALF) / (TILE_HALF * 2.0))
                fill = tuple(top + (bottom - top) * t for top, bottom
                             in zip((0.86, 0.82, 1.00), (0.36, 0.28, 0.72)))
                red = red * (1 - inside) + fill[0] * inside
                green = green * (1 - inside) + fill[1] * inside
                blue = blue * (1 - inside) + fill[2] * inside
                rim = (1.0 - smoothstep(0.0, 3.2, abs(tile))) \
                    * (1.0 - smoothstep(-1.0, 1.0, tile)) * 0.55
                red, green, blue = clamp(red + rim), clamp(green + rim), clamp(blue + rim)

            mark = 1.0 - smoothstep(-1.0, 1.0, glyph(x, y))
            if mark > 0.0:
                red = red * (1 - mark) + 0.99 * mark
                green = green * (1 - mark) + 0.98 * mark
                blue = blue * (1 - mark) + 1.00 * mark

            pixels += bytes((int(clamp(red) * 255 + 0.5),
                             int(clamp(green) * 255 + 0.5),
                             int(clamp(blue) * 255 + 0.5)))
    return bytes(pixels)


def write_png(rgb: bytes, path: Path) -> None:
    raw = b"".join(b"\x00" + rgb[y * SIZE * 3:(y + 1) * SIZE * 3] for y in range(SIZE))

    def chunk(kind: bytes, body: bytes) -> bytes:
        return (struct.pack(">I", len(body)) + kind + body
                + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF))

    path.write_bytes(b"\x89PNG\r\n\x1a\n"
                     + chunk(b"IHDR", struct.pack(">IIBBBBB", SIZE, SIZE, 8, 2, 0, 0, 0))
                     + chunk(b"IDAT", zlib.compress(raw, 9))
                     + chunk(b"IEND", b""))


def write_c(rgb: bytes, path: Path) -> None:
    data = bytearray()
    for index in range(SIZE * SIZE):
        red, green, blue = rgb[index * 3], rgb[index * 3 + 1], rgb[index * 3 + 2]
        value = ((red >> 3) << 11) | ((green >> 2) << 5) | (blue >> 3)
        data += bytes((value & 0xFF, value >> 8))
    rows = "\n".join("    " + ", ".join(f"0x{v:02x}" for v in data[offset:offset + 20]) + ","
                     for offset in range(0, len(data), 20))
    path.write_text(f"""#include <lvgl.h>

#ifndef LV_ATTRIBUTE_IMAGE_{SYMBOL.upper()}
#define LV_ATTRIBUTE_IMAGE_{SYMBOL.upper()}
#endif

const LV_ATTRIBUTE_MEM_ALIGN LV_ATTRIBUTE_LARGE_CONST LV_ATTRIBUTE_IMAGE_{SYMBOL.upper()} uint8_t {SYMBOL}_map[] = {{
{rows}
}};

const lv_image_dsc_t {SYMBOL} = {{
    .header.cf    = LV_COLOR_FORMAT_RGB565,
    .header.magic = LV_IMAGE_HEADER_MAGIC,
    .header.w     = {SIZE},
    .header.h     = {SIZE},
    .data_size    = {len(data)},
    .data         = {SYMBOL}_map,
}};
""", encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--png", type=Path, default=None)
    args = parser.parse_args()
    rgb = render()
    write_c(rgb, args.output)
    if args.png is not None:
        write_png(rgb, args.png)
    print(f"wrote {args.output} ({SIZE}x{SIZE})")


if __name__ == "__main__":
    main()
