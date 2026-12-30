# Lets CI run this file on its own, to get only pandoc.
cmake_minimum_required(VERSION 3.20.0)
project(pandoc NONE)

# Current versions of the rmarkdown R package need at least 2.8. When changing
# the version, take the new SHA256 values from the "digest" of the release's
# files: gh api repos/jgm/pandoc/releases/tags/<version>
set(PANDOC_VERSION 3.14)
set(PANDOC_SHA256_amd64 c5f4720cdefb3f7bdc5d07202ef579feef0d1370773c873804dd8fdaa8c4f1b8)
set(PANDOC_SHA256_arm64 c692f3d78a415741bbbac4cdbbbe26fa7edca1f43d2301b982fbf4009cc8cf7f)

if (CMAKE_HOST_SYSTEM_PROCESSOR MATCHES "^(aarch64|arm64)$")
    set(PANDOC_ARCH arm64)
elseif (CMAKE_HOST_SYSTEM_PROCESSOR MATCHES "^(x86_64|amd64)$")
    set(PANDOC_ARCH amd64)
else()
    message(WARNING "There is no pandoc to bundle for ${CMAKE_HOST_SYSTEM_PROCESSOR}. R Markdown documents will need one on the system.")
    return()
endif()

# PANDOC_PREFIX is the final location that the pandoc binary will be placed:
# [basedir]/ext/pandoc/
get_filename_component(PANDOC_PREFIX
    "${CMAKE_CURRENT_SOURCE_DIR}/../../ext/pandoc"
    REALPATH)

set(PANDOC_NAME "pandoc-${PANDOC_VERSION}-linux-${PANDOC_ARCH}.tar.gz")
set(PANDOC_ARCHIVE "${CMAKE_CURRENT_BINARY_DIR}/${PANDOC_NAME}")

# This doesn't download again if the file is there and has the right hash.
message(STATUS "Getting ${PANDOC_NAME}")
file(DOWNLOAD
    "https://github.com/jgm/pandoc/releases/download/${PANDOC_VERSION}/${PANDOC_NAME}"
    "${PANDOC_ARCHIVE}"
    EXPECTED_HASH "SHA256=${PANDOC_SHA256_${PANDOC_ARCH}}"
)

execute_process(
    COMMAND "${CMAKE_COMMAND}" -E tar xzf "${PANDOC_ARCHIVE}"
    WORKING_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}"
    RESULT_VARIABLE UNPACK_RESULT
)
if (NOT ${UNPACK_RESULT} EQUAL 0)
    message(FATAL_ERROR "Failed to unpack ${PANDOC_ARCHIVE}")
endif()

# Start with an empty folder: earlier versions also had pandoc-citeproc, which
# is now part of pandoc.
file(REMOVE_RECURSE "${PANDOC_PREFIX}")
file(COPY "${CMAKE_CURRENT_BINARY_DIR}/pandoc-${PANDOC_VERSION}/bin/pandoc"
    DESTINATION "${PANDOC_PREFIX}"
    FILE_PERMISSIONS OWNER_READ OWNER_WRITE OWNER_EXECUTE GROUP_READ GROUP_EXECUTE WORLD_READ WORLD_EXECUTE
)
