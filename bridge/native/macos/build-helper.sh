#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
OUTPUT_DIR="$SCRIPT_DIR/build/VibeCodingBleHelper.app"
CONTENTS="$OUTPUT_DIR/Contents"
MACOS="$CONTENTS/MacOS"
rm -rf "$OUTPUT_DIR"
mkdir -p "$MACOS"
xcrun swiftc -parse-as-library -O -framework CoreBluetooth -framework Foundation \
  -module-cache-path "$SCRIPT_DIR/build/module-cache" \
  "$SCRIPT_DIR/VibeCodingBleHelper.swift" -o "$MACOS/VibeCodingBleHelper"
cp "$SCRIPT_DIR/Info.plist" "$CONTENTS/Info.plist"
codesign --force --sign - --identifier com.vibecoding.ble-helper "$OUTPUT_DIR"
printf '%s\n' "$MACOS/VibeCodingBleHelper"
