#!/usr/bin/env node
// Node 22+. Probe discovery only. Never execute a tool or request user data.
import { parseArgs } from 'node:util';

const tools = [
  'memory_resume', 'memory_recall', 'memory_store_turn', 'memory_update_handoff',
  'memory_graph_query', 'memory_list_timeline', 'memory_manage', 'workspace_list',
  'workspace_sync_status', 'code_graph_query', 'code_get_file', 'code_get_symbol',
  'code_get_source', 'code_rename',
];
const modes = ['overview', 'context', 'impact', 'dependencies', 'trace', 'flows', 'changes'];
const prompts = ['brain-loop', 'brain-code', 'brain-resume', 'brain-handoff'];
const guide = 'brain://guide';
const usage = `Usage: node scripts/check-brain.mjs [--url <Brain base URL or /mcp endpoint>]
Defaults to BRAIN_URL or http://127.0.0.1:8787. Set BRAIN_API_KEY for secured servers.
Checks MCP discovery and the static guide without calling tools or reading memories.`;

// Only print fixed labels and expected identifiers. Server responses, unknown
// tool names, URL components, session IDs and exception messages stay private.
class Diagnostic extends Error {}
function check(label, expected, advertised) {
  const missing = expected.filter(name => !advertised.includes(name));
  console.log(`${label}  ${expected.length - missing.length}/${expected.length}` +
    (missing.length ? '  Missing ' + missing.join(', ') : ''));
  if (missing.length) process.exitCode = 1;
}

function pageFields(fields) {
  const paging = [];
  if (fields?.byte_offset?.type === 'integer' && fields.byte_offset.minimum === 0) paging.push('byte_offset');
  if (fields?.byte_limit?.type === 'integer' && fields.byte_limit.minimum === 1 &&
      fields.byte_limit.maximum === 65536) paging.push('byte_limit');
  return paging;
}

async function run() {
  let url;
  try {
    const { values } = parseArgs({ options: { url: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) return console.log(usage);
    url = new URL(values.url ?? (process.env.BRAIN_URL || 'http://127.0.0.1:8787'));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error();
    }
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.endsWith('/mcp') ? path : path + '/mcp';
  } catch {
    throw new Diagnostic('Use an HTTP(S) URL without credentials, query or fragment.\n' + usage);
  }

  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (process.env.BRAIN_API_KEY) headers.Authorization = 'Bearer ' + process.env.BRAIN_API_KEY;
  const signal = AbortSignal.timeout(15000);
  let next = 1;
  async function rpc(method, params = {}) {
    const id = method === 'notifications/initialized' ? undefined : next++;
    const response = await fetch(url, {
      method: 'POST', headers, signal, redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
    });
    if (response.status === 401 || response.status === 403) {
      throw new Diagnostic('Brain denied MCP access. Check BRAIN_API_KEY and its MCP permissions.');
    }
    if (!response.ok) throw new Diagnostic(`${method} failed with HTTP ${response.status}. Check the Brain URL.`);
    const session = response.headers.get('mcp-session-id');
    if (session) headers['Mcp-Session-Id'] = session;
    if (!id) return response.body?.cancel();
    const data = await response.json();
    if (data?.id !== id || data.jsonrpc !== '2.0') throw new Diagnostic(`Invalid MCP reply to ${method}.`);
    if (!data.result || data.error) {
      if (method === 'initialize') throw new Diagnostic('MCP initialization failed. Check the server version.');
      console.log(`${method} unavailable`);
      process.exitCode = 1;
      return {};
    }
    return data.result;
  }

  async function list(kind) {
    const items = [];
    let cursor;
    for (let page = 0; page < 16; page++) {
      const result = await rpc(kind + '/list', { cursor });
      if (Array.isArray(result[kind])) items.push(...result[kind]);
      cursor = result.nextCursor;
      if (!cursor) return items;
    }
    throw new Diagnostic('Too many pages in the MCP catalog.');
  }

  const init = await rpc('initialize', {
    protocolVersion: '2025-03-26', capabilities: {},
    clientInfo: { name: 'brain-check', version: '1.0' },
  });
  if (init.protocolVersion) headers['MCP-Protocol-Version'] = init.protocolVersion;
  await rpc('notifications/initialized');
  const words = text => typeof text === 'string' ? text.split(/[^a-z0-9_]+/i) : [];
  check('Tool names in initialize instructions', tools, words(init.instructions));
  const catalog = await list('tools');
  check('MCP tools', tools, catalog.map(tool => tool?.name));
  const graph = catalog.find(tool => tool?.name === 'code_graph_query');
  const advertised = graph?.inputSchema?.properties?.mode?.enum;
  check('Code graph modes', modes, Array.isArray(advertised) ? advertised : []);
  const schema = name => catalog.find(tool => tool?.name === name)?.inputSchema;
  const paging = pageFields(schema('code_get_file')?.properties);
  check('Bounded file reads', ['byte_limit', 'byte_offset'], paging);
  const recall = schema('memory_recall');
  const fields = recall?.properties;
  const scopes = fields?.attachment_scope?.enum;
  const attachments = [];
  if (!recall?.required?.includes('query') && Array.isArray(scopes) &&
      scopes.includes('thread') && fields?.thread_id && scopes.includes('memory') && fields?.memory_id) {
    attachments.push('attachment_scope');
  }
  if (fields?.attachment_id && fields.include_private && pageFields(fields).length === 2) {
    attachments.push('attachment_id');
  }
  const files = schema('memory_store_turn')?.properties?.attachments?.items?.properties;
  if (files?.name && files.content_base64) attachments.push('attachments');
  check('Memory attachments', ['attachment_scope', 'attachment_id', 'attachments'], attachments);
  check('MCP prompts', prompts, (await list('prompts')).map(prompt => prompt?.name));
  const resources = await list('resources');
  check('Guide resource', [guide], resources.map(resource => resource?.uri));
  if (resources.some(resource => resource?.uri === guide)) {
    const result = await rpc('resources/read', { uri: guide });
    const text = result.contents?.find(item => item?.uri === guide)?.text;
    check('Tools and graph modes in guide', [...tools, ...modes], words(text));
    check('Attachment guidance', ['attachment_scope', 'attachment_id', 'content_base64'], words(text));
  }
  if (process.exitCode) {
    if (paging.length !== 2) console.error('Avoid binary or large-file reads until code_get_file advertises bounded pages.');
    if (attachments.length !== 3) console.error('Do not send attachment IDs or bytes to unsupported servers. They may ignore those fields.');
    console.error('Incomplete Brain discovery. Verify the server version, update older servers and reconnect the client. Use only advertised tools and omit mode for classic graph search.');
  } else {
    console.log('Brain MCP discovery passed. No tools were called.');
  }
}

run().catch(error => {
  console.error(error instanceof Diagnostic ? error.message : 'Could not reach Brain or parse its MCP reply. Check the URL, connection and server configuration.');
  process.exitCode = 1;
});
