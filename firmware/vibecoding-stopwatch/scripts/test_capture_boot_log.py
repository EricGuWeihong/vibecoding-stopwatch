#!/usr/bin/env python3
"""Regression tests for the bounded boot log capture sequence."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import unittest


MODULE_PATH = Path(__file__).with_name("capture_boot_log.py")
SPEC = importlib.util.spec_from_file_location("capture_boot_log", MODULE_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class FakeClock:
    def __init__(self):
        self.value = 0.0

    def monotonic(self):
        self.value += 0.2
        return self.value


class FakeSerial:
    opens = 0

    def __init__(self, _name, _baud, **_kwargs):
        type(self).opens += 1
        self.buffer = bytearray()
        self.closed = False

    def read(self, _size):
        if not self.buffer:
            return b""
        result = bytes(self.buffer)
        self.buffer.clear()
        return result

    def close(self):
        self.closed = True


class FakeReset:
    def __init__(self, port, *, uses_usb):
        self.port = port
        assert uses_usb

    def __call__(self):
        self.port.buffer.extend(b"ESP-ROM:esp32s3\n[Launcher] on create\n")


class CaptureBootLogTests(unittest.TestCase):
    def test_reset_and_capture_share_one_open_handle(self):
        FakeSerial.opens = 0
        clock = FakeClock()
        captured = MODULE.capture("/dev/cu.usbmodem101", 1, serial_factory=FakeSerial,
                                  reset_factory=FakeReset, monotonic=clock.monotonic)
        self.assertEqual(FakeSerial.opens, 1)
        self.assertIn(b"ESP-ROM:esp32s3", captured)
        self.assertIn(b"[Launcher] on create", captured)


if __name__ == "__main__":
    unittest.main()
