#!/usr/bin/env node
/**
 * Cross-platform Brain Memory turn-end / Stop hook (Claude Code, Codex, Grok CLI, Cursor, Gemini CLI).
 *
 * Checks whether `memory_store_turn` was already called (via `lastAssistantMessage` or
 * `transcript_path`) or whether the user invoked the privacy escape hatch, and emits
 * harness-valid non-blocking output without ever causing infinite stop loops.
 */
import fs from 'node:fs';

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

  const isGrokRuntime =
    configuredAgent === 'grok' ||
    typeof obj.hookEventName === 'string' ||
    Boolean(process.env.GROK_HOOK_EVENT);
  const effectiveAgent = isGrokRuntime ? 'grok' : configuredAgent;

  const emitCleanExit = () => {
    if (effectiveAgent === 'gemini-cli' || effectiveAgent === 'cursor') {
      process.stdout.write('{}\n');
    }
    process.exit(0);
  };

  // Never loop if a stop hook already fired this turn, or inside a subagent, or on session teardown
  if (
    obj.stop_hook_active === true ||
    obj.stopHookActive === true ||
    Boolean(obj.subagentType) ||
    (typeof obj.reason === 'string' && obj.reason !== 'end_turn')
  ) {
    emitCleanExit();
  }

  // Check inline lastAssistantMessage if provided by harness
  if (typeof obj.lastAssistantMessage === 'string') {
    if (
      obj.lastAssistantMessage.includes('memory_store_turn') ||
      /off the record|\[private\]|not stored in brain/i.test(obj.lastAssistantMessage)
    ) {
      emitCleanExit();
    }
  }

  const transcriptPath = typeof obj.transcript_path === 'string' ? obj.transcript_path : '';
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const stat = fs.statSync(transcriptPath);
      const readLen = Math.min(stat.size, 64 * 1024);
      const fd = fs.openSync(transcriptPath, 'r');
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, Math.max(0, stat.size - readLen));
      fs.closeSync(fd);
      const tail = buf.toString('utf8').split('\n').slice(-35).join('\n');
      if (tail.includes('memory_store_turn')) {
        emitCleanExit();
      }
      if (/off the record|\[private\]|don.?t store this|do not store/i.test(tail)) {
        emitCleanExit();
      }
    } catch {
      // ignore transcript read errors
    }
  }

  // Grok CLI & Cursor & Gemini CLI: allow stop cleanly without invalid decision keys
  if (isGrokRuntime || effectiveAgent === 'cursor' || effectiveAgent === 'gemini-cli') {
    emitCleanExit();
  }

  // Claude Code & Codex: emit non-blocking approve + systemMessage reminder referencing brain-memory skill
  process.stdout.write(
    JSON.stringify({
      decision: 'approve',
      systemMessage: `[Brain Memory Check — brain-memory skill] If this turn contained substantive work (and was not off-the-record), ensure memory_store_turn was called with source_agent="${effectiveAgent}", updated handoff state, and extracted entities/relations so other agents can resume seamlessly.`,
    }) + '\n',
  );
});
