#!/usr/bin/env bash
# Claude Code UserPromptSubmit hook for Brain MCP
# Reads hook payload JSON from stdin and injects a lightweight reminder cue
# so Claude Code always runs the Brain 3-phase memory loop.
set -euo pipefail

PAYLOAD="$(cat || true)"

# Detect privacy escape hatch phrases in the user prompt (case-insensitive)
if printf '%s' "$PAYLOAD" | grep -qiE 'off the record|\[private\]|don.?t store this|do not store'; then
  cat <<'EOF'
[Brain Memory Privacy Notice] The user requested off-the-record / private handling. Either SKIP memory_store_turn completely ("off the record" / "don't store this") or pass is_private: true ("[private]") as requested, and confirm clearly in your response.
EOF
  exit 0
fi

cat <<'EOF'
[Brain Memory Loop Reminder]
1. BEFORE answering: call memory_resume (continuing a topic/thread or switching agents, target_agent="claude-code") or memory_recall (semantic/date/graph lookup; supports memory_type="plaud"|"email"|"mcp"|"conversation", plus code_graph_query/code_get_file/workspace_list for cross-Spark code). Never claim you lack prior cross-agent, Plaud, or email context without querying Brain first.
2. AFTER answering: call memory_store_turn with source_agent="claude-code", date (YYYY-MM-DD), topic, thread_id (if continuing), user_message, assistant_message, updated handoff (current_goal, key_decisions, open_next_steps, summary), and extracted entities + relations.
EOF
