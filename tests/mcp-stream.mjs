// Run with BRAIN_URL and BRAIN_API_KEY for a disposable, secured Brain server.
// Uses only transport/session operations and read-only discovery.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const base = process.env.BRAIN_URL?.replace(/\/+$/, '');
const key = process.env.BRAIN_API_KEY;
const skip = !base || !key ? 'Set BRAIN_URL and BRAIN_API_KEY for a secured test server' : false;
const auth = { authorization: 'Bearer ' + key };
const sessionHeaders = session => session ? { 'mcp-session-id': session } : {};
const sse = 'text/event-stream';

async function request(path, options = {}, expected = 200) {
  const response = await fetch(base + path, {
    redirect: 'error', signal: AbortSignal.timeout(9_000), ...options,
  });
  if (response.status !== expected) {
    await response.body?.cancel();
    assert.equal(response.status, expected, (options.method || 'GET') + ' ' + path);
  }
  return response;
}

async function traffic() {
  const res = await request('/api/analytics/operations', { headers: auth });
  return (await res.json()).traffic;
}

async function rpc(method, session, id, params = {}) {
  const res = await request('/mcp', {
    method: 'POST',
    headers: { ...auth, ...sessionHeaders(session), accept: 'application/json, ' + sse,
      'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
  }, id === undefined ? 202 : 200);
  const returned = res.headers.get('mcp-session-id');
  assert.ok(returned && (!session || returned === session), 'POST must preserve the session');
  if (id === undefined) {
    assert.equal(await res.text(), '');
    return;
  }
  const reply = await res.json();
  assert.equal(reply.jsonrpc, '2.0');
  assert.equal(reply.id, id);
  assert.equal(reply.error, undefined);
  return { session: returned, result: reply.result };
}

async function initialize(name) {
  const { session, result } = await rpc('initialize', undefined, 1, {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name, version: '1.0' },
  });
  assert.ok(result.capabilities.tools);
  return session;
}

// SSE frames may span transport chunks, or share a chunk with the next frame.
async function* comments(body) {
  let pending = '';
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop();
    for (const frame of frames) {
      assert.ok(frame.split(/\r?\n/).every(line => line.startsWith(':')),
        'The stream must contain comments only, without data, event, id or retry fields');
      yield performance.now();
    }
    assert.ok(pending.length < 4096, 'Unterminated SSE comment');
  }
  assert.equal(pending, '', 'Stream ended mid-frame');
}

async function within(ms, task, message) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function open(t, session, accept) {
  const abort = new AbortController();
  t.after(() => abort.abort());
  const response = await request('/mcp', {
    headers: { ...auth, ...sessionHeaders(session), accept },
    signal: AbortSignal.any([abort.signal, t.signal, AbortSignal.timeout(40_000)]),
  });
  assert.match(response.headers.get('content-type'), /^text\/event-stream\b/i);
  const frames = comments(response.body);
  const first = await frames.next();
  assert.equal(first.done, false, 'Expected an opening SSE comment');
  return { frames, started: first.value };
}

async function close(session, stream) {
  await request('/mcp', { method: 'DELETE', headers: { ...auth, ...sessionHeaders(session) } }, 204);
  const eof = await within(3_000, stream.frames.next(), 'DELETE did not close the session stream');
  assert.equal(eof.done, true, 'Expected a clean end of stream on DELETE');
}

test('MCP SSE delivers only comments, allows concurrent POSTs and closes per session',
  { skip, timeout: 50_000 }, async t => {
    const session = await initialize('windsurf-stream-test');
    const before = await traffic();
    const stream = await within(4_000, open(t, session, sse), 'No immediate opening comment');

    // Keep reading during POSTs and another session's entire lifetime. Closing
    // that session must not stop the first session's 15-second heartbeat.
    await Promise.all([
      (async () => {
        const beat = await within(21_000, stream.frames.next(), 'Missing 15-second keepalive');
        assert.equal(beat.done, false, 'Stream closed before its first keepalive');
        const elapsed = beat.value - stream.started;
        assert.ok(elapsed >= 13_000 && elapsed <= 21_000, 'Unexpected heartbeat interval: ' + elapsed);
      })(),
      (async () => {
        await rpc('notifications/initialized', session);
        const [tools, other, resources, templates] = await Promise.all([
          rpc('tools/list', session, 2),
          initialize('cline-stream-test'),
          rpc('resources/list', session, 3),
          rpc('resources/templates/list', session, 4),
        ]);
        assert.ok(tools.result.tools.some(tool => tool.name === 'memory_recall'));
        assert.ok(resources.result.resources.some(item => item.uri === 'brain://guide'));
        assert.deepEqual(templates.result.resourceTemplates, []);
        assert.ok(other !== session, 'Separate initializations must have distinct sessions');
        const second = await within(4_000,
          open(t, other, 'application/json, TeXt/EvEnT-StReAm; q=0.8'), 'Missing mixed-case SSE response');
        await close(other, second);
        const after = await traffic();
        assert.ok(after.recent.some(e => e.payload.sequence > before.sequence &&
          e.summary === 'resources/templates/list' && e.agent === 'windsurf' &&
          e.payload.status === 200 && !e.payload.failed), 'Expected successful template discovery');
        for (const agent of ['windsurf', 'cline']) {
          assert.ok(after.recent.some(e => e.payload.sequence > before.sequence &&
            e.summary === 'stream/open' && e.agent === agent &&
            e.payload.status === 200 && e.payload.failed === false), 'Missing successful stream/open for ' + agent);
        }
      })(),
    ]);
    await close(session, stream);
  });

test('MCP GET returns JSON guidance for wildcard and non-stream clients',
  { skip, timeout: 40_000 }, async () => {
    const before = await traffic();
    const accepts = ['*/*', 'application/json', 'text/event-stream; q=0, application/json'];
    for (const accept of accepts) {
      const response = await request('/mcp', { headers: { ...auth, accept } });
      assert.match(response.headers.get('content-type'), /^application\/json\b/i);
      assert.match(JSON.stringify(await response.json()), /\bPOST\b/i);
    }
    const recent = (await traffic()).recent.filter(e => e.payload.sequence > before.sequence &&
      e.summary === 'endpoint/info' && e.payload.status === 200 && e.payload.failed === false);
    assert.ok(recent.length >= accepts.length, 'Expected successful endpoint/info events');
  });

test('MCP GET denies unauthenticated streams and records a real failure',
  { skip, timeout: 30_000 }, async () => {
    const before = await traffic();
    const response = await request('/mcp', { headers: { accept: sse } }, 401);
    await response.body?.cancel();
    const after = await traffic();
    assert.ok(after.recent.some(e => e.payload.sequence > before.sequence &&
      e.payload.status === 401 && e.payload.failed === true), 'Missing failed 401 event');
  });

test('MCP GET rejects an untrusted browser origin even with a valid key',
  { skip, timeout: 12_000 }, async () => {
    const response = await request('/mcp', {
      headers: { ...auth, origin: 'https://untrusted.invalid', accept: sse },
    }, 403);
    await response.body?.cancel();
  });
