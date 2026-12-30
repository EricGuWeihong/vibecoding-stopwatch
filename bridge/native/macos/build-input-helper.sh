#!/bin/sh
set -eu

# Installs to a fixed path outside the repo on purpose. macOS binds the
# Accessibility grant to this bundle's identity and location, so building into
# the working tree would drop the permission on every checkout or clean, and
# ad-hoc signing already forces a re-grant whenever the binary actually changes.

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
INSTALL_ROOT="${VIBECODING_HELPER_ROOT:-$HOME/Library/Application Support/VibeCoding}"
APP="$INSTALL_ROOT/VibeCodingInputHelper.app"
CONTENTS="$APP/Contents"
MACOS="$CONTENTS/MacOS"

rm -rf "$APP"
mkdir -p "$MACOS"
xcrun swiftc -parse-as-library -O \
  -framework AppKit -framework ApplicationServices -framework Foundation \
  -module-cache-path "$SCRIPT_DIR/build/module-cache" \
  "$SCRIPT_DIR/VibeCodingInputHelper.swift" -o "$MACOS/VibeCodingInputHelper"
cp "$SCRIPT_DIR/InputHelper-Info.plist" "$CONTENTS/Info.plist"
codesign --force --sign - --identifier com.vibecoding.input-helper "$APP"
printf '%s\n' "$MACOS/VibeCodingInputHelper"
