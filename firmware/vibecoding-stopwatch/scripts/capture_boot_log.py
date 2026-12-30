#!/usr/bin/env python3
"""Reset one reviewed StopWatch and capture a bounded stability log."""

from __future__ import annotations

import argparse
import sys
import time

import serial
from esptool.reset import HardReset


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", required=True)
    parser.add_argument("--duration", type=int, default=65)
    args = parser.parse_args()
    if not (60 <= args.duration <= 180):
        parser.error("duration must be between 60 and 180 seconds")
    if not (args.port.upper().startswith("COM") or args.port.startswith("/dev/cu.usbmodem")):
        parser.error("unsupported StopWatch serial port")
    return args


def open_port(port: str, deadline: float) -> serial.Serial:
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            return serial.Serial(port, 115200, timeout=0.1, write_timeout=1)
        except (OSError, serial.SerialException) as error:
            last_error = error
            time.sleep(0.2)
    raise RuntimeError(f"serial port did not reappear: {last_error}")


def capture(port_name: str, duration: int, *, serial_factory=serial.Serial,
            reset_factory=HardReset, monotonic=time.monotonic) -> bytes:
    """Reset and capture on one handle so early USB console bytes are not lost."""
    deadline = monotonic() + 8
    last_error: Exception | None = None
    port = None
    while monotonic() < deadline:
        try:
            port = serial_factory(port_name, 115200, timeout=0.1, write_timeout=1)
            break
        except (OSError, serial.SerialException) as error:
            last_error = error
            time.sleep(0.2)
    if port is None:
        raise RuntimeError(f"serial port did not reappear: {last_error}")
    try:
        reset_factory(port, uses_usb=True)()
        capture_deadline = monotonic() + duration
        captured = bytearray()
        while monotonic() < capture_deadline:
            chunk = port.read(4096)
            if chunk:
                captured.extend(chunk)
        return bytes(captured)
    finally:
        port.close()


def main() -> int:
    args = parse_args()
    captured = capture(args.port, args.duration)
    sys.stdout.buffer.write(captured)
    sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
