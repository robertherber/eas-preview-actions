#!/usr/bin/env bash

set -euo pipefail

script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf "$temporary_directory"' EXIT

# Fake eas: env:exec prints the fingerprint, build:list prints $MOCK_BUILD_LIST,
# build records its arguments and prints a new build.
cat > "$temporary_directory/eas" <<'EOF'
#!/usr/bin/env bash

set -euo pipefail

case "$1" in
  env:exec)
    echo "Environment variables loaded from the \"development\" environment."
    printf '{"hash":"fingerprint-abc","sources":[]}\n'
    ;;
  build:list)
    if [[ -n "${MOCK_BUILD_LIST_ERROR:-}" ]]; then
      echo "$MOCK_BUILD_LIST_ERROR" >&2
      exit 1
    fi
    printf '%s\n' "$MOCK_BUILD_LIST"
    ;;
  build)
    printf '%s\n' "$*" > "$MOCK_EAS_DIRECTORY/build-arguments"
    printf '[{"id":"new-build","status":"NEW","platform":"IOS","createdAt":"2026-11-26T10:00:00.000Z"}]\n'
    ;;
  *)
    echo "unexpected eas call: $*" >&2
    exit 1
    ;;
esac
EOF
chmod +x "$temporary_directory/eas"

run_build() {
  rm -f "$temporary_directory/build-arguments" "$temporary_directory/output"
  PATH="$temporary_directory:$PATH" \
    MOCK_EAS_DIRECTORY="$temporary_directory" \
    MOCK_BUILD_LIST="${MOCK_BUILD_LIST:-[]}" \
    GITHUB_OUTPUT="$temporary_directory/output" \
    PLATFORM=ios \
    PROFILE=development \
    EAS_ENVIRONMENT=development \
    EXPO_ACCOUNT=my-account \
    EXPO_PROJECT_SLUG=my-app \
    FORCE_BUILD="${FORCE_BUILD:-false}" \
    IS_PULL_REQUEST="${IS_PULL_REQUEST:-true}" \
    AUTO_SUBMIT="${AUTO_SUBMIT:-false}" \
    "$script_directory/fingerprint-build.sh" > "$temporary_directory/stdout"
}

expect_output() {
  local expected_line="$1"
  if ! grep -qxF "$expected_line" "$temporary_directory/output"; then
    echo "Expected output line '$expected_line', got:" >&2
    cat "$temporary_directory/output" >&2
    exit 1
  fi
}

next_month="$(date -u -d '+30 days' '+%Y-%m-%dT%H:%M:%S.000Z' 2>/dev/null || date -u -v+30d '+%Y-%m-%dT%H:%M:%S.000Z')"
in_one_hour="$(date -u -d '+1 hour' '+%Y-%m-%dT%H:%M:%S.000Z' 2>/dev/null || date -u -v+1H '+%Y-%m-%dT%H:%M:%S.000Z')"

# A finished build that stays valid is reused, and nothing is built.
MOCK_BUILD_LIST="[{\"id\":\"existing-build\",\"status\":\"FINISHED\",\"expirationDate\":\"$next_month\",\"createdAt\":\"2026-11-20T13:30:00.000Z\",\"updatedAt\":\"2026-11-20T14:03:00.000Z\"}]" run_build
expect_output "build-completed-at=2026-11-20T14:03:00.000Z"
expect_output "build-created-at=2026-11-20T13:30:00.000Z"
expect_output "fingerprint=fingerprint-abc"
expect_output "build-id=existing-build"
expect_output "did-start-new-build=false"
expect_output "is-pending=false"
expect_output "build-url=https://expo.dev/accounts/my-account/projects/my-app/builds/existing-build"
if [[ -e "$temporary_directory/build-arguments" ]]; then
  echo "Expected no new build when a valid one exists" >&2
  exit 1
fi

# A reused build that is still running is reported as pending so the job waits for it.
MOCK_BUILD_LIST="[{\"id\":\"running-build\",\"status\":\"IN_PROGRESS\",\"expirationDate\":\"$next_month\"}]" run_build
expect_output "build-id=running-build"
expect_output "did-start-new-build=false"
expect_output "is-pending=true"

# No build for the fingerprint starts one without waiting.
MOCK_BUILD_LIST="[]" run_build
expect_output "build-id=new-build"
expect_output "did-start-new-build=true"
expect_output "is-pending=true"
expect_output "build-created-at=2026-11-26T10:00:00.000Z"
expect_output "build-completed-at="

if [[ "$(cat "$temporary_directory/build-arguments")" != "build --profile development --platform ios --non-interactive --json --no-wait" ]]; then
  echo "Unexpected build arguments: $(cat "$temporary_directory/build-arguments")" >&2
  exit 1
fi

# Errored builds are not reused.
MOCK_BUILD_LIST="[{\"id\":\"errored-build\",\"status\":\"ERRORED\",\"expirationDate\":\"$next_month\"}]" run_build
expect_output "build-id=new-build"

# On PRs a build expiring within a day is rebuilt; off PRs it is reused.
MOCK_BUILD_LIST="[{\"id\":\"expiring-build\",\"status\":\"FINISHED\",\"expirationDate\":\"$in_one_hour\"}]" run_build
expect_output "build-id=new-build"
MOCK_BUILD_LIST="[{\"id\":\"expiring-build\",\"status\":\"FINISHED\",\"expirationDate\":\"$in_one_hour\"}]" IS_PULL_REQUEST=false run_build
expect_output "build-id=expiring-build"

# Force build ignores existing builds; auto-submit is passed through.
MOCK_BUILD_LIST="[{\"id\":\"existing-build\",\"status\":\"FINISHED\",\"expirationDate\":\"$next_month\"}]" FORCE_BUILD=true AUTO_SUBMIT=true run_build
expect_output "build-id=new-build"
expect_output "did-start-new-build=true"
if [[ "$(cat "$temporary_directory/build-arguments")" != *"--auto-submit"* ]]; then
  echo "Expected --auto-submit to be passed" >&2
  exit 1
fi

# A failing eas command shows its error, fails, and reports its stage.
export EAS_FAILURE_FILE="$temporary_directory/failure"
if lookup_output="$(MOCK_BUILD_LIST_ERROR="Error: GraphQL request failed: 502" run_build 2>&1)"; then
  echo "Expected a failed build lookup to fail" >&2
  exit 1
fi
lookup_output="$lookup_output$(cat "$temporary_directory/stdout")"
if [[ "$lookup_output" != *"Error: GraphQL request failed: 502"* || "$lookup_output" != *"::error title=build lookup::Error: GraphQL request failed: 502"* ]]; then
  echo "Expected the build lookup error and its annotation, got: $lookup_output" >&2
  exit 1
fi
if [[ "$(cat "$EAS_FAILURE_FILE")" != $'build lookup\tError: GraphQL request failed: 502' ]]; then
  echo "Expected the failure file to name the stage and cause" >&2
  exit 1
fi

echo "fingerprint-build tests passed"
