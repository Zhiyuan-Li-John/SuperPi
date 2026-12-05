#!/usr/bin/env bash
# Interactive, diskless uploader for SuperPi GCP Secret Manager bundles.
# - Reads keys with hidden input (never echoed, never saved in shell history or on disk)
# - Auto-generates strong random internal auth & encryption keys
# - Automatically destroys previous secret versions to stay within $0/month Always Free (<= 6 active versions)
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.local/google-cloud-sdk/bin:${PATH}"
export CLOUDSDK_CONFIG="${CLOUDSDK_CONFIG:-${HOME}/.gcloud}"

PROJECT_ID="${GCP_PROJECT_ID:-$(gcloud config get-value project 2>/dev/null)}"
if [[ -z "${PROJECT_ID}" || "${PROJECT_ID}" == "(unset)" ]]; then
  echo "ERROR: No GCP project set. Run: gcloud config set project <PROJECT_ID>" >&2
  exit 1
fi

echo "Target GCP Project: ${PROJECT_ID}"
echo "Input is hidden (no characters will appear while pasting). Press Enter after each key."
echo

read -r -s -p "1/4 Paste OPENAI_API_KEY (prod): " OPENAI_PROD; echo
if [[ -z "${OPENAI_PROD}" ]]; then
  echo "ERROR: OPENAI_API_KEY (prod) cannot be empty." >&2
  exit 1
fi

read -r -s -p "2/4 Paste OPENAI_API_KEY (dev, press Enter to reuse prod key): " OPENAI_DEV; echo
OPENAI_DEV="${OPENAI_DEV:-${OPENAI_PROD}}"

read -r -s -p "3/4 Paste DEEPSEEK_API_KEY (prod): " DEEPSEEK_PROD; echo
if [[ -z "${DEEPSEEK_PROD}" ]]; then
  echo "ERROR: DEEPSEEK_API_KEY (prod) cannot be empty." >&2
  exit 1
fi

read -r -s -p "4/4 Paste DEEPSEEK_API_KEY (dev, press Enter to reuse prod key): " DEEPSEEK_DEV; echo
DEEPSEEK_DEV="${DEEPSEEK_DEV:-${DEEPSEEK_PROD}}"

# Auto-generate strong internal tokens/keys in memory
PI_ENV_AUTH_TOKEN="$(openssl rand -hex 32)"
BACKUP_ENCRYPTION_KEY="$(openssl rand -base64 32)"
BROWSER_STATE_ENCRYPTION_KEY="$(openssl rand -base64 32)"

upload_and_prune() {
  local secret_name="$1"
  local payload="$2"

  echo "Updating secret '${secret_name}'..."
  local new_ver
  new_ver="$(printf '%s\n' "${payload}" \
    | gcloud secrets versions add "${secret_name}" \
        --data-file=- \
        --project="${PROJECT_ID}" \
        --format="value(name)" \
    | awk -F/ '{print $NF}')"

  # Destroy all older non-destroyed versions to keep active versions <= 6 ($0/month free tier)
  local old_versions
  old_versions="$(gcloud secrets versions list "${secret_name}" \
    --project="${PROJECT_ID}" \
    --filter="state!=DESTROYED" \
    --format="value(name)" \
    | awk -F/ '{print $NF}')"

  for ver in ${old_versions}; do
    if [[ "${ver}" != "${new_ver}" ]]; then
      gcloud secrets versions destroy "${ver}" \
        --secret="${secret_name}" \
        --project="${PROJECT_ID}" \
        --quiet >/dev/null
    fi
  done
  echo "  -> Active version is now #${new_ver} (older versions destroyed)."
}

PROD_CORE_PAYLOAD="$(cat <<EOF
APP_ENV=production
DRY_RUN=false
LOG_LEVEL=INFO
MAX_DAILY_COST_USD=5
LLM_PROVIDER=openai
OPENAI_API_KEY=${OPENAI_PROD}
DEEPSEEK_API_KEY=${DEEPSEEK_PROD}
PI_ENV_HOST=superpi-mini
PI_ENV_PORT=22
PI_ENV_AUTH_TOKEN=${PI_ENV_AUTH_TOKEN}
BACKUP_ENCRYPTION_KEY=${BACKUP_ENCRYPTION_KEY}
EOF
)"

PROD_BROWSER_PAYLOAD="$(cat <<EOF
APP_ENV=production
BROWSER_STATE_ENCRYPTION_KEY=${BROWSER_STATE_ENCRYPTION_KEY}
EOF
)"

DEV_PAYLOAD="$(cat <<EOF
APP_ENV=local
DRY_RUN=true
LOG_LEVEL=DEBUG
MAX_DAILY_COST_USD=2
LLM_PROVIDER=openai
OPENAI_API_KEY=${OPENAI_DEV}
DEEPSEEK_API_KEY=${DEEPSEEK_DEV}
PI_ENV_HOST=superpi-mini
PI_ENV_PORT=22
PI_ENV_AUTH_TOKEN=${PI_ENV_AUTH_TOKEN}
EOF
)"

upload_and_prune "superpi-prod-core" "${PROD_CORE_PAYLOAD}"
upload_and_prune "superpi-prod-browser" "${PROD_BROWSER_PAYLOAD}"
upload_and_prune "superpi-dev" "${DEV_PAYLOAD}"

# Clear sensitive variables from memory
unset OPENAI_PROD OPENAI_DEV DEEPSEEK_PROD DEEPSEEK_DEV
unset PI_ENV_AUTH_TOKEN BACKUP_ENCRYPTION_KEY BROWSER_STATE_ENCRYPTION_KEY
unset PROD_CORE_PAYLOAD PROD_BROWSER_PAYLOAD DEV_PAYLOAD

echo
echo "Done! All 3 secrets updated (3 active versions total = \$0/month Always Free)."
echo "Stored key names in superpi-dev (values hidden):"
gcloud secrets versions access latest --secret="superpi-dev" --project="${PROJECT_ID}" \
  | awk -F= '/^[A-Za-z0-9_]+=/ {print "  - " $1}'
