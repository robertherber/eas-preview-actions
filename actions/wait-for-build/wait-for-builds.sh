#!/usr/bin/env bash

# Polls `eas build:view` until BUILD_ID finishes. Fails when the build errors
# or is cancelled, on EAS_BUILD_TIMEOUT_SECONDS, or after three status lookups
# in a row fail. PLATFORM_LABEL only names the build in the log.

set -euo pipefail

poll_interval_seconds="${EAS_BUILD_POLL_INTERVAL_SECONDS:-30}"
build_timeout_seconds="${EAS_BUILD_TIMEOUT_SECONDS:-3600}"
max_status_lookup_failures=3

wait_for_build() {
  local platform="$1"
  local build_id="$2"
  local build_status
  local lookup_exit_code
  local remaining_seconds
  local start_seconds="$SECONDS"
  local status_lookup_failures=0

  while true; do
    if ((SECONDS - start_seconds >= build_timeout_seconds)); then
      echo "::error::$platform build $build_id timed out after $build_timeout_seconds seconds"
      return 1
    fi

    remaining_seconds=$((build_timeout_seconds - (SECONDS - start_seconds)))
    if command -v timeout >/dev/null 2>&1; then
      if build_status="$(timeout --kill-after=5s "${remaining_seconds}s" eas build:view "$build_id" --json | jq -r '.status')"; then
        status_lookup_failures=0
      else
        lookup_exit_code="$?"
        if [[ "$lookup_exit_code" == "124" ]]; then
          echo "::error::$platform build $build_id timed out after $build_timeout_seconds seconds"
          return 1
        fi
        status_lookup_failures=$((status_lookup_failures + 1))
      fi
    elif build_status="$(eas build:view "$build_id" --json | jq -r '.status')"; then
      status_lookup_failures=0
    else
      status_lookup_failures=$((status_lookup_failures + 1))
    fi

    if ((SECONDS - start_seconds >= build_timeout_seconds)); then
      echo "::error::$platform build $build_id timed out after $build_timeout_seconds seconds"
      return 1
    fi

    if ((status_lookup_failures > 0)); then
      if ((status_lookup_failures >= max_status_lookup_failures)); then
        echo "::error::$platform build $build_id status lookup failed $status_lookup_failures consecutive times"
        return 1
      fi
      echo "::warning::$platform build $build_id status lookup failed; retrying"
      remaining_seconds=$((build_timeout_seconds - (SECONDS - start_seconds)))
      if ((poll_interval_seconds < remaining_seconds)); then
        sleep "$poll_interval_seconds"
      else
        sleep "$remaining_seconds"
      fi
      continue
    fi
    echo "$platform build $build_id status: $build_status"

    case "$build_status" in
      NEW | IN_QUEUE | IN_PROGRESS)
        remaining_seconds=$((build_timeout_seconds - (SECONDS - start_seconds)))
        if ((poll_interval_seconds < remaining_seconds)); then
          sleep "$poll_interval_seconds"
        else
          sleep "$remaining_seconds"
        fi
        ;;
      FINISHED)
        return 0
        ;;
      ERRORED | CANCELED | PENDING_CANCEL)
        echo "::error::$platform build $build_id $build_status"
        return 1
        ;;
      *)
        echo "::error::$platform build $build_id returned unknown status: $build_status"
        return 1
        ;;
    esac
  done
}

: "${BUILD_ID:?BUILD_ID is required}"
wait_for_build "${PLATFORM_LABEL:-EAS}" "$BUILD_ID"
