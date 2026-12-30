#!/usr/bin/env python3
"""Render the simulator's demo scenes to the README screenshots.

Builds the simulator, serves dist/client with `vite preview` (which has no
live Bridge endpoint, and ?capture=1 never asks for one), opens each scene in
Microsoft Edge through Playwright at 2x pixel density and writes one PNG per
screen plus a two-row overview to docs/images/readme/.

Requirements: Node (simulator dependencies installed), Python 3 with
playwright and Pillow, and Microsoft Edge. Usage, from the repository root:

    python simulator/scripts/capture-readme.py [--skip-build] [--port 4179]
"""

from __future__ import annotations

import argparse
import io
import socket
import subprocess
import sys
import time
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

SIMULATOR = Path(__file__).resolve().parents[1]
OUTPUT = SIMULATOR.parent / "docs" / "images" / "readme"
VITE = SIMULATOR / "node_modules" / "vite" / "bin" / "vite.js"

# (scene, file name)
SHOTS = [
    ("home", "home"),
    ("tasks", "tasks"),
    ("notifications", "notifications"),
    ("question", "question"),
    ("approval", "approval"),
    ("voice", "voice"),
    ("voice-review", "voice-review"),
]
OVERVIEW = [["home", "tasks", "notifications"], ["question", "approval", "voice"]]
MAX_BYTES = 300 * 1024


def port_free(port: int) -> bool:
    with socket.socket() as probe:
        return probe.connect_ex(("127.0.0.1", port)) != 0


def wait_for(port: int, process: subprocess.Popen, timeout: float = 30.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise SystemExit("vite preview exited early")
        if not port_free(port):
            return
        time.sleep(0.2)
    raise SystemExit(f"vite preview did not listen on {port}")


def save_png(image: Image.Image, path: Path) -> int:
    """Lossless first; palette-quantised (alpha kept) when that is over budget."""
    buffer = io.BytesIO()
    image.save(buffer, "PNG", optimize=True)
    if buffer.tell() > MAX_BYTES:
        for colors in (256, 192, 128):
            buffer = io.BytesIO()
            image.quantize(colors=colors, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.FLOYDSTEINBERG).save(
                buffer, "PNG", optimize=True)
            if buffer.tell() <= MAX_BYTES:
                break
    path.write_bytes(buffer.getvalue())
    return buffer.tell()


def overview(shots: dict[str, Image.Image]) -> Image.Image:
    cell, gap = 620, 40
    columns = max(len(row) for row in OVERVIEW)
    width = columns * cell + (columns + 1) * gap
    height = len(OVERVIEW) * cell + (len(OVERVIEW) + 1) * gap
    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    for r, row in enumerate(OVERVIEW):
        for c, name in enumerate(row):
            tile = shots[name].resize((cell, cell), Image.Resampling.LANCZOS)
            canvas.alpha_composite(tile, (gap + c * (cell + gap), gap + r * (cell + gap)))
    return canvas


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--skip-build", action="store_true", help="reuse simulator/dist/client")
    parser.add_argument("--port", type=int, default=4179)
    args = parser.parse_args()

    if not VITE.exists():
        raise SystemExit("Install the simulator dependencies first (see simulator/README.md).")
    if not args.skip_build:
        subprocess.run(["node", str(VITE), "build"], cwd=SIMULATOR, check=True)
    if not port_free(args.port):
        raise SystemExit(f"port {args.port} is in use; pass --port")

    OUTPUT.mkdir(parents=True, exist_ok=True)
    server = subprocess.Popen(
        ["node", str(VITE), "preview", "--host", "127.0.0.1", "--port", str(args.port), "--strictPort"],
        cwd=SIMULATOR, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    shots: dict[str, Image.Image] = {}
    try:
        wait_for(args.port, server)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel="msedge")
            page = browser.new_page(viewport={"width": 640, "height": 640}, device_scale_factor=2)
            errors: list[str] = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            for scene, name in SHOTS:
                page.goto(f"http://127.0.0.1:{args.port}/?capture=1&scene={scene}")
                page.wait_for_selector('[data-ready="true"]', timeout=20_000)
                page.wait_for_timeout(400)
                png = page.locator(".watch-body").screenshot(omit_background=True)
                image = Image.open(io.BytesIO(png)).convert("RGBA")
                shots[name] = image
                size = save_png(image, OUTPUT / f"{name}.png")
                print(f"{name}.png {image.width}x{image.height} {size // 1024} KB")
            browser.close()
            if errors:
                raise SystemExit("page errors: " + "; ".join(errors))
    finally:
        server.terminate()
        server.wait(timeout=10)

    combined = overview(shots)
    size = save_png(combined, OUTPUT / "overview.png")
    print(f"overview.png {combined.width}x{combined.height} {size // 1024} KB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
