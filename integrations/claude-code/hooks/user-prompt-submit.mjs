#!/usr/bin/env node
/**
 * Cross-platform Brain Memory pre-turn hook (Claude Code, Codex, Grok CLI, Cursor, Gemini CLI).
 *
 * Aligns every turn with the `brain-memory` skill & 3-phase Brain MCP loop, while emitting
 * the exact stdout schema expected by each agent harness:
 *   - Claude Code / Codex (`UserPromptSubmit`): plain-text reminder cue on stdout
 *   - Grok CLI (`UserPromptSubmit`, including Claude-compat mode): exits 0 cleanly (Grok discards allowing stdout)
 *   - Gemini CLI (`BeforeAgent`): JSON `{ "hookSpecificOutput": { "hookEventName": "BeforeAgent", "additionalContext": "..." } }`
 *   - Cursor (`beforeSubmitPrompt` v1): JSON `{ "continue": true }`
 */

function parseAgentArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--agent' && argv[i + 1]) return argv[i + 1].toLowerCase();
    if (argv[i].startsWith('--agent=')) return argv[i].slice('--agent='.length).toLowerCase();
  }
  return 'claude-code';
}

const configuredAgent = parseAgentArg(process.argv.slice(2));

let payload = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  payload += chunk;
});
process.stdin.on('end', () => {
  let obj = {};
  try {
    obj = JSON.parse(payload || '{}');
  } catch {
    obj = {};
  }

  // Detect Grok CLI even when invoked via ~/.claude/settings.json compatibility layer
  const isGrokRuntime =
    configuredAgent === 'grok' ||
    typeof obj.hookEventName === 'string' ||
    Boolean(process.env.GROK_HOOK_EVENT);

  // Skip subagent turns
  if (obj.subagentType || obj.is_subagent) {
    if (configuredAgent === 'cursor') process.stdout.write('{"continue":true}\n');
    else if (configuredAgent === 'gemini-cli') process.stdout.write('{}\n');
    process.exit(0);
  }

  const effectiveAgent = isGrokRuntime ? 'grok' : configuredAgent;
  const isPrivate = /off the record|\[private\]|don.?t store this|do not store/i.test(payload);

  const message = isPrivate
    ? `[Brain Memory Privacy Notice (brain-memory skill)] The user requested off-the-record / private handling. Either SKIP memory_store_turn completely ("off the record" / "don't store this") or pass is_private: true ("[private]") as requested, and confirm clearly in your response.`
    : [
        `[Brain Memory Loop Reminder — brain-memory skill (${effectiveAgent})]`,
        `1. BEFORE answering: call memory_resume (continuing a topic/thread or switching agents, target_agent="${effectiveAgent}") or memory_recall (semantic/date/graph lookup). Never claim you lack prior cross-agent context without querying Brain first.`,
        `2. AFTER answering: call memory_store_turn with source_agent="${effectiveAgent}", date (YYYY-MM-DD), topic, thread_id (if continuing), user_message, assistant_message, updated handoff (current_goal, key_decisions, open_next_steps, summary), and extracted entities + relations.`,
      ].join('\n');

  if (isGrokRuntime) {
    // Grok UserPromptSubmit discards stdout on allow and loads ~/.grok/rules/brain-memory.md + skill
    process.exit(0);
  }

  if (effectiveAgent === 'cursor') {
    process.stdout.write(JSON.stringify({ continue: true }) + '\n');
    process.exit(0);
  }

  if (effectiveAgent === 'gemini-cli') {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'BeforeAgent',
          additionalContext: message,
        },
      }) + '\n',
    );
    process.exit(0);
  }

  // Claude Code & Codex UserPromptSubmit: plain text stdout is injected as turn reminder context
  process.stdout.write(message + '\n');
});
