#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Patrick and the Tessel contributors. See NOTICE.
# Package Tessel Lite (the URL-only player for 2015 to 2017 sets) as a .wgt.
#
# Output: dist/tessel-lite.wgt
#
# Sign the resulting .wgt with your Samsung distributor cert before installing.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${ROOT}/tizen-lite"
OUT="${ROOT}/dist/tessel-lite.wgt"

mkdir -p "${ROOT}/dist"
rm -f "${OUT}"

# The licence and its notice travel with the package
stage=$(mktemp -d); trap 'rm -rf "$stage"' EXIT
cp -r "${SRC}/config.xml" "${SRC}/index.html" "${SRC}/icon.png" "${SRC}/css" "${SRC}/js" "$stage"/
cp "${ROOT}/LICENSE" "${ROOT}/NOTICE" "$stage"/

cd "$stage"
if command -v zip >/dev/null 2>&1; then
    zip -r -X -q "${OUT}" *
else
    python3 -m zipfile -c "${OUT}" *
fi

ls -lh "${OUT}"
