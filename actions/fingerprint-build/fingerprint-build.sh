#!/usr/bin/env bash
# Builds a dev client for one platform only when EAS has no usable build for the
# current fingerprint. Mirrors expo/expo-github-action's continuous-deploy-fingerprint
# (fingerprintUtils.ts + cdf.ts at b184ff86) so builds are found and reused the same way.
#
# Inputs (env): PLATFORM (ios|android), PROFILE, EAS_ENVIRONMENT, FORCE_BUILD,
# IS_PULL_REQUEST, AUTO_SUBMIT, EXPO_ACCOUNT, EXPO_PROJECT_SLUG.
# Writes fingerprint, build-id, build-url, build-status, did-start-new-build,
# is-pending (new, or a reused build that has not finished yet: wait for it),
# build-created-at and build-completed-at (empty until the build finished) to
# $GITHUB_OUTPUT (or stdout when unset, for local runs and tests).

set -euo pipefail

: "${PLATFORM:?PLATFORM is required}"
: "${PROFILE:?PROFILE is required}"
: "${EAS_ENVIRONMENT:?EAS_ENVIRONMENT is required}"
force_build="${FORCE_BUILD:-false}"
is_pull_request="${IS_PULL_REQUEST:-false}"
auto_submit="${AUTO_SUBMIT:-false}"
expo_account="${EXPO_ACCOUNT:?EXPO_ACCOUNT is required}"
expo_project_slug="${EXPO_PROJECT_SLUG:?EXPO_PROJECT_SLUG is required}"
output_file="${GITHUB_OUTPUT:-/dev/stdout}"
script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../../scripts/ci-report.sh
source "$script_directory/../../scripts/ci-report.sh"
command_output="$(mktemp)"
trap 'rm -f "$command_output"' EXIT

case "$PLATFORM" in
  ios | android) ;;
  *)
    echo "::error::Unsupported platform: $PLATFORM (expected ios or android)"
    exit 1
    ;;
esac

# Same command upstream runs: the fingerprint must see the EAS environment's
# variables, because app.config.ts reads them.
run_captured fingerprint "$command_output" \
  eas env:exec --non-interactive "$EAS_ENVIRONMENT" "npx expo-updates fingerprint:generate --platform $PLATFORM"
fingerprint_output="$(cat "$command_output")"
fingerprint="$(printf '%s\n' "$fingerprint_output" | jq -r '.hash // empty' 2>/dev/null || true)"
if [[ -z "$fingerprint" ]]; then
  # env:exec can print its own lines around the command's output; the JSON is the last line.
  fingerprint="$(printf '%s\n' "$fingerprint_output" | grep '^{' | tail -n 1 | jq -r '.hash // empty')"
fi
if [[ -z "$fingerprint" ]]; then
  echo "fingerprint:generate output: $fingerprint_output" >&2
  report_failure fingerprint "No $PLATFORM fingerprint hash in the fingerprint:generate output"
  exit 1
fi
echo "$PLATFORM fingerprint: $fingerprint"

build_json=""
if [[ "$force_build" != "true" ]]; then
  run_captured "build lookup" "$command_output" \
    eas build:list --platform "$PLATFORM" --buildProfile "$PROFILE" --runtimeVersion "$fingerprint" --limit 1 --json --non-interactive
  builds_json="$(cat "$command_output")"
  # A build is reusable while it is queued, running or finished. On PRs it must
  # also stay installable for at least another day (internal builds expire).
  build_json="$(printf '%s' "$builds_json" | jq -c --arg is_pull_request "$is_pull_request" '
    [ .[]
      | select(.status as $status | ["NEW", "IN_QUEUE", "IN_PROGRESS", "FINISHED"] | index($status))
      | select(
          $is_pull_request != "true"
          or (((.expirationDate // "1970-01-01T00:00:00Z") | sub("\\.[0-9]+"; "") | fromdateiso8601) > (now + 86400))
        )
    ] | first // empty')"
fi

did_start_new_build=false
if [[ -n "$build_json" ]]; then
  echo "Existing $PLATFORM build found with matching fingerprint: $(printf '%s' "$build_json" | jq -r '.id')"
else
  if [[ "$force_build" == "true" ]]; then
    echo "Force build requested, starting a new $PLATFORM build..."
  else
    echo "No existing $PLATFORM build found for fingerprint, starting a new build..."
  fi
  build_arguments=(build --profile "$PROFILE" --platform "$PLATFORM" --non-interactive --json --no-wait)
  if [[ "$auto_submit" == "true" ]]; then
    build_arguments+=(--auto-submit)
  fi
  run_captured "build start" "$command_output" eas "${build_arguments[@]}"
  build_json="$(jq -c 'first' "$command_output")"
  did_start_new_build=true
fi

build_id="$(printf '%s' "$build_json" | jq -r '.id // empty')"
build_status="$(printf '%s' "$build_json" | jq -r '.status // empty')"
if [[ -z "$build_id" ]]; then
  echo "eas build output: $build_json" >&2
  report_failure "build start" "eas build returned no $PLATFORM build id"
  exit 1
fi

build_created_at="$(printf '%s' "$build_json" | jq -r '.createdAt // empty')"
build_completed_at=""
if [[ "$build_status" == "FINISHED" ]]; then
  build_completed_at="$(printf '%s' "$build_json" | jq -r '.completedAt // .updatedAt // .createdAt // empty')"
fi

is_pending=false
if [[ "$did_start_new_build" == "true" || "$build_status" != "FINISHED" ]]; then
  is_pending=true
fi

{
  echo "fingerprint=$fingerprint"
  echo "build-id=$build_id"
  echo "build-url=https://expo.dev/accounts/$expo_account/projects/$expo_project_slug/builds/$build_id"
  echo "build-status=$build_status"
  echo "did-start-new-build=$did_start_new_build"
  echo "is-pending=$is_pending"
  echo "build-created-at=$build_created_at"
  echo "build-completed-at=$build_completed_at"
} >> "$output_file"
