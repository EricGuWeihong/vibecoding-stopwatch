#!/bin/sh
set -eu
FIXTURE_COUNT=0

PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
CXX_BIN=${CXX:-c++}
IDF_DIR=$("${PYTHON:-python3}" -c 'import json,sys; print(json.load(open(sys.argv[1]))["idf_path"])' \
  "$PROJECT_DIR/build/project_description.json")
TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/vibecoding-fixtures.XXXXXX")
trap 'rm -rf "$TMP_DIR"' EXIT HUP INT TERM

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  -I"$PROJECT_DIR/build/config" \
  -I"$IDF_DIR/components/esp_common/include" \
  "$PROJECT_DIR/tests/watch_bridge_config_test.cpp" \
  "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_config.cpp" \
  -o "$TMP_DIR/config-test"
"$TMP_DIR/config-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_base64_test.cpp" \
  -o "$TMP_DIR/base64-test"
"$TMP_DIR/base64-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  -I"$PROJECT_DIR/components/ArduinoJson/src" \
  "$PROJECT_DIR/tests/watch_bridge_state_test.cpp" \
  "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_state.cpp" \
  -o "$TMP_DIR/state-test"
"$TMP_DIR/state-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  -I"$PROJECT_DIR/components/ArduinoJson/src" \
  "$PROJECT_DIR/tests/watch_bridge_canonical_test.cpp" \
  "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_canonical.cpp" \
  -o "$TMP_DIR/canonical-test"
"$TMP_DIR/canonical-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_bridge_ble_gate_test.cpp" \
  "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_ble_gate.cpp" \
  -o "$TMP_DIR/ble-gate-test"
"$TMP_DIR/ble-gate-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_bridge_transport_lifecycle_test.cpp" \
  "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_transport_lifecycle.cpp" \
  -o "$TMP_DIR/transport-lifecycle-test"
"$TMP_DIR/transport-lifecycle-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_bridge_transport_policy_test.cpp" \
  "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_transport_policy.cpp" \
  -o "$TMP_DIR/transport-policy-test"
"$TMP_DIR/transport-policy-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_voice_resampler_test.cpp" \
  "$PROJECT_DIR/main/hal/audio_voice_resampler.cpp" \
  "$PROJECT_DIR/main/hal/audio_capture_pipeline.cpp" \
  -o "$TMP_DIR/voice-resampler-test"
"$TMP_DIR/voice-resampler-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_voice_opus_packets_test.cpp" \
  -o "$TMP_DIR/voice-opus-packets-test"
"$TMP_DIR/voice-opus-packets-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_vibe_home_route_test.cpp" \
  -o "$TMP_DIR/vibe-home-route-test"
"$TMP_DIR/vibe-home-route-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_voice_ui_state_test.cpp" \
  -o "$TMP_DIR/voice-ui-state-test"
"$TMP_DIR/voice-ui-state-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_voice_transfer_state_test.cpp" \
  -o "$TMP_DIR/voice-transfer-state-test"
"$TMP_DIR/voice-transfer-state-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_bridge_fragment_test.cpp" \
  "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_fragment.cpp" \
  -o "$TMP_DIR/bridge-fragment-test"
"$TMP_DIR/bridge-fragment-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_capture_staging_test.cpp" \
  "$PROJECT_DIR/main/hal/audio_capture_pipeline.cpp" \
  "$PROJECT_DIR/main/hal/audio_voice_resampler.cpp" \
  -o "$TMP_DIR/capture-staging-test"
"$TMP_DIR/capture-staging-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_capture_finish_test.cpp" \
  "$PROJECT_DIR/main/hal/audio_capture_pipeline.cpp" \
  "$PROJECT_DIR/main/hal/audio_voice_resampler.cpp" \
  -o "$TMP_DIR/capture-finish-test"
"$TMP_DIR/capture-finish-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_voice_error_text_test.cpp" \
  -o "$TMP_DIR/voice-error-text-test"
"$TMP_DIR/voice-error-text-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/main" \
  -I"$PROJECT_DIR/components/ArduinoJson/src" \
  "$PROJECT_DIR/tests/watch_quota_daily_test.cpp" \
  "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_state.cpp" \
  -o "$TMP_DIR/quota-daily-test"
"$TMP_DIR/quota-daily-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror \
  -I"$PROJECT_DIR/tests/nvs_fixture/include" \
  -I"$PROJECT_DIR/main" \
  "$PROJECT_DIR/tests/watch_bridge_profiles_v4_nvs_test.cpp" \
  "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_config.cpp" \
  "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_config_nvs.cpp" \
  -o "$TMP_DIR/profiles-v4-nvs-test"
"$TMP_DIR/profiles-v4-nvs-test"
FIXTURE_COUNT=$((FIXTURE_COUNT + 1))

echo "HOST_FIXTURES=$FIXTURE_COUNT"
