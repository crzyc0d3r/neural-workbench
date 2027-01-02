#!/usr/bin/env bash
# Claude Code fallback for installations without Node.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if command -v node >/dev/null 2>&1 && [ -f "$SCRIPT_DIR/stop-reminder.mjs" ] && [ -f "$SCRIPT_DIR/user-prompt-submit.mjs" ]; then
  exec node "$SCRIPT_DIR/stop-reminder.mjs" "$@"
fi

PAYLOAD="$(cat || true)"
if grep -qiE '"(stop_hook_active|stopHookActive|is_subagent|isSubagent|is_private|isPrivate)"[[:space:]]*:[[:space:]]*true|"(subagentType|subagent_type)"[[:space:]]*:[[:space:]]*"[^"]' <<<"$PAYLOAD"; then
  exit 0
fi
if grep -qiE 'off[[:space:]-]+the[[:space:]-]+record|\[private\]|don.?t store this|do not store|not stored in brain|memory_store_turn' <<<"$PAYLOAD"; then
  exit 0
fi

cat <<'EOF'
{"decision":"approve","systemMessage":"[Brain Memory Check] For public substantive turns check memory_store_turn with source_agent=\"claude-code\", updated handoff, entities and relations. Skip off-the-record turns. Keep private turns private. Next turn use memory_resume or memory_recall. Check MCP tools/list schemas (14 tools on current servers). When available, see brain://guide and the brain-loop, brain-resume and brain-code prompts. On older servers use advertised tools only, omit mode for classic graph search and report gaps. Use memory_graph_query, memory_list_timeline, memory_update_handoff and requested memory_manage actions as needed. Check workspace_list and workspace_sync_status. With workspace_id use code_graph_query for overview, context, impact, dependencies, trace, flows or changes. Verify with code_get_file, code_get_symbol and code_get_source. Preview code_rename first. Only on explicit approval may an admin use apply=true with expected_snapshot_id from the preview."}
EOF
