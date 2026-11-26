#!/usr/bin/env bash

set -euo pipefail

script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf "$temporary_directory"' EXIT

# Fake eas: `build:view <id>` prints the next status from the file named after
# the build (one status per call), or a full record for the errored and
# finished builds report-build-failure.sh and build-time.sh read.
cat > "$temporary_directory/eas" <<'EOF'
#!/usr/bin/env bash

set -euo pipefail

build_id="$2"
case "$build_id" in
  errored-build)
    printf '{"id":"errored-build","status":"ERRORED","error":{"errorCode":"XCODE_BUILD_ERROR","message":"The Xcode build failed."}}\n'
    exit 0
    ;;
  finished-build)
    printf '{"id":"finished-build","status":"FINISHED","createdAt":"2026-11-26T10:00:00.000Z","completedAt":"2026-11-26T10:20:00.000Z"}\n'
    exit 0
    ;;
esac
status_file="$MOCK_EAS_DIRECTORY/$build_id"
status="$(head -n 1 "$status_file")"
tail -n +2 "$status_file" > "$status_file.next"
if [[ -s "$status_file.next" ]]; then
  mv "$status_file.next" "$status_file"
else
  rm "$status_file.next"
fi
if [[ "$status" == "LOOKUP_FAILED" ]]; then
  exit 1
fi
if [[ "$status" == "HANG" ]]; then
  sleep 5
fi
printf '{"status":"%s"}\n' "$status"
EOF
chmod +x "$temporary_directory/eas"

run_waiter() {
  PATH="$temporary_directory:$PATH" \
    MOCK_EAS_DIRECTORY="$temporary_directory" \
    EAS_BUILD_POLL_INTERVAL_SECONDS=0 \
    EAS_BUILD_TIMEOUT_SECONDS="${EAS_BUILD_TIMEOUT_SECONDS:-3600}" \
    PLATFORM_LABEL=iOS \
    BUILD_ID="$1" \
    "$script_directory/wait-for-builds.sh"
}

expect_failure() {
  local build_id="$1"
  local description="$2"
  if run_waiter "$build_id" > /dev/null 2>&1; then
    echo "Expected $description to fail" >&2
    exit 1
  fi
}

printf '%s\n' IN_QUEUE IN_PROGRESS FINISHED > "$temporary_directory/success"
run_waiter success > /dev/null

printf '%s\n' ERRORED > "$temporary_directory/error"
expect_failure error "an errored build"

printf '%s\n' CANCELED > "$temporary_directory/canceled"
expect_failure canceled "a canceled build"

printf '%s\n' PENDING_CANCEL > "$temporary_directory/pending-cancel"
expect_failure pending-cancel "a pending cancellation"

printf '%s\n' unexpected > "$temporary_directory/unknown"
expect_failure unknown "an unknown build status"

printf '%s\n' LOOKUP_FAILED FINISHED > "$temporary_directory/transient-lookup-failure"
transient_output="$(run_waiter transient-lookup-failure 2>&1)"
if [[ "$transient_output" != *"::warning::iOS build transient-lookup-failure status lookup failed; retrying"* ]]; then
  echo "Expected a transient lookup failure to emit a warning annotation" >&2
  exit 1
fi

printf '%s\n' LOOKUP_FAILED LOOKUP_FAILED LOOKUP_FAILED > "$temporary_directory/lookup-failure"
if lookup_failure_output="$(run_waiter lookup-failure 2>&1)"; then
  echo "Expected repeated status lookup failures to fail" >&2
  exit 1
fi
if [[ "$lookup_failure_output" != *"::error::iOS build lookup-failure status lookup failed 3 consecutive times"* ]]; then
  echo "Expected repeated status lookup failures to emit an error annotation" >&2
  exit 1
fi

printf '%s\n' IN_PROGRESS > "$temporary_directory/timeout"
if timeout_output="$(EAS_BUILD_TIMEOUT_SECONDS=0 run_waiter timeout 2>&1)"; then
  echo "Expected a timed out build to fail" >&2
  exit 1
fi
if [[ "$timeout_output" != *"::error::iOS build timeout timed out after 0 seconds"* ]]; then
  echo "Expected a timed out build to emit an error annotation" >&2
  exit 1
fi

if command -v timeout > /dev/null 2>&1; then
  printf '%s\n' HANG > "$temporary_directory/hanging-lookup"
  if hanging_output="$(EAS_BUILD_TIMEOUT_SECONDS=1 run_waiter hanging-lookup 2>&1)"; then
    echo "Expected a hanging status lookup to time out" >&2
    exit 1
  fi
  if [[ "$hanging_output" != *"::error::iOS build hanging-lookup timed out after 1 seconds"* ]]; then
    echo "Expected a hanging status lookup to emit a timeout annotation" >&2
    exit 1
  fi
fi

# After the wait, the completion time comes from build:view.
PATH="$temporary_directory:$PATH" GITHUB_OUTPUT="$temporary_directory/output" \
  BUILD_ID=finished-build "$script_directory/build-time.sh"
if ! grep -qxF "build-completed-at=2026-11-26T10:20:00.000Z" "$temporary_directory/output"; then
  echo "Expected the build completion time, got: $(cat "$temporary_directory/output")" >&2
  exit 1
fi

# A failed wait reports the build's status, error and link, and records the stage for the PR comment.
export EAS_FAILURE_FILE="$temporary_directory/failure"
report_output="$(PATH="$temporary_directory:$PATH" BUILD_ID=errored-build \
  BUILD_URL=https://expo.dev/builds/errored-build PLATFORM_LABEL=iOS "$script_directory/report-build-failure.sh" 2>&1)"
expected_cause="iOS build ERRORED: XCODE_BUILD_ERROR: The Xcode build failed. (https://expo.dev/builds/errored-build)"
if [[ "$report_output" != *"::error title=build wait::$expected_cause"* ]]; then
  echo "Expected the build wait annotation, got: $report_output" >&2
  exit 1
fi
if [[ "$(cat "$EAS_FAILURE_FILE")" != "build wait"$'\t'"$expected_cause" ]]; then
  echo "Expected the failure file to name the stage and cause" >&2
  exit 1
fi

echo "wait-for-build tests passed"
