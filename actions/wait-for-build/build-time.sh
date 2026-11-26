#!/usr/bin/env bash
# Writes build-completed-at for BUILD_ID (once it finished) to $GITHUB_OUTPUT,
# falling back to updatedAt and then createdAt like fingerprint-build.sh.

set -euo pipefail

: "${BUILD_ID:?BUILD_ID is required}"
output_file="${GITHUB_OUTPUT:-/dev/stdout}"

build_completed_at="$(eas build:view "$BUILD_ID" --json | jq -r '.completedAt // .updatedAt // .createdAt // empty')"
echo "build-completed-at=$build_completed_at" >> "$output_file"
