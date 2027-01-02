// node --test tests/brain-hooks.mjs
// Exercise the same pair installed by brain-connect, with no real home, MCP
// configuration, API credentials, session files or Brain service.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const hooks = new URL('../integrations/claude-code/hooks/', import.meta.url);
const schema = readFileSync(new URL('../backend/src/mcp.rs', import.meta.url), 'utf8')
  .split('fn mcp_tools_schema()')[1].split('fn mcp_prompts_list()')[0];
const tools = [...schema.matchAll(/"name"\s*:\s*"([\w_]+)"/g)].map(m => m[1]);
const modes = JSON.parse(schema.split('"name": "code_graph_query"')[1]
  .match(/"mode"\s*:\s*\{[^}]*"enum"\s*:\s*(\[[^\]]+\])/)[1]);

function checkCatalog(message, agent) {
  assert.equal(tools.length, 14);
  assert.equal(modes.length, 7);
  for (const word of [...tools, ...modes]) assert.ok(message.includes(word), word);
  assert.ok(message.includes('source_agent="' + agent + '"'));
  assert.match(message, /tools\/list/);
  assert.ok(message.includes('brain://guide') && message.includes('brain-code'));
  assert.match(message, /older servers.*omit mode/i);
  assert.match(message, /preview code_rename.*explicit approval.*admin.*expected_snapshot_id/i);
}

async function fixture(t, agent, shell = false) {
  const home = mkdtempSync(join(tmpdir(), 'brain-hooks-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ url: req.url, method: req.method, auth: req.headers.authorization, body });
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const hook = (name) => {
    const file = name + (shell ? '.sh' : '.mjs');
    // Copy just the shell files for the no-Node fallback tests.
    copyFileSync(new URL(file, hooks), join(home, file));
    return (payload, ...flags) => new Promise((resolve, reject) => {
      const child = execFile(shell ? 'bash' : process.execPath,
        [file, '--agent', agent, '--host', 'test-host', '--url', url, ...flags],
        {
          cwd: home, timeout: 7500,
          env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, BRAIN_URL: url },
        }, (err, stdout, stderr) => {
          if (err || stderr) reject(err || new Error(stderr));
          else resolve(stdout.trim());
        });
      child.stdin.end(JSON.stringify(payload));
    });
  };
  return { home, calls, prompt: hook('user-prompt-submit'), stop: hook('stop-reminder') };
}

for (const agent of ['claude-code', 'codex', 'gemini-cli', 'cursor', 'grok', 'copilot', 'opencode']) {
  test(agent + ' prompt, non-blocking stop and public fallback capture', async t => {
    const { prompt, stop, calls, home } = await fixture(t, agent);
    const session = { session_id: 'synthetic' };
    const jsonStop = ['cursor', 'gemini-cli', 'copilot'].includes(agent);
    const silentStop = jsonStop ? '{}' : '';
    const submitEvent = agent === 'claude-code' ? { hook_event_name: 'UserPromptSubmit' }
      : { hookEventName: agent === 'gemini-cli' ? 'BeforeAgent' : 'UserPromptSubmit' };
    const endEvent = agent === 'claude-code' ? { hook_event_name: 'Stop' }
      : { hookEventName: agent === 'gemini-cli' ? 'AfterAgent' : 'Stop' };
    const result = await prompt({ ...session, ...submitEvent, prompt: 'Inspect a symbol' });
    if (agent === 'gemini-cli') {
      const out = JSON.parse(result).hookSpecificOutput;
      assert.equal(out.hookEventName, 'BeforeAgent');
      checkCatalog(out.additionalContext, agent);
    } else if (agent === 'cursor') {
      assert.deepEqual(JSON.parse(result), { continue: true });
    } else if (['codex', 'claude-code'].includes(agent)) {
      checkCatalog(result, agent);
    } else {
      assert.equal(result, '');
    }

    const end = { ...session, ...endEvent, last_assistant_message: 'Found the symbol' };
    const reminder = await stop(end, '--no-ingest');
    if (['codex', 'claude-code'].includes(agent)) {
      assert.equal(JSON.parse(reminder).decision, 'approve');
      checkCatalog(JSON.parse(reminder).systemMessage, agent);
    } else {
      assert.equal(reminder, silentStop);
    }
    assert.equal(await stop({ ...end, is_subagent: true }), silentStop);
    assert.equal(await stop({ ...end, stop_hook_active: true }), silentStop);
    assert.equal(await stop({ ...end, reason: 'cancelled' }), silentStop);
    assert.equal(calls.length, 0);

    assert.equal(await stop(end), silentStop);
    assert.equal(calls.length, 1);
    const [capture] = calls;
    assert.equal(capture.url, '/api/restore');
    assert.equal(capture.method, 'POST');
    assert.equal(capture.auth, undefined);
    const memories = JSON.parse(capture.body).memories;
    assert.deepEqual(memories.map(m => m.content), ['Inspect a symbol', 'Found the symbol']);
    assert.ok(memories.every(m => m.source_agent === agent));

    const notice = await prompt({ ...session, ...submitEvent, prompt: '[private] synthetic-secret' });
    if (['codex', 'claude-code', 'gemini-cli'].includes(agent)) {
      assert.match(notice, /is_private: true/);
    }
    const pending = join(home, '.cache', 'brain-hooks', 'pending-' + agent + '-synthetic.json');
    assert.doesNotMatch(readFileSync(pending, 'utf8'), /synthetic-secret|Inspect a symbol/);
    assert.equal(await stop(end), silentStop);
    assert.equal(calls.length, 1);
  });
}

test('Codex transcript skips private exchanges without shifting public IDs or replaying a stored turn', async t => {
  const { home, calls, prompt, stop } = await fixture(t, 'codex');
  const transcript = join(home, 'chat.jsonl');
  const end = { session_id: 'private', transcript_path: transcript };
  const messages = [];
  const append = payload => {
    messages.push(JSON.stringify({ type: 'response_item', payload }));
    writeFileSync(transcript, messages.join('\n'));
  };
  const say = (role, text) => append({ type: 'message', role, content: [{ type: 'text', text }] });
  say('user', 'off the record, hidden');
  say('assistant', 'hidden interim');
  say('assistant', 'hidden final');
  assert.equal(await stop(end), '');
  assert.equal(calls.length, 0);
  say('user', 'hidden without a marker');
  append({ type: 'function_call', name: 'mcp__brain__memory_store_turn', arguments: '{"is_private":true}' });
  say('assistant', 'hidden manual reply');
  say('user', '<system-reminder>Use [private] if requested.</system-reminder>public question mentioning memory_store_turn');
  say('assistant', 'public answer');
  assert.equal(await stop(end), '');
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].body, /hidden/);
  const stored = JSON.parse(calls[0].body).memories;
  assert.deepEqual(stored.map(m => m.turn_index), [5, 6]);
  say('user', 'unrelated public question');
  append({ type: 'function_call', name: 'mcp__brain__memory_store_turn' });
  say('assistant', 'already stored');
  assert.equal(await stop(end), '');
  const skip = await prompt({ ...end, prompt: 'Do not store [private] synthetic-secret' });
  assert.match(skip, /Skip memory_store_turn/);
  assert.equal(await stop(end, '--no-ingest'), '');
  assert.equal(calls.length, 1);
});

test('Gemini transcript skips privacy flags and honors provider tool calls', async t => {
  const { home, calls, stop } = await fixture(t, 'gemini-cli');
  const transcriptPath = join(home, 'session.json');
  const messages = [
    { type: 'user', content: 'hidden', is_private: true },
    { type: 'gemini', content: 'secret' },
    { type: 'user', content: 'public' },
    { type: 'gemini', content: 'public answer' },
  ];
  const save = () => writeFileSync(transcriptPath, JSON.stringify({ messages }));
  save();
  assert.equal(await stop({ transcriptPath }), '{}');
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].body, /hidden|secret/);
  messages.at(-1).toolCalls = [{ name: 'brain__memory_store_turn' }];
  save();
  assert.equal(await stop({ transcriptPath }), '{}');
  assert.equal(calls.length, 1);
});

test('Claude shell fallback works without Node hook files', { skip: process.platform === 'win32' }, async t => {
  const { prompt, stop, calls } = await fixture(t, 'claude-code', true);
  checkCatalog(await prompt({ prompt: 'inspect' }), 'claude-code');
  checkCatalog(JSON.parse(await stop({})).systemMessage, 'claude-code');
  assert.match(await prompt({ prompt: '[private] message' }), /is_private: true/);
  assert.match(await prompt({ prompt: 'off-the-record' }), /Skip memory_store_turn/);
  assert.equal(await stop({ prompt: "don't store this" }), '');
  assert.equal(await stop({ is_subagent: true }), '');
  assert.equal(calls.length, 0);
});
