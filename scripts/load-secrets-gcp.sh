#!/usr/bin/env bash
# Diskless secret loader for GCP Control Plane VM (uses VM Service Account via Metadata Server).
# Writes ONLY into RAM-backed tmpfs (/run/superpi) with 0600 permissions — never touches disk.
set -euo pipefail

SECRET_NAME="${1:-superpi-prod-core}"
RUNTIME_DIR="${SUPERPI_RUNTIME_DIR:-/run/superpi}"
OUT_FILE="${RUNTIME_DIR}/${SECRET_NAME}.env"

# Resolve project ID automatically from GCP Metadata Server if not explicitly set
PROJECT_ID="${GCP_PROJECT_ID:-$(curl -fsS -H "Metadata-Flavor: Google" \
  "http://metadata.google.internal/computeMetadata/v1/project/project-id")}"

# Ensure target directory is RAM-backed tmpfs
if ! df -T "${RUNTIME_DIR}" 2>/dev/null | awk 'NR==2 {print $2}' | grep -qx "tmpfs"; then
  echo "ERROR: ${RUNTIME_DIR} is not mounted on tmpfs. Refusing to write secrets to disk." >&2
  exit 1
fi

TOKEN="$(curl -fsS -H "Metadata-Flavor: Google" \
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token" \
  | python3 -c 'import sys, json; print(json.load(sys.stdin)["access_token"])')"

umask 077
curl -fsS -H "Authorization: Bearer ${TOKEN}" \
  "https://secretmanager.googleapis.com/v1/projects/${PROJECT_ID}/secrets/${SECRET_NAME}/versions/latest:access" \
  | python3 -c 'import sys, json, base64; print(base64.b64decode(json.load(sys.stdin)["payload"]["data"]).decode(), end="")' \
  > "${OUT_FILE}"

chmod 600 "${OUT_FILE}"
echo "Loaded ${SECRET_NAME} into tmpfs (${OUT_FILE}, mode 600)."
