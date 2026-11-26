#!/usr/bin/env bash
# After wait-for-builds.sh failed: reports the build's final status, its error
# message from `eas build:view --json` and its link, as an annotation, a step
# summary and the PR comment's failure cause.

set -euo pipefail

: "${BUILD_ID:?BUILD_ID is required}"
: "${BUILD_URL:?BUILD_URL is required}"
: "${PLATFORM_LABEL:?PLATFORM_LABEL is required}"
script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../../scripts/ci-report.sh
source "$script_directory/../../scripts/ci-report.sh"

build_view="$(mktemp)"
trap 'rm -f "$build_view"' EXIT
build_status="unknown"
build_error=""
if run_captured "build wait" "$build_view" eas build:view "$BUILD_ID" --json; then
  build_status="$(jq -r '.status // "unknown"' "$build_view")"
  build_error="$(jq -r '[.error.errorCode, .error.message] | map(select(. != null and . != "")) | join(": ")' "$build_view")"
fi
cause="$PLATFORM_LABEL build $build_status"
if [[ -n "$build_error" ]]; then
  cause="$cause: $build_error"
elif [[ "$build_status" == "NEW" || "$build_status" == "IN_QUEUE" || "$build_status" == "IN_PROGRESS" ]]; then
  cause="$cause: still running when the wait gave up (timeout or status lookups failing)"
fi
report_failure "build wait" "$cause ($BUILD_URL)" "[EAS build logs]($BUILD_URL)"
