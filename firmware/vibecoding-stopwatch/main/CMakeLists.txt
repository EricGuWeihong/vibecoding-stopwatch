file(GLOB_RECURSE MY_SRCS
    "apps/*.c"
    "apps/*.cc"
    "apps/*.cpp"
    "assets/*.c"
    "assets/*.cc"
    "assets/*.cpp"
    "hal/*.c"
    "hal/*.cc"
    "hal/*.cpp"
)

# Private local pet art. assets/images/local/ is git-ignored and never globbed;
# only the known override file is compiled, and only when it exists. Adding or
# removing it needs a CMake reconfigure (idf.py reconfigure or fullclean).
list(FILTER MY_SRCS EXCLUDE REGEX "/assets/images/local/")
set(VIBECODING_LOCAL_CLAUDE_PET_SRC "${COMPONENT_DIR}/assets/images/local/pet_claude_local.c")
if(EXISTS "${VIBECODING_LOCAL_CLAUDE_PET_SRC}")
    set(VIBECODING_LOCAL_CLAUDE_PET 1)
    list(APPEND MY_SRCS "${VIBECODING_LOCAL_CLAUDE_PET_SRC}")
    # The override replaces the built-in Claude pet; do not ship both.
    list(FILTER MY_SRCS EXCLUDE REGEX "/assets/images/pet_claude_buddy\\.c$")
    message(STATUS "VibeCoding: using local Claude pet override ${VIBECODING_LOCAL_CLAUDE_PET_SRC}")
else()
    set(VIBECODING_LOCAL_CLAUDE_PET 0)
endif()

set(MY_INCS
    "."
    "$ENV{IDF_PATH}/components/protocomm/src/common"
)

idf_component_register(
    SRCS 
        "main.cpp"
        ${MY_SRCS}
    INCLUDE_DIRS 
        ${MY_INCS}
    EMBED_FILES
        "assets/sfx/boot_sfx.bin"
    EMBED_TXTFILES
        "hal/utils/config_ap/assets/badge_config_ap.html"
)

# WatchBridgeState is intentionally large and must never return to an automatic
# firmware stack frame. Keep oversized frames as a build failure regression gate.
target_compile_options(${COMPONENT_LIB} PRIVATE -Werror=frame-larger-than=4096)
target_compile_definitions(${COMPONENT_LIB} PRIVATE VIBECODING_LOCAL_CLAUDE_PET=${VIBECODING_LOCAL_CLAUDE_PET})
if(VIBECODING_BLE_LINK_PROBE)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE VIBECODING_BLE_RUNTIME=1)
else()
    target_compile_definitions(${COMPONENT_LIB} PRIVATE VIBECODING_BLE_RUNTIME=0)
endif()
