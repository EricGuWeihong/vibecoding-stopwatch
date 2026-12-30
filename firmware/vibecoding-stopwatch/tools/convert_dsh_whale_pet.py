#!/usr/bin/env python3
"""Convert dsh-pet whale-girl clips (VP9-alpha webm) into the Watch's GIF pet asset.

Source: https://github.com/PC2005-cloud/dsh-pet (npm `dsh-pet`, assets/webm/).
Character: community DeepSeek "大肥鱼" (鲸鱼娘), not an official DeepSeek mascot;
prototype "溟月" by Bilibili @上善无形, DeepSeek maid design by Bilibili @ZipZipPipe.
Character licence: CC BY-NC-SA 4.0. The generated asset inherits it: keep the
attribution, non-commercial use only, share derivatives under the same licence.

The output follows the existing pets (see pet_codex_redpanda.c): a 100x140 canvas,
the character scaled into the union bounding box of every selected frame (a
per-frame box makes it jitter), composited on opaque black, one shared palette
with pure black pinned to index 0 (the GIF background colour), disposal 1,
stored as a raw GIF stream that lv_gif decodes at runtime.

The source art is a muted navy that reads grey on the Watch next to the Codex
pet, so the character is colour graded (saturation, shadow lift, contrast,
light sharpening) after downscaling and before palette quantisation.
"""

from __future__ import annotations

import argparse
import math
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageEnhance, ImageFilter

CANVAS = (100, 140)
TOP_MARGIN = 9
MAX_HEIGHT = 118
MAX_WIDTH = 98
ALPHA_FLOOR = 16


def parse_sequence(spec: str, default_ms: int) -> list[tuple[int, int]]:
    """'0,4,8@140,...' -> [(source frame, milliseconds)]; ranges as 'a-b/step'."""
    sequence: list[tuple[int, int]] = []
    for item in spec.split(","):
        item = item.strip()
        if not item:
            continue
        frames, _, milliseconds = item.partition("@")
        duration = int(milliseconds) if milliseconds else default_ms
        if "-" in frames:
            span, _, step = frames.partition("/")
            start, _, end = span.partition("-")
            stride = int(step) if step else 1
            first, last = int(start), int(end)
            indices = range(first, last + (1 if last >= first else -1), stride if last >= first else -stride)
            sequence.extend((index, duration) for index in indices)
        else:
            sequence.append((int(frames), duration))
    if not sequence:
        raise SystemExit("empty frame sequence")
    return sequence


def decode(ffmpeg: Path, webm: Path, out_dir: Path) -> list[Image.Image]:
    # libvpx-vp9 is required: the native vp9 decoder drops the alpha plane.
    out_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run([str(ffmpeg), "-v", "error", "-c:v", "libvpx-vp9", "-i", str(webm),
                    "-pix_fmt", "rgba", str(out_dir / "f%04d.png")], check=True)
    return [Image.open(path).convert("RGBA") for path in sorted(out_dir.glob("f*.png"))]


def union_box(frames: list[Image.Image]) -> tuple[int, int, int, int]:
    box: list[int] | None = None
    for frame in frames:
        alpha = frame.getchannel("A").point(lambda value: 255 if value > ALPHA_FLOOR else 0)
        bbox = alpha.getbbox()
        if bbox is None:
            continue
        box = list(bbox) if box is None else [min(box[0], bbox[0]), min(box[1], bbox[1]),
                                              max(box[2], bbox[2]), max(box[3], bbox[3])]
    if box is None:
        raise SystemExit("clip has no visible pixels")
    return tuple(box)  # type: ignore[return-value]


def grade(character: Image.Image, saturation: float, gamma: float, contrast: float,
          brightness: float, sharpen: int) -> Image.Image:
    alpha = character.getchannel("A")
    rgb = character.convert("RGB")
    if gamma != 1.0:
        table = [round(255 * (value / 255) ** (1 / gamma)) for value in range(256)]
        rgb = rgb.point(table * 3)
    if saturation != 1.0:
        rgb = ImageEnhance.Color(rgb).enhance(saturation)
    if contrast != 1.0:
        rgb = ImageEnhance.Contrast(rgb).enhance(contrast)
    if brightness != 1.0:
        rgb = ImageEnhance.Brightness(rgb).enhance(brightness)
    if sharpen > 0:
        rgb = rgb.filter(ImageFilter.UnsharpMask(radius=1, percent=sharpen, threshold=2))
    graded = rgb.convert("RGBA")
    graded.putalpha(alpha)
    return graded


def compose(frame: Image.Image, box: tuple[int, int, int, int], args: argparse.Namespace) -> Image.Image:
    character = frame.crop(box)
    scale = min(MAX_HEIGHT / character.height, MAX_WIDTH / character.width)
    size = (round(character.width * scale), round(character.height * scale))
    character = character.resize(size, Image.Resampling.LANCZOS)
    character = grade(character, args.saturation, args.gamma, args.contrast, args.brightness, args.sharpen)
    canvas = Image.new("RGBA", CANVAS, (0, 0, 0, 255))
    top = TOP_MARGIN + (MAX_HEIGHT - size[1])  # stand on the same baseline as the other pets
    canvas.alpha_composite(character, ((CANVAS[0] - size[0]) // 2, top))
    return canvas.convert("RGB")


def fixed_width(box: tuple[int, int, int, int], args: argparse.Namespace) -> int:
    half = max(args.center_x - box[0], box[2] - args.center_x) * args.scale
    width = max(CANVAS[0], 2 * math.ceil(half) + 2)
    top = args.feet_y - (args.baseline_y - box[1]) * args.scale
    if top < 0:
        print(f"warning: {-top:.1f} px of the tallest frame is above the canvas")
    return width


def compose_fixed(frame: Image.Image, width: int, args: argparse.Namespace) -> Image.Image:
    # One source-to-canvas mapping shared by every asset of a character, so a
    # tap reaction on a wider canvas keeps the same size, centre and baseline.
    pad = 400
    padded = Image.new("RGBA", (frame.width + 2 * pad, frame.height + 2 * pad), (0, 0, 0, 0))
    padded.paste(frame, (pad, pad))
    source_width, source_height = width / args.scale, args.canvas_height / args.scale
    left = args.center_x - source_width / 2 + pad
    top = args.baseline_y - args.feet_y / args.scale + pad
    character = padded.resize((width, args.canvas_height), Image.Resampling.LANCZOS,
                              box=(left, top, left + source_width, top + source_height))
    character = grade(character, args.saturation, args.gamma, args.contrast, args.brightness, args.sharpen)
    canvas = Image.new("RGBA", (width, args.canvas_height), (0, 0, 0, 255))
    canvas.alpha_composite(character)
    return canvas.convert("RGB")


def shared_palette(frames: list[Image.Image], colours: int) -> Image.Image:
    # Quantise a mosaic of every frame so all frames share one palette, then move
    # pure black to index 0 so the declared background colour is black.
    width = frames[0].width
    mosaic = Image.new("RGB", (width * len(frames), frames[0].height))
    for index, frame in enumerate(frames):
        mosaic.paste(frame, (index * width, 0))
    quantised = mosaic.quantize(colors=colours - 1, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    entries = quantised.getpalette()[: (colours - 1) * 3]
    palette = Image.new("P", (1, 1))
    palette.putpalette([0, 0, 0] + entries + [0, 0, 0] * (256 - colours))
    return palette


def to_c(gif: bytes, symbol: str, header: str, loop_ms: int) -> str:
    rows = [", ".join(f"0x{byte:02x}" for byte in gif[offset:offset + 16]) for offset in range(0, len(gif), 16)]
    body = "\n".join(f"    {row}," for row in rows)
    guard = f"LV_ATTRIBUTE_IMAGE_{symbol.upper()}"
    return f"""#include <lvgl.h>

{header}

#ifndef LV_ATTRIBUTE_MEM_ALIGN
#define LV_ATTRIBUTE_MEM_ALIGN
#endif

#ifndef {guard}
#define {guard}
#endif

const LV_ATTRIBUTE_MEM_ALIGN LV_ATTRIBUTE_LARGE_CONST {guard} uint8_t {symbol}_map[] = {{
{body}
}};

const lv_image_dsc_t {symbol} = {{
    .header = {{
        .cf = LV_COLOR_FORMAT_RAW,
        .w  = 0,
        .h  = 0,
    }},
    .data_size = sizeof({symbol}_map),
    .data      = {symbol}_map,
}};

/** Total duration of one loop, for callers that play the animation once. */
const uint32_t {symbol}_loop_ms = {loop_ms};
"""


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("output_c", type=Path)
    parser.add_argument("--segment", nargs=2, action="append", metavar=("WEBM", "FRAMES"), required=True,
                        help="clip and its 24 fps source frames, e.g. 0-32/4,36@140; repeat to chain clips")
    parser.add_argument("--ffmpeg", type=Path, default=Path("ffmpeg"))
    parser.add_argument("--duration", type=int, default=125, help="default milliseconds per frame")
    parser.add_argument("--colours", type=int, default=64)
    parser.add_argument("--saturation", type=float, default=1.0)
    parser.add_argument("--gamma", type=float, default=1.0, help=">1 lifts shadows")
    parser.add_argument("--contrast", type=float, default=1.0)
    parser.add_argument("--brightness", type=float, default=1.0)
    parser.add_argument("--sharpen", type=int, default=0, help="unsharp-mask percent")
    parser.add_argument("--scale", type=float, default=None,
                        help="fixed canvas px per source px; with --center-x/--baseline-y keeps assets aligned")
    parser.add_argument("--center-x", type=float, default=320.0, help="source x at the canvas centre")
    parser.add_argument("--baseline-y", type=float, default=331.0, help="source y of the feet")
    parser.add_argument("--canvas-height", type=int, default=CANVAS[1], help="fixed-mapping canvas height")
    parser.add_argument("--feet-y", type=float, default=TOP_MARGIN + MAX_HEIGHT, help="canvas y of the feet")
    parser.add_argument("--symbol", default="pet_dsh_whale")
    parser.add_argument("--description", default="whale girl")
    parser.add_argument("--gif", type=Path, default=None, help="also write the GIF here for preview")
    args = parser.parse_args()

    picked: list[Image.Image] = []
    durations: list[int] = []
    provenance: list[str] = []
    with tempfile.TemporaryDirectory() as scratch:
        decoded: dict[Path, list[Image.Image]] = {}
        for number, (webm_text, spec) in enumerate(args.segment):
            webm = Path(webm_text)
            if webm not in decoded:
                decoded[webm] = decode(args.ffmpeg, webm, Path(scratch) / str(number))
            source = decoded[webm]
            for index, milliseconds in parse_sequence(spec, args.duration):
                picked.append(source[index])
                durations.append(milliseconds)
            provenance.append(f"{webm.stem}[{spec}]")
    box = union_box(picked)
    if args.scale is None:
        frames = [compose(frame, box, args) for frame in picked]
    else:
        width = fixed_width(box, args)
        frames = [compose_fixed(frame, width, args) for frame in picked]
    palette = shared_palette(frames, args.colours)
    indexed = [frame.quantize(palette=palette, dither=Image.Dither.NONE) for frame in frames]

    gif_path = args.gif or args.output_c.with_suffix(".gif")
    indexed[0].save(gif_path, save_all=True, append_images=indexed[1:], duration=durations, loop=0,
                    disposal=1, background=0, optimize=False)
    gif = gif_path.read_bytes()
    grade_text = (f"saturation {args.saturation}, gamma {args.gamma}, contrast {args.contrast}, "
                  f"brightness {args.brightness}, sharpen {args.sharpen}")
    header = "\n".join([
        f"// DSH pet: {args.description}, {frames[0].width}x{frames[0].height}, {len(frames)} frames, "
        f"{sum(durations)} ms loop, {len(gif)} bytes.",
        "// Generated by tools/convert_dsh_whale_pet.py from dsh-pet assets/webm (24 fps source frames):",
        *[f"//   {item}" for item in provenance],
        f"// {args.colours}-colour shared palette; grade: {grade_text}.",
        "// Animation: https://github.com/PC2005-cloud/dsh-pet (code MIT).",
        "// Character: community DeepSeek \"大肥鱼\" whale girl, not an official DeepSeek mascot;",
        "// prototype \"溟月\" by Bilibili @上善无形, maid design by Bilibili @ZipZipPipe.",
        "// Licence: CC BY-NC-SA 4.0 - attribution, non-commercial, share alike.",
    ])
    args.output_c.write_text(to_c(gif, args.symbol, header, sum(durations)), encoding="utf-8", newline="\n")
    print(f"{len(frames)} frames, {frames[0].width}x{frames[0].height}, {sum(durations)} ms loop, box {box}, "
          f"gif {len(gif)} bytes -> {args.output_c}")


if __name__ == "__main__":
    main()
