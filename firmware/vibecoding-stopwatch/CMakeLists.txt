# The following five lines of boilerplate have to be in your project's
# CMakeLists in this exact order for cmake to work correctly
cmake_minimum_required(VERSION 3.16)

# The BLE transport is a standard part of the firmware. OFF exists only for the
# no-BLE developer baseline that firmware:review --scope full builds to measure
# the static DIRAM cost of BLE; it is never a flashable candidate. Declared
# before project() so main/CMakeLists.txt sees it on the first configure.
# The option has a new name on purpose: a stale entry for the former link-probe
# option in an old CMakeCache.txt has no effect on it.
option(VIBECODING_BLE_RUNTIME "Link and start the BLE transport" ON)

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(StopWatch-UserDemo)
