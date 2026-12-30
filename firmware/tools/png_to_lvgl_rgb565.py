#!/usr/bin/env python3
"""Convert a PNG into a fixed-size LVGL v9 RGB565 C image asset."""

from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("symbol")
    parser.add_argument("--size", type=int, default=200)
    parser.add_argument("--content-size", type=int, default=176)
    return parser.parse_args()


def rgb565_bytes(image: Image.Image) -> bytes:
    output = bytearray()
    for red, green, blue in image.convert("RGB").get_flattened_data():
        value = ((red >> 3) << 11) | ((green >> 2) << 5) | (blue >> 3)
        output.extend((value & 0xFF, value >> 8))
    return bytes(output)


def format_bytes(data: bytes) -> str:
    rows = []
    for offset in range(0, len(data), 20):
        values = ", ".join(f"0x{value:02x}" for value in data[offset : offset + 20])
        rows.append(f"    {values},")
    return "\n".join(rows)


def main() -> None:
    args = parse_args()
    source = Image.open(args.input).convert("RGBA")
    bbox = source.getbbox()
    if bbox is None:
        raise ValueError("source image is fully transparent")

    content = source.crop(bbox)
    content.thumbnail((args.content_size, args.content_size), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (args.size, args.size), (0, 0, 0, 255))
    position = ((args.size - content.width) // 2, (args.size - content.height) // 2)
    canvas.alpha_composite(content, position)

    data = rgb565_bytes(canvas)
    attribute = args.symbol.upper()
    body = f"""#include <lvgl.h>

#ifndef LV_ATTRIBUTE_IMAGE_{attribute}
#define LV_ATTRIBUTE_IMAGE_{attribute}
#endif

const LV_ATTRIBUTE_MEM_ALIGN LV_ATTRIBUTE_LARGE_CONST LV_ATTRIBUTE_IMAGE_{attribute} uint8_t {args.symbol}_map[] = {{
{format_bytes(data)}
}};

const lv_image_dsc_t {args.symbol} = {{
    .header.cf    = LV_COLOR_FORMAT_RGB565,
    .header.magic = LV_IMAGE_HEADER_MAGIC,
    .header.w     = {args.size},
    .header.h     = {args.size},
    .data_size    = {len(data)},
    .data         = {args.symbol}_map,
}};
"""
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(body, encoding="utf-8")


if __name__ == "__main__":
    main()
