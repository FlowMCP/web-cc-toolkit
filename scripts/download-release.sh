#!/usr/bin/env bash
# Download the domain-level web graph files of one Common Crawl release.
#
# Every value comes from the environment and is required (no silent default):
#   CC_RELEASE   release name, e.g. cc-main-2026-sep-oct-nov
#   CC_RAW_DIR   folder for the raw files (an external drive is the right place)
#   CC_RATE      curl --limit-rate value, e.g. 4M
#
# A file whose size already equals the server's content-length is skipped; a
# shorter file is resumed (curl -C -). After each download the size is checked
# again. Run it throttled on a weak machine:
#   taskpolicy -c background nice -n 19 bash scripts/download-release.sh
#
# Exit codes: 0 all files complete, 1 missing variable, 2 download or size error.

set -u

require() {
    if [ -z "${!1:-}" ]; then
        echo "CC-DOWNLOAD-001: environment variable $1 is required" >&2
        exit 1
    fi
}

require CC_RELEASE
require CC_RAW_DIR
require CC_RATE

BASE="https://data.commoncrawl.org/projects/hyperlinkgraph/${CC_RELEASE}/domain/${CC_RELEASE}-domain"
AGENT='FlowMCP web-cc-toolkit (+https://github.com/FlowMCP)'
mkdir -p "${CC_RAW_DIR}"

remote_size() {
    curl -sI -A "${AGENT}" "$1" | tr -d '\r' | awk 'tolower($1) == "content-length:" { print $2 }' | tail -1
}

local_size() {
    if [ -f "$1" ]; then stat -f %z "$1" 2>/dev/null || stat -c %s "$1"; else echo 0; fi
}

fetch() {
    local suffix="$1"
    local url="${BASE}${suffix}"
    local file="${CC_RAW_DIR}/${CC_RELEASE}-domain${suffix}"
    local expected
    expected="$(remote_size "${url}")"
    if [ -z "${expected}" ]; then
        echo "CC-DOWNLOAD-002: no content-length for ${url}" >&2
        exit 2
    fi
    if [ "$(local_size "${file}")" = "${expected}" ]; then
        echo "$(date '+%F %T') SKIP ${suffix} (complete, ${expected} bytes)"
        return 0
    fi
    echo "$(date '+%F %T') START ${suffix} (${expected} bytes, rate ${CC_RATE})"
    curl -s -C - --limit-rate "${CC_RATE}" -A "${AGENT}" -o "${file}" "${url}"
    local got
    got="$(local_size "${file}")"
    if [ "${got}" != "${expected}" ]; then
        echo "CC-DOWNLOAD-003: ${suffix} has ${got} bytes, expected ${expected}" >&2
        exit 2
    fi
    echo "$(date '+%F %T') DONE ${suffix} (${got} bytes)"
}

fetch '.stats'
fetch '-vertices.txt.gz'
fetch '-ranks.txt.gz'
fetch '-edges.txt.gz'
echo "$(date '+%F %T') READY ${CC_RELEASE}"
