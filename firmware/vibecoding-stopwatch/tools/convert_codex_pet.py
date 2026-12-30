#!/usr/bin/env python3
"""Convert the selected Codex v2 pet's idle cell to an LVGL RGB565 asset."""

from pathlib import Path
import argparse

from PIL import Image


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("spritesheet", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()

    atlas = Image.open(args.spritesheet).convert("RGBA")
    if atlas.size != (1536, 2288):
        raise SystemExit(f"expected Codex v2 1536x2288 atlas, got {atlas.size}")
    idle = atlas.crop((0, 0, 192, 208)).resize((200, 217), Image.Resampling.LANCZOS)
    background = Image.new("RGBA", idle.size, (0, 0, 0, 255))
    pixels = Image.alpha_composite(background, idle).convert("RGB")

    encoded = bytearray()
    for red, green, blue in pixels.get_flattened_data():
        value = ((red & 0xF8) << 8) | ((green & 0xFC) << 3) | (blue >> 3)
        encoded.extend((value & 0xFF, value >> 8))

    lines = []
    for offset in range(0, len(encoded), 20):
        lines.append("    " + ", ".join(f"0x{byte:02x}" for byte in encoded[offset:offset + 20]) + ",")
    source = f'''#include <lvgl.h>

#ifndef LV_ATTRIBUTE_IMAGE_PET_CODEX_REDPANDA
#define LV_ATTRIBUTE_IMAGE_PET_CODEX_REDPANDA
#endif

const LV_ATTRIBUTE_MEM_ALIGN LV_ATTRIBUTE_LARGE_CONST LV_ATTRIBUTE_IMAGE_PET_CODEX_REDPANDA uint8_t pet_codex_redpanda_map[] = {{
{chr(10).join(lines)}
}};

const lv_image_dsc_t pet_codex_redpanda = {{
    .header.cf    = LV_COLOR_FORMAT_RGB565,
    .header.magic = LV_IMAGE_HEADER_MAGIC,
    .header.w     = 200,
    .header.h     = 217,
    .data_size    = {len(encoded)},
    .data         = pet_codex_redpanda_map,
}};
'''
    args.output.write_text(source, encoding="utf-8")


if __name__ == "__main__":
    main()
