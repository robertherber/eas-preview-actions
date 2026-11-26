#!/usr/bin/env bash
# Failure reporting for the EAS dev-client steps. Source it, then:
#
#   report_failure <stage> <cause> [markdown link...]
#     ::error annotation titled with the stage, a step summary section, and a
#     "stage<TAB>cause" line in $EAS_FAILURE_FILE for the PR comment.
#   run_captured <stage> <stdout-file> <command...>
#     Runs the command with stdout captured to the file (for --json output) and
#     stderr shown as it is. On failure it also prints the captured stdout and
#     reports the failure with the last error-looking line as the cause. It
#     returns the command's exit status, so `set -e` callers still stop.

EAS_FAILURE_FILE="${EAS_FAILURE_FILE:-${RUNNER_TEMP:-/tmp}/eas-failure}"

# Workflow command data must have %, CR and LF escaped; properties also : and ,.
escape_annotation_data() {
  local value="$1"
  value="${value//'%'/'%25'}"
  value="${value//$'\r'/'%0D'}"
  value="${value//$'\n'/'%0A'}"
  printf '%s' "$value"
}

escape_annotation_property() {
  local value
  value="$(escape_annotation_data "$1")"
  value="${value//':'/'%3A'}"
  value="${value//','/'%2C'}"
  printf '%s' "$value"
}

report_failure() {
  local stage="$1"
  local cause="$2"
  shift 2
  local one_line_cause
  one_line_cause="$(printf '%s' "$cause" | tr '\r\n\t' '   ' | sed 's/  */ /g' | cut -c1-300)"
  echo "::error title=$(escape_annotation_property "$stage")::$(escape_annotation_data "$one_line_cause")"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    {
      echo "### ❌ ${stage} failed"
      echo
      echo "${one_line_cause}"
      echo
      local link
      for link in "$@"; do
        echo "- ${link}"
      done
      echo
    } >> "$GITHUB_STEP_SUMMARY"
  fi
  printf '%s\t%s\n' "$stage" "$one_line_cause" >> "$EAS_FAILURE_FILE"
}

# The most useful line of a failed command's output: the last one that looks
# like an error, else the last non-empty one.
failure_cause() {
  local output_file="$1"
  local cause
  # A literal ESC: BSD sed does not understand \x1b.
  local ansi_escape=$'s/\x1b\\[[0-9;]*m//g'
  cause="$(sed "$ansi_escape" "$output_file" | grep -iE 'error|failed|cannot|could not|not found|invalid' | grep -v '^[[:space:]]*$' | tail -n 1 || true)"
  if [[ -z "$cause" ]]; then
    cause="$(sed "$ansi_escape" "$output_file" | grep -v '^[[:space:]]*$' | tail -n 1 || true)"
  fi
  printf '%s' "$cause" | sed 's/^[[:space:]]*//'
}

run_captured() {
  local stage="$1"
  local stdout_file="$2"
  shift 2
  local stderr_file
  stderr_file="$(mktemp)"
  local exit_status=0
  "$@" > "$stdout_file" 2> "$stderr_file" || exit_status=$?
  # stderr always goes to the log: progress and warnings, and the error itself on failure.
  cat "$stderr_file" >&2
  if ((exit_status != 0)); then
    echo "--- stdout of the failed command ($*) ---" >&2
    cat "$stdout_file" >&2
    echo "--- end of stdout ---" >&2
    local cause
    cause="$(failure_cause "$stderr_file")"
    if [[ -z "$cause" ]]; then
      cause="$(failure_cause "$stdout_file")"
    fi
    report_failure "$stage" "${cause:-$1 exited with status $exit_status}"
  fi
  rm -f "$stderr_file"
  return "$exit_status"
}
