// node --test tests/check-brain.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const file = path => new URL('../' + path, import.meta.url);
const client = fileURLToPath(file('scripts/check-brain.mjs'));
const instructions = readFileSync(file('integrations/agent-instructions.md'), 'utf8');
const guide = readFileSync(file('integrations/universal-skill.md'), 'utf8');
const tools = [...new Set(instructions.match(/\b(?:memory|workspace|code)_\w+\b/g))]
  .filter(name => !['memory_type', 'memory_id', 'workspace_id'].includes(name));
const modes = ['overview', 'context', 'impact', 'dependencies', 'trace', 'flows', 'changes'];
const prompts = ['brain-loop', 'brain-resume', 'brain-handoff', 'brain-code'];
const token = 'synthetic-bearer';
const marker = 'synthetic-private-response';

async function probe(t, scenario) {
  const calls = [];
  const legacy = scenario === 'legacy';
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { id, method, params } = JSON.parse(raw);
    calls.push({ method, id, params, path: req.url, headers: req.headers });
    if (scenario === 'denied') return res.writeHead(403).end(marker);
    if (scenario === 'redirect') return res.writeHead(307, { Location: '/moved' }).end();
    if (scenario === 'invalid') return res.end(marker);
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    const rpc = { jsonrpc: '2.0', id };
    if (method === 'initialize') {
      res.setHeader('mcp-session-id', marker);
      rpc.result = { protocolVersion: '2025-03-26', instructions: legacy ? marker : instructions };
    } else if (method === 'tools/list') {
      const entries = tools.filter(name => !legacy || !['code_get_source', 'code_rename'].includes(name))
        .map(name => name === 'code_graph_query' && !legacy
          ? { name, inputSchema: { properties: { mode: { enum: modes } } } }
          : { name });
      const paging = {
        byte_offset: { type: 'integer', minimum: 0 },
        byte_limit: { type: 'integer', minimum: 1, maximum: 65536 },
      };
      if (!legacy && scenario !== 'no-ranges') {
        entries.find(tool => tool.name === 'code_get_file').inputSchema = { properties: paging };
      }
      if (!legacy && scenario !== 'no-attachments') {
        entries.find(tool => tool.name === 'memory_recall').inputSchema = { properties: {
          ...paging, attachment_scope: { enum: ['thread', 'memory'] },
          attachment_id: {}, thread_id: {}, memory_id: {}, include_private: {},
        } };
        entries.find(tool => tool.name === 'memory_store_turn').inputSchema = { properties: {
          attachments: { items: { properties: { name: {}, content_base64: {} } } },
        } };
      }
      rpc.result = params.cursor ? { tools: entries.slice(7) }
        : { tools: [...entries.slice(0, 7), { name: marker }], nextCursor: marker };
    } else if (method === 'prompts/list') {
      rpc.result = { prompts: prompts.filter(name => !legacy || name !== 'brain-code').map(name => ({ name })) };
    } else if (method === 'resources/list' && !legacy) {
      rpc.result = { resources: [{ uri: 'brain://handoff/latest' }, { uri: 'brain://guide' }] };
    } else if (method === 'resources/read' && params.uri === 'brain://guide') {
      rpc.result = { contents: [{ uri: params.uri, text: scenario === 'stale' ? marker : guide }] };
    } else {
      rpc.error = { code: -32601, message: marker };
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(rpc));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/proxy/';
  const args = scenario === 'current' ? ['--url', url + 'mcp/'] : [];
  const { code, output } = await new Promise(resolve => {
    execFile(process.execPath, [client, ...args], {
      env: { BRAIN_API_KEY: token, BRAIN_URL: args.length ? url + 'wrong' : url },
      timeout: 5000,
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, output: stdout + stderr }));
  });
  assert.ok(!output.includes(token) && !output.includes(marker));
  assert.ok(calls.length);
  for (const call of calls) {
    assert.equal(call.path, '/proxy/mcp');
    assert.equal(call.headers.authorization, 'Bearer ' + token);
    if (call.method !== 'initialize') {
      assert.equal(call.headers['mcp-session-id'], marker);
      assert.equal(call.headers['mcp-protocol-version'], '2025-03-26');
    }
    if (call.method === 'resources/read') assert.deepEqual(call.params, { uri: 'brain://guide' });
    assert.ok(['initialize', 'notifications/initialized', 'tools/list', 'prompts/list', 'resources/list', 'resources/read'].includes(call.method));
  }
  return { code, output, calls };
}

test('reports the complete agent contract through paged, read-only discovery', async t => {
  assert.equal(tools.length, 14);
  const { code, output, calls } = await probe(t, 'current');
  assert.equal(code, 0, output);
  assert.match(output, /14\/14/);
  assert.match(output, /7\/7/);
  assert.match(output, /Bounded file reads\s+2\/2/);
  assert.match(output, /Memory attachments\s+3\/3/);
  assert.equal(calls[1].method, 'notifications/initialized');
  assert.equal(calls[1].id, undefined);
  assert.equal(calls.filter(c => c.method === 'resources/read').length, 1);
});

test('detects an older attachment schema without requesting user files', async t => {
  const { code, output } = await probe(t, 'no-attachments');
  assert.equal(code, 1);
  assert.match(output, /Memory attachments\s+0\/3/);
  assert.match(output, /Do not send attachment IDs/);
});

test('distinguishes older unbounded code_get_file even when all tools exist', async t => {
  const { code, output } = await probe(t, 'no-ranges');
  assert.equal(code, 1);
  assert.match(output, /MCP tools\s+14\/14/);
  assert.match(output, /Bounded file reads\s+0\/2.*byte_limit.*byte_offset/);
});

test('reports individual missing features on old servers and suggests classic search', async t => {
  const { code, output } = await probe(t, 'legacy');
  assert.equal(code, 1);
  assert.match(output, /MCP tools\s+12\/14.*code_get_source.*code_rename/);
  assert.match(output, /Code graph modes\s+0\/7/);
  assert.match(output, /brain-code/);
  assert.match(output, /brain:\/\/guide/);
  assert.match(output, /omit mode/);
});

test('rejects an advertised but stale guide', async t => {
  const { code, output } = await probe(t, 'stale');
  assert.equal(code, 1);
  assert.match(output, /in guide\s+0\/21/);
});

for (const scenario of ['denied', 'redirect', 'invalid']) {
  test('does not follow redirects or expose credentials or raw data on ' + scenario, async t => {
    const { code, output, calls } = await probe(t, scenario);
    assert.equal(code, 1);
    assert.equal(calls.length, 1);
    if (scenario === 'denied') assert.match(output, /BRAIN_API_KEY/);
  });
}
