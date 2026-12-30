#!/bin/sh
set -eu

# Developer baseline only: the same firmware without the BLE transport, built
# so firmware:review --scope full can measure the static DIRAM cost of BLE.
# Never a flashable candidate.

PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
WORKSPACE_DIR=$(CDPATH= cd -- "$PROJECT_DIR/../.." && pwd)
IDF_PATH="$WORKSPACE_DIR/firmware/toolchains/esp-idf-v5.5.4"
IDF_TOOLS_PATH="$WORKSPACE_DIR/firmware/toolchains/espressif-tools"
PYTHON_ENV="$IDF_TOOLS_PATH/python_env/idf5.5_py3.12_env"

test -x "$PYTHON_ENV/bin/python"
test -f "$IDF_PATH/tools/idf.py"
export IDF_PATH IDF_TOOLS_PATH
export IDF_PYTHON_ENV_PATH="$PYTHON_ENV"
export ESP_ROM_ELF_DIR="$IDF_TOOLS_PATH/tools/esp-rom-elfs/20241011"
export PATH="$PYTHON_ENV/bin:$IDF_TOOLS_PATH/tools/cmake/3.30.2/CMake.app/Contents/bin:$IDF_TOOLS_PATH/tools/ninja/1.12.1:$IDF_TOOLS_PATH/tools/xtensa-esp-elf/esp-14.2.0_20260121/xtensa-esp-elf/bin:$PATH"

cd "$PROJECT_DIR"
exec "$PYTHON_ENV/bin/python" "$IDF_PATH/tools/idf.py" \
    -B build-no-ble-baseline -D VIBECODING_BLE_RUNTIME=OFF reconfigure build
