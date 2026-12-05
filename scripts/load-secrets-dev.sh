#!/usr/bin/env bash
# Diskless secret loader for local Dev Mac (uses gcloud ADC — zero local .env files).
# Usage: eval "$(./scripts/load-secrets-dev.sh)"   OR   ./scripts/load-secrets-dev.sh -- <command...>
set -euo pipefail

SECRET_NAME="${SUPERPI_SECRET_DEV:-superpi-dev}"
PROJECT_ID="${GCP_PROJECT_ID:-$(gcloud config get-value project 2>/dev/null)}"

if [[ -z "${PROJECT_ID}" || "${PROJECT_ID}" == "(unset)" ]]; then
  echo "ERROR: Set GCP_PROJECT_ID or run 'gcloud config set project <PROJECT_ID>'." >&2
  exit 1
fi

PAYLOAD="$(gcloud secrets versions access latest --secret="${SECRET_NAME}" --project="${PROJECT_ID}")"

if [[ "${1:-}" == "--" ]]; then
  shift
  # Export secrets strictly in child process memory without touching disk (macOS Bash 3.2 compatible)
  while IFS= read -r line; do
    [[ -z "${line}" || "${line}" =~ ^[[:space:]]*# ]] && continue
    key="${line%%=*}"
    val="${line#*=}"
    export "${key}=${val}"
  done <<< "${PAYLOAD}"
  exec "$@"
else
  # Output safe export lines for eval in current shell
  while IFS= read -r line; do
    [[ -z "${line}" || "${line}" =~ ^[[:space:]]*# ]] && continue
    key="${line%%=*}"
    val="${line#*=}"
    printf 'export %s=%q\n' "${key}" "${val}"
  done <<< "${PAYLOAD}"
fi
