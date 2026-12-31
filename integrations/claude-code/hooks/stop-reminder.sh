#!/usr/bin/env bash
# Claude Code Stop hook for Brain MCP
# Reminds Claude Code to persist the completed turn via memory_store_turn
# if it has not already done so, while avoiding infinite stop-hook loops.
set -euo pipefail

PAYLOAD="$(cat || true)"

# Avoid infinite Stop hook loops if Claude Code already re-ran after a Stop hook
if printf '%s' "$PAYLOAD" | grep -q '"stop_hook_active"[[:space:]]*:[[:space:]]*true'; then
  exit 0
fi

# Extract transcript_path if provided and check if memory_store_turn was already called
# or if the user invoked the privacy escape hatch near the end of the transcript.
TRANSCRIPT_PATH=""
if command -v node >/dev/null 2>&1; then
  TRANSCRIPT_PATH="$(printf '%s' "$PAYLOAD" | node -e '
    let s = "";
    process.stdin.on("data", c => s += c);
    process.stdin.on("end", () => {
      try {
        const obj = JSON.parse(s || "{}");
        if (obj.transcript_path) process.stdout.write(String(obj.transcript_path));
      } catch {}
    });
  ' 2>/dev/null || true)"
fi

if [ -n "$TRANSCRIPT_PATH" ] && [ -f "$TRANSCRIPT_PATH" ]; then
  RECENT="$(tail -n 30 "$TRANSCRIPT_PATH" 2>/dev/null || true)"
  if printf '%s' "$RECENT" | grep -q 'memory_store_turn'; then
    exit 0
  fi
  if printf '%s' "$RECENT" | grep -qiE 'off the record|\[private\]|don.?t store this|do not store'; then
    exit 0
  fi
fi

# Emit a gentle, non-blocking reminder on stderr / stdout JSON systemMessage
cat <<'EOF'
{"decision":"approve","systemMessage":"[Brain Memory Check] If this turn contained substantive work (and was not off-the-record), ensure memory_store_turn was called with source_agent=\"claude-code\", updated handoff state, and extracted entities/relations so other agents can resume seamlessly."}
EOF
