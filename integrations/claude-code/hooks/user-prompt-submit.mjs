#!/usr/bin/env node
/**
 * Cross-platform Brain Memory pre-turn hook (Claude Code, Codex, Grok CLI, Cursor, Gemini CLI).
 *
 * 1. Caches incoming prompt metadata (prompt text, cwd, privacy flag) under ~/.cache/brain-hooks/
 *    so the turn-end Stop hook can perform idempotent fallback ingestion even on harnesses that
 *    do not pass transcript_path on Stop (such as Cursor beforeSubmitPrompt -> stop).
 * 2. Emits the exact stdout schema expected by each agent harness:
 *    - Claude Code / Codex (`UserPromptSubmit`): plain-text reminder cue on stdout
 *    - Grok CLI (`UserPromptSubmit`, including Claude-compat mode): exits 0 cleanly (Grok discards allowing stdout)
 *    - Gemini CLI (`BeforeAgent`): JSON `{ "hookSpecificOutput": { "hookEventName": "BeforeAgent", "additionalContext": "..." } }`
 *    - Cursor (`beforeSubmitPrompt` v1): JSON `{ "continue": true }`
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const opts = { agent: 'claude-code', url: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--agent' && argv[i + 1]) opts.agent = argv[++i].toLowerCase();
    else if (a.startsWith('--agent=')) opts.agent = a.slice('--agent='.length).toLowerCase();
    else if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a.startsWith('--url=')) opts.url = a.slice('--url='.length);
  }
  return opts;
}

function extractPromptText(obj) {
  const candidates = [
    obj.prompt,
    obj.user_prompt,
    obj.userPrompt,
    obj.user_message,
    obj.userMessage,
    obj.message,
    obj.input,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

function extractSessionKey(obj, cwd) {
  const raw =
    obj.session_id ||
    obj.sessionId ||
    obj.conversation_id ||
    obj.conversationId ||
    obj.thread_id ||
    obj.threadId ||
    '';
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return `cwd-${crypto.createHash('sha1').update(String(cwd || 'default')).digest('hex').slice(0, 12)}`;
}

function cachePendingPrompt(agent, obj, isPrivate) {
  try {
    const cwd =
      (typeof obj.cwd === 'string' && obj.cwd) ||
      (Array.isArray(obj.workspace_roots) && typeof obj.workspace_roots[0] === 'string' && obj.workspace_roots[0]) ||
      process.cwd();
    const sessionKey = extractSessionKey(obj, cwd);
    const prompt = extractPromptText(obj);
    if (!prompt && !isPrivate) return;

    const cacheDir = path.join(os.homedir(), '.cache', 'brain-hooks');
    fs.mkdirSync(cacheDir, { recursive: true });
    const safeKey = sessionKey.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96);
    const target = path.join(cacheDir, `pending-${agent}-${safeKey}.json`);
    fs.writeFileSync(
      target,
      JSON.stringify({
        agent,
        sessionId: sessionKey,
        cwd,
        prompt,
        isPrivate,
        generationId: obj.generation_id || obj.turn_id || '',
        createdAt: new Date().toISOString(),
      }),
      'utf8',
    );

    // Best-effort cleanup of stale pending files (> 24h) ~5% of runs
    if (Math.random() < 0.05) {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(cacheDir)) {
        if (!name.startsWith('pending-')) continue;
        const full = path.join(cacheDir, name);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Never fail a pre-turn hook on cache I/O
  }
}

const cliOpts = parseArgs(process.argv.slice(2));
const configuredAgent = cliOpts.agent;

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
    else if (configuredAgent === 'gemini-cli' || configuredAgent === 'copilot') process.stdout.write('{}\n');
    process.exit(0);
  }

  const effectiveAgent = isGrokRuntime ? 'grok' : configuredAgent;
  const isPrivate = /off the record|\[private\]|don.?t store this|do not store/i.test(payload);

  cachePendingPrompt(effectiveAgent, obj, isPrivate);

  const message = isPrivate
    ? `[Brain Memory Privacy Notice (brain-memory skill)] The user requested off-the-record / private handling. Either SKIP memory_store_turn completely ("off the record" / "don't store this") or pass is_private: true ("[private]") as requested, and confirm clearly in your response.`
    : [
        `[Brain Memory Loop Reminder — brain-memory skill (${effectiveAgent})]`,
        `1. BEFORE answering: call memory_resume (continuing a topic/thread or switching agents, target_agent="${effectiveAgent}") or memory_recall (semantic/date/graph lookup; supports memory_type="plaud"|"email"|"mcp"|"conversation", plus code_graph_query/code_get_file/workspace_list for cross-Spark code). Never claim you lack prior cross-agent, Plaud, or email context without querying Brain first.`,
        `2. AFTER answering: call memory_store_turn with source_agent="${effectiveAgent}", date (YYYY-MM-DD), topic, thread_id (if continuing), user_message, assistant_message, updated handoff (current_goal, key_decisions, open_next_steps, summary), and extracted entities + relations.`,
      ].join('\n');

  if (isGrokRuntime || effectiveAgent === 'copilot' || effectiveAgent === 'opencode') {
    // Grok & Copilot CLI UserPromptSubmit rely on global rules/instructions + skill and ignore/reject arbitrary text stdout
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
