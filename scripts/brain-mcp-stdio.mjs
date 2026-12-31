#!/usr/bin/env node
/**
 * Brain MCP Stdio <-> Streamable HTTP Bridge
 *
 * Speaks standard MCP JSON-RPC 2.0 (newline-delimited JSON) over stdin/stdout
 * and forwards every request/notification/batch to a Brain Streamable HTTP MCP
 * server (default: http://127.0.0.1:8787/mcp) using Node 22 native fetch().
 *
 * Zero external npm dependencies.
 * NEVER logs anything to stdout (protocol channel). Debug logs go to stderr
 * only when BRAIN_DEBUG=1 or --debug is passed.
 */

import fs from 'node:fs';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8787';
const DEFAULT_TIMEOUT_MS = 30_000;

export function normalizeMcpUrl(rawUrl) {
  const trimmed = (rawUrl || DEFAULT_BASE_URL).trim();
  if (!trimmed) {
    return `${DEFAULT_BASE_URL}/mcp`;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid BRAIN_URL: "${rawUrl}" (expected http:// or https:// URL)`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported protocol in BRAIN_URL: "${parsed.protocol}" (expected http: or https:)`,
    );
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (!cleanPath || cleanPath === '') {
    parsed.pathname = '/mcp';
  } else if (cleanPath.endsWith('/mcp')) {
    parsed.pathname = cleanPath;
  } else {
    parsed.pathname = `${cleanPath}/mcp`;
  }

  return parsed.toString();
}

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const config = {
    url: env.BRAIN_URL || DEFAULT_BASE_URL,
    apiKey: env.BRAIN_API_KEY || '',
    debug: env.BRAIN_DEBUG === '1' || env.BRAIN_DEBUG === 'true',
    timeoutMs: env.BRAIN_TIMEOUT_MS ? Number(env.BRAIN_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
    selfTest: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      config.help = true;
    } else if (arg === '--self-test') {
      config.selfTest = true;
    } else if (arg === '--debug') {
      config.debug = true;
    } else if (arg === '--url') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --url');
      config.url = argv[++i];
    } else if (arg.startsWith('--url=')) {
      config.url = arg.slice('--url='.length);
    } else if (arg === '--api-key') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --api-key');
      config.apiKey = argv[++i];
    } else if (arg.startsWith('--api-key=')) {
      config.apiKey = arg.slice('--api-key='.length);
    } else if (arg === '--timeout') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --timeout');
      config.timeoutMs = Number(argv[++i]);
    } else if (arg.startsWith('--timeout=')) {
      config.timeoutMs = Number(arg.slice('--timeout='.length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) {
    throw new Error(`Invalid timeout value: ${config.timeoutMs} (expected positive milliseconds)`);
  }

  config.mcpUrl = normalizeMcpUrl(config.url);
  return config;
}

export function isJsonRpcRequest(msg) {
  return (
    msg !== null &&
    typeof msg === 'object' &&
    !Array.isArray(msg) &&
    Object.prototype.hasOwnProperty.call(msg, 'id') &&
    msg.id !== null &&
    msg.id !== undefined &&
    !(typeof msg.method === 'string' && msg.method.startsWith('notifications/'))
  );
}

export function getExpectedRequestIds(msg) {
  if (Array.isArray(msg)) {
    return msg.filter(isJsonRpcRequest).map((item) => item.id);
  }
  return isJsonRpcRequest(msg) ? [msg.id] : [];
}

export function makeJsonRpcError(id, code, message, data) {
  const payload = {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: {
      code,
      message,
    },
  };
  if (data !== undefined) {
    payload.error.data = data;
  }
  return payload;
}

function parseSingleSseEventBlock(block) {
  const lines = block.split('\n');
  const dataLines = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'data') {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) return null;
  const joined = dataLines.join('\n').trim();
  return joined || null;
}

/**
 * Parses a complete SSE (text/event-stream) body into an array of data payloads.
 */
export function parseSsePayloads(rawText) {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split('\n\n');
  const payloads = [];
  for (const block of blocks) {
    const payload = parseSingleSseEventBlock(block);
    if (payload !== null) {
      payloads.push(payload);
    }
  }
  return payloads;
}

/**
 * Incrementally streams a Fetch Response body containing text/event-stream,
 * flushing complete SSE events on \n\n boundaries via getReader() + TextDecoder.
 */
async function streamSseResponse(res, onPayload) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const fallbackText = await res.text();
    for (const payload of parseSsePayloads(fallbackText)) {
      onPayload(payload);
    }
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const flushCompleteBlocks = () => {
    buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let sepIdx;
    while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);
      const payload = parseSingleSseEventBlock(block);
      if (payload !== null) {
        onPayload(payload);
      }
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        buffer += decoder.decode(value, { stream: true });
        flushCompleteBlocks();
      }
    }
    buffer += decoder.decode();
    flushCompleteBlocks();
    if (buffer.trim()) {
      const tail = parseSingleSseEventBlock(buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
      if (tail !== null) {
        onPayload(tail);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function printHelp() {
  process.stderr.write(
    [
      'Brain MCP Stdio Bridge (Node 22 ESM, zero dependencies)',
      '',
      'Usage:',
      '  brain-mcp-stdio.mjs [options]',
      '',
      'Options:',
      '  --url <url>        Brain server URL (env: BRAIN_URL, default: http://127.0.0.1:8787)',
      '  --api-key <key>    Bearer API key (env: BRAIN_API_KEY)',
      '  --timeout <ms>     Per-request timeout in ms (env: BRAIN_TIMEOUT_MS, default: 30000)',
      '  --debug            Log bridge diagnostics to stderr (env: BRAIN_DEBUG=1)',
      '  --self-test        Run internal parser/config self-tests and exit',
      '  -h, --help         Show this help message',
      '',
    ].join('\n'),
  );
}

function runSelfTest() {
  const assertions = [];
  const assert = (name, condition, detail = '') => {
    if (!condition) {
      throw new Error(`Self-test failed [${name}]${detail ? `: ${detail}` : ''}`);
    }
    assertions.push(name);
  };

  // 1. URL normalization
  assert(
    'normalize-default',
    normalizeMcpUrl('http://127.0.0.1:8787') === 'http://127.0.0.1:8787/mcp',
  );
  assert(
    'normalize-trailing-slash',
    normalizeMcpUrl('http://localhost:8787/') === 'http://localhost:8787/mcp',
  );
  assert(
    'normalize-already-mcp',
    normalizeMcpUrl('https://brain.example.com/mcp') === 'https://brain.example.com/mcp',
  );
  assert(
    'normalize-subpath',
    normalizeMcpUrl('https://example.com/brain/') === 'https://example.com/brain/mcp',
  );

  // 2. CLI + env precedence
  const envCfg = parseArgs([], {
    BRAIN_URL: 'https://brain.example.com',
    BRAIN_API_KEY: 'brn_env_key',
    BRAIN_DEBUG: '1',
    BRAIN_TIMEOUT_MS: '15000',
  });
  assert('env-url', envCfg.mcpUrl === 'https://brain.example.com/mcp');
  assert('env-api-key', envCfg.apiKey === 'brn_env_key');
  assert('env-debug', envCfg.debug === true);
  assert('env-timeout', envCfg.timeoutMs === 15000);

  const cliCfg = parseArgs(
    ['--url', 'http://127.0.0.1:9999/mcp', '--api-key=brn_cli_key', '--timeout', '5000'],
    { BRAIN_URL: 'http://ignored:1111', BRAIN_API_KEY: 'ignored' },
  );
  assert('cli-overrides-url', cliCfg.mcpUrl === 'http://127.0.0.1:9999/mcp');
  assert('cli-overrides-key', cliCfg.apiKey === 'brn_cli_key');
  assert('cli-overrides-timeout', cliCfg.timeoutMs === 5000);

  // 3. Invalid URL rejection
  let rejectedBadUrl = false;
  try {
    normalizeMcpUrl('ftp://invalid.local');
  } catch {
    rejectedBadUrl = true;
  }
  assert('reject-bad-protocol', rejectedBadUrl);

  // 4. Request vs notification & batch detection
  assert('detect-request-num-id', isJsonRpcRequest({ jsonrpc: '2.0', id: 0, method: 'ping' }));
  assert('detect-request-str-id', isJsonRpcRequest({ jsonrpc: '2.0', id: 'abc', method: 'ping' }));
  assert(
    'detect-notification-no-id',
    !isJsonRpcRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  );
  assert(
    'detect-notification-null-id',
    !isJsonRpcRequest({ jsonrpc: '2.0', id: null, method: 'ping' }),
  );
  assert(
    'detect-notification-prefix',
    !isJsonRpcRequest({ jsonrpc: '2.0', id: 9, method: 'notifications/progress' }),
  );
  const batchIds = getExpectedRequestIds([
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 'b', method: 'tools/list' },
  ]);
  assert('detect-batch-ids', batchIds.length === 2 && batchIds[0] === 1 && batchIds[1] === 'b');

  // 5. SSE parser
  const sseSample = [
    ': keep-alive',
    'event: message',
    'data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0",',
    'data: "id":2,"result":{"multi":true}}',
    '',
  ].join('\r\n');
  const sseEvents = parseSsePayloads(sseSample);
  assert('sse-count', sseEvents.length === 2, `got ${sseEvents.length}`);
  assert('sse-first-json', JSON.parse(sseEvents[0]).id === 1);
  assert('sse-second-multiline-json', JSON.parse(sseEvents[1]).result.multi === true);

  // 6. Error object formatting
  const errObj = makeJsonRpcError(42, -32002, 'unreachable', { status: 503 });
  assert(
    'jsonrpc-error-shape',
    errObj.jsonrpc === '2.0' && errObj.id === 42 && errObj.error.code === -32002,
  );

  process.stderr.write(
    `[brain-mcp-stdio] self-test passed (${assertions.length} checks): ${assertions.join(', ')}\n`,
  );
}

function writeJsonLine(obj) {
  const serialized = typeof obj === 'string' ? obj : JSON.stringify(obj);
  if (!serialized || !serialized.trim()) return;
  process.stdout.write(`${serialized}\n`);
}

function emitErrorForMessage(msg, requestIds, code, message, data) {
  if (requestIds.length === 0) return;
  if (Array.isArray(msg)) {
    writeJsonLine(requestIds.map((id) => makeJsonRpcError(id, code, message, data)));
  } else {
    writeJsonLine(makeJsonRpcError(requestIds[0], code, message, data));
  }
}

function flushStdout() {
  return new Promise((resolve) => {
    if (process.stdout.destroyed || process.stdout.writableEnded) {
      resolve();
      return;
    }
    process.stdout.write('', () => resolve());
  });
}

function createBridge(config) {
  let sessionId = null;
  let protocolVersion = null;

  const debugLog = (...args) => {
    if (config.debug) {
      process.stderr.write(`[brain-mcp-stdio] ${args.join(' ')}\n`);
    }
  };

  const maybeCaptureProtocolVersion = (payload) => {
    const inspect = (obj) => {
      if (
        obj &&
        typeof obj === 'object' &&
        !Array.isArray(obj) &&
        obj.result &&
        typeof obj.result === 'object' &&
        typeof obj.result.protocolVersion === 'string' &&
        obj.result.protocolVersion.trim()
      ) {
        const nextVersion = obj.result.protocolVersion.trim();
        if (nextVersion !== protocolVersion) {
          protocolVersion = nextVersion;
          debugLog(`<- MCP-Protocol-Version=${protocolVersion}`);
        }
      }
    };
    if (Array.isArray(payload)) {
      payload.forEach(inspect);
    } else {
      inspect(payload);
    }
  };

  async function forwardMessage(rawLine) {
    let msg;
    try {
      msg = JSON.parse(rawLine);
    } catch (err) {
      debugLog('Invalid JSON on stdin:', err.message);
      writeJsonLine(makeJsonRpcError(null, -32700, `Parse error: ${err.message}`));
      return;
    }

    const requestIds = getExpectedRequestIds(msg);
    const expectsResponse = requestIds.length > 0;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (config.apiKey) {
      headers.Authorization = `Bearer ${config.apiKey}`;
    }
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }
    if (protocolVersion) {
      headers['MCP-Protocol-Version'] = protocolVersion;
    }

    debugLog(
      `-> POST ${config.mcpUrl}`,
      Array.isArray(msg)
        ? `batch(${msg.length})`
        : msg?.method
          ? `method=${msg.method}`
          : 'message',
      expectsResponse ? `ids=${JSON.stringify(requestIds)}` : '(notification)',
      sessionId ? `session=${sessionId}` : '(no-session)',
    );

    let res;
    try {
      res = await fetch(config.mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(msg),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (err) {
      const reason =
        err?.cause?.code || err?.code || err?.name || err?.message || 'connection failed';
      debugLog('HTTP fetch error:', reason, err?.message || '');
      emitErrorForMessage(
        msg,
        requestIds,
        -32002,
        `Brain MCP server unreachable at ${config.mcpUrl} (${reason}). Start it with: docker compose up -d`,
        { url: config.mcpUrl, reason },
      );
      return;
    }

    const returnedSession = res.headers.get('mcp-session-id');
    if (returnedSession) {
      if (returnedSession !== sessionId) {
        debugLog(`<- Mcp-Session-Id=${returnedSession}`);
      }
      sessionId = returnedSession;
    }

    // 202 Accepted / 204 No Content: normal for notifications; error if a request expected a response
    if (res.status === 202 || res.status === 204) {
      debugLog(`<- ${res.status} (accepted, no body)`);
      try {
        await res.arrayBuffer();
      } catch {
        // ignore
      }
      if (expectsResponse) {
        emitErrorForMessage(
          msg,
          requestIds,
          -32603,
          `Brain MCP server returned HTTP ${res.status} with no JSON-RPC response for request`,
          { status: res.status, url: config.mcpUrl },
        );
      }
      return;
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();

    if (!res.ok) {
      const rawBody = await res.text();
      debugLog(`<- ${res.status} content-type=${contentType || 'none'} bytes=${rawBody.length}`);
      if (!expectsResponse) {
        return;
      }
      try {
        const parsedErr = JSON.parse(rawBody);
        if (Array.isArray(parsedErr)) {
          writeJsonLine(parsedErr);
          return;
        }
        if (parsedErr && parsedErr.jsonrpc === '2.0' && parsedErr.error) {
          if ((parsedErr.id === undefined || parsedErr.id === null) && requestIds.length === 1) {
            parsedErr.id = requestIds[0];
          }
          writeJsonLine(parsedErr);
          return;
        }
      } catch {
        // fall through to synthesized JSON-RPC error
      }

      const code = res.status === 401 || res.status === 403 ? -32001 : -32000;
      const snippet = rawBody.trim().slice(0, 300);
      const hint =
        res.status === 401 || res.status === 403 ? ' Check BRAIN_API_KEY or AUTH_MODE.' : '';
      emitErrorForMessage(
        msg,
        requestIds,
        code,
        `Brain MCP HTTP ${res.status}${snippet ? `: ${snippet}` : ''}${hint}`,
        { status: res.status, url: config.mcpUrl },
      );
      return;
    }

    if (contentType.includes('text/event-stream')) {
      debugLog(`<- ${res.status} streaming text/event-stream`);
      let emittedCount = 0;
      try {
        await streamSseResponse(res, (payload) => {
          try {
            const parsed = JSON.parse(payload);
            if (parsed && typeof parsed === 'object') {
              maybeCaptureProtocolVersion(parsed);
              writeJsonLine(parsed);
              emittedCount += 1;
            }
          } catch {
            debugLog('Skipping non-JSON SSE payload:', payload.slice(0, 120));
          }
        });
      } catch (err) {
        debugLog('SSE stream error:', err?.message || String(err));
        if (expectsResponse && emittedCount === 0) {
          emitErrorForMessage(
            msg,
            requestIds,
            -32603,
            `Failed reading SSE stream from Brain MCP server: ${err?.message || String(err)}`,
            { url: config.mcpUrl },
          );
        }
        return;
      }

      if (expectsResponse && emittedCount === 0) {
        emitErrorForMessage(
          msg,
          requestIds,
          -32603,
          'Brain MCP server returned text/event-stream with zero valid JSON-RPC payloads',
          { url: config.mcpUrl },
        );
      }
      return;
    }

    const rawBody = await res.text();
    debugLog(`<- ${res.status} content-type=${contentType || 'none'} bytes=${rawBody.length}`);

    if (!rawBody.trim()) {
      if (expectsResponse) {
        emitErrorForMessage(
          msg,
          requestIds,
          -32603,
          'Brain MCP server returned empty response body for JSON-RPC request',
          { status: res.status, url: config.mcpUrl },
        );
      }
      return;
    }

    try {
      const parsed = JSON.parse(rawBody);
      maybeCaptureProtocolVersion(parsed);
      writeJsonLine(parsed);
    } catch (err) {
      debugLog('Failed to parse server JSON response:', err.message);
      emitErrorForMessage(
        msg,
        requestIds,
        -32603,
        `Invalid JSON received from Brain MCP server: ${err.message}`,
        { url: config.mcpUrl },
      );
    }
  }

  async function closeSession() {
    if (!sessionId) return;
    const headers = { 'Mcp-Session-Id': sessionId };
    if (config.apiKey) {
      headers.Authorization = `Bearer ${config.apiKey}`;
    }
    if (protocolVersion) {
      headers['MCP-Protocol-Version'] = protocolVersion;
    }
    try {
      await fetch(config.mcpUrl, {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(2000),
      });
      debugLog(`Closed session ${sessionId}`);
    } catch {
      // Best-effort cleanup only
    }
  }

  return { forwardMessage, closeSession, debugLog };
}

async function main() {
  let config;
  try {
    config = parseArgs();
  } catch (err) {
    process.stderr.write(`[brain-mcp-stdio] Error: ${err.message}\n`);
    process.exit(1);
  }

  if (config.help) {
    printHelp();
    process.exit(0);
  }

  if (config.selfTest) {
    try {
      runSelfTest();
      process.exit(0);
    } catch (err) {
      process.stderr.write(`[brain-mcp-stdio] ${err.message}\n`);
      process.exit(1);
    }
  }

  const bridge = createBridge(config);
  bridge.debugLog(
    `Starting bridge -> ${config.mcpUrl} (auth=${config.apiKey ? 'bearer' : 'none'})`,
  );

  let buffer = '';
  let chain = Promise.resolve();
  let shuttingDown = false;

  const enqueueLine = (line) => {
    const trimmed = line.replace(/\r$/, '').trim();
    if (!trimmed) return;
    chain = chain.then(() => bridge.forwardMessage(trimmed)).catch((err) => {
      bridge.debugLog('Unhandled queue error:', err?.message || String(err));
    });
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      enqueueLine(line);
    }
  });

  process.stdin.on('end', async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (buffer.trim()) {
      enqueueLine(buffer);
      buffer = '';
    }
    try {
      await chain;
      await bridge.closeSession();
      await flushStdout();
    } finally {
      process.exit(0);
    }
  });

  process.stdin.on('error', (err) => {
    bridge.debugLog('stdin error:', err.message);
  });

  const handleSignal = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await bridge.closeSession();
      await flushStdout();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
}

function isRunningAsEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isRunningAsEntrypoint()) {
  main();
}
