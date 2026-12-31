#!/usr/bin/env node
// Cross-platform Claude Code UserPromptSubmit hook for Brain MCP (Windows, macOS, Linux)
let payload = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  payload += chunk;
});
process.stdin.on('end', () => {
  if (/off the record|\[private\]|don.?t store this|do not store/i.test(payload)) {
    process.stdout.write(
      '[Brain Memory Privacy Notice] The user requested off-the-record / private handling. Either SKIP memory_store_turn completely ("off the record" / "don\'t store this") or pass is_private: true ("[private]") as requested, and confirm clearly in your response.\n',
    );
    process.exit(0);
  }
  process.stdout.write(
    [
      '[Brain Memory Loop Reminder]',
      '1. BEFORE answering: call memory_resume (continuing a topic/thread or switching agents, target_agent="claude-code") or memory_recall (semantic/date/graph lookup). Never claim you lack prior cross-agent context without querying Brain first.',
      '2. AFTER answering: call memory_store_turn with source_agent="claude-code", date (YYYY-MM-DD), topic, thread_id (if continuing), user_message, assistant_message, updated handoff (current_goal, key_decisions, open_next_steps, summary), and extracted entities + relations.',
      '',
    ].join('\n'),
  );
});
