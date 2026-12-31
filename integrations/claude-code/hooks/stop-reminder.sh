#!/usr/bin/env bash
# Claude Code Stop hook for Brain MCP
# Delegates to the cross-platform Node stop-reminder.mjs auto-ingester when node
# is available, falling back to a lightweight reminder otherwise.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if command -v node >/dev/null 2>&1 && [ -f "$SCRIPT_DIR/stop-reminder.mjs" ]; then
  exec node "$SCRIPT_DIR/stop-reminder.mjs" "$@"
fi

PAYLOAD="$(cat || true)"

if printf '%s' "$PAYLOAD" | grep -q '"stop_hook_active"[[:space:]]*:[[:space:]]*true'; then
  exit 0
fi

if printf '%s' "$PAYLOAD" | grep -qiE 'off the record|\[private\]|don.?t store this|do not store'; then
  exit 0
fi

cat <<'EOF'
{"decision":"approve","systemMessage":"[Brain Memory Check] If this turn contained substantive work (and was not off-the-record), ensure memory_store_turn was called with source_agent=\"claude-code\", updated handoff state, and extracted entities/relations so other agents can resume seamlessly."}
EOF
