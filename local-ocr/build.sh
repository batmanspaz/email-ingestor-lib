#!/usr/bin/env bash
# Build the local Vision OCR CLI (#2945 L3d). Output: local-ocr/bin/intake-vision-ocr (gitignored).
# Usage: bash local-ocr/build.sh
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$here/bin"
swiftc -O -o "$here/bin/intake-vision-ocr" "$here/vision-ocr.swift"
chmod 0755 "$here/bin/intake-vision-ocr"
shasum -a 256 "$here/bin/intake-vision-ocr"
echo "built for macOS build $(sw_vers -buildVersion)"
