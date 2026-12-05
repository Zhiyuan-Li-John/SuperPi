#!/usr/bin/env bash
# Blocks Docker containers on the GCP VM from reaching GCP Metadata Server (169.254.169.254),
# preventing containerized workloads from stealing the VM's Service Account token.
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run as root: sudo $0" >&2
  exit 1
fi

if ! iptables -L DOCKER-USER -n >/dev/null 2>&1; then
  echo "DOCKER-USER chain not found (Docker not installed yet). Run this after installing Docker." >&2
  exit 0
fi

if ! iptables -C DOCKER-USER -d 169.254.169.254/32 -j DROP 2>/dev/null; then
  iptables -I DOCKER-USER 1 -d 169.254.169.254/32 -j DROP
  echo "Blocked Docker containers from accessing GCP Metadata Server (169.254.169.254)."
else
  echo "Rule already present: DOCKER-USER blocks 169.254.169.254/32."
fi
