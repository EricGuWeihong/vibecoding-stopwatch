# The following five lines of boilerplate have to be in your project's
# CMakeLists in this exact order for cmake to work correctly
cmake_minimum_required(VERSION 3.16)

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(StopWatch-UserDemo)

# Offline-only link probe: retain the existing BLE start path so the memory
# budget can measure its complete static dependency closure. Stable firmware
# never enables this option, and firmware review rejects a reachable start().
option(VIBECODING_BLE_LINK_PROBE "Retain BLE start path for offline size analysis" OFF)
if(VIBECODING_BLE_LINK_PROBE)
    target_link_options(${CMAKE_PROJECT_NAME}.elf PRIVATE
        "-Wl,--undefined=_ZN10vibecoding23WatchBridgeBleTransport5startEv")
endif()
