#!/usr/bin/env bash
# For a failed job's notifications: writes stage, cause (the last line
# report_failure in ci-report.sh recorded) and job-url (this job's log, or the
# run when the token cannot read Actions) to $GITHUB_OUTPUT.

set -euo pipefail

failure_file="${EAS_FAILURE_FILE:-${RUNNER_TEMP:-/tmp}/eas-failure}"
stage=""
cause=""
if [[ -s "$failure_file" ]]; then
  last_failure="$(tail -n 1 "$failure_file")"
  stage="${last_failure%%$'\t'*}"
  cause="${last_failure#*$'\t'}"
fi

run_attempt="${GITHUB_RUN_ATTEMPT:-1}"
run_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${run_attempt}"
job_url=""
if [[ -n "${GITHUB_TOKEN:-}" && -n "${RUNNER_NAME:-}" ]]; then
  # Needs actions: read; any failure here falls back to the run link.
  job_url="$(curl -fsS \
    -H "Authorization: Bearer $GITHUB_TOKEN" \
    -H "Accept: application/vnd.github+json" \
    "${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${run_attempt}/jobs?per_page=100" |
    jq -r --arg runner "$RUNNER_NAME" 'first(.jobs[] | select(.runner_name == $runner and .status != "completed") | .html_url) // empty')" || job_url=""
fi

{
  echo "stage=${stage:-job}"
  echo "cause=${cause:-see the job log}"
  echo "job-url=${job_url:-$run_url}"
} >> "${GITHUB_OUTPUT:-/dev/stdout}"
