#!/usr/bin/env bash
# Brain Universal Cross-Agent Connector Wrapper
# Delegates to scripts/brain-connect.mjs (Node 22+ required, zero npm dependencies).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 22) is required to run brain-connect.mjs." >&2
  exit 1
fi

exec node "${SCRIPT_DIR}/brain-connect.mjs" "$@"
