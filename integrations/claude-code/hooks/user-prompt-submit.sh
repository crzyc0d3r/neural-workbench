#!/usr/bin/env bash
# Claude Code fallback for installations without Node.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if command -v node >/dev/null 2>&1 && [ -f "$SCRIPT_DIR/user-prompt-submit.mjs" ]; then
  exec node "$SCRIPT_DIR/user-prompt-submit.mjs" "$@"
fi

PAYLOAD="$(cat || true)"
if grep -qiE '"(is_subagent|isSubagent)"[[:space:]]*:[[:space:]]*true|"(subagentType|subagent_type)"[[:space:]]*:[[:space:]]*"[^"]' <<<"$PAYLOAD"; then
  exit 0
fi
if grep -qiE 'off[[:space:]-]+the[[:space:]-]+record|don.?t store this|do not store|not stored in brain' <<<"$PAYLOAD"; then
  echo '[Brain Memory Privacy Notice] Skip memory_store_turn and all other persistence for this turn. Confirm that you skipped it.'
  exit 0
fi
if grep -qiE '\[private\]|"(is_private|isPrivate)"[[:space:]]*:[[:space:]]*true' <<<"$PAYLOAD"; then
  echo '[Brain Memory Privacy Notice] Store only with memory_store_turn and is_private: true. If unavailable, skip storage. Confirm how it was handled.'
  exit 0
fi

cat <<'EOF'
[Brain Memory Loop Reminder — brain-memory skill (claude-code)]
Before answering, call memory_resume for continuation (target_agent="claude-code") or memory_recall for prior context, including plaud, email, mcp, conversation, code, agent_run and note.
Check Brain MCP tools/list schemas (14 tools on current servers). When available, see brain://guide and the brain-loop, brain-resume and brain-code prompts. On older servers use only advertised tools and fields, omit mode for classic graph search, and report gaps.
Use memory_graph_query for evidence, memory_list_timeline for history, memory_update_handoff for thread state and memory_manage only for requested changes.
For code, select a machine via workspace_list and check workspace_sync_status. With workspace_id use code_graph_query for overview, context, impact, dependencies, trace (node_id to target_id), flows or changes (base_id or changed_paths). Verify evidence with code_get_file, code_get_symbol and code_get_source for documents, images and transcripts.
Preview code_rename with workspace_id, node_id, new_name and apply=false. Only on explicit approval may an admin use apply=true with expected_snapshot_id from the preview. This changes a synced snapshot. Local files stay unchanged.
After answering, call memory_store_turn with source_agent="claude-code", date (UTC YYYY-MM-DD), topic, continuing thread_id, user_message, assistant_message, handoff (current_goal, key_decisions, open_next_steps, summary), entities and relations.
EOF
