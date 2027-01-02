#!/usr/bin/env node
/**
 * Brain Universal Cross-Agent Memory — End-to-End Verification & Benchmark Suite
 *
 * Requires Node 22+ (uses native fetch, WebSocket, node:crypto, node:child_process, node:assert).
 * Zero external npm dependencies.
 *
 * Environment variables:
 *   BRAIN_URL          Base URL of running Brain server (default: http://127.0.0.1:8787)
 *   BRAIN_API_KEY      Optional Bearer API key (used in secured mode)
 *   ADMIN_PASSCODE     Optional Admin passcode (used for login & OAuth consent in secured mode)
 *   SKIP_DOCKER_PSQL   Set to "1" to skip `docker compose exec -T db psql` checks
 *   SKIP_STDIO         Set to "1" to skip `scripts/brain-mcp-stdio.mjs` test
 *   SKIP_BROWSER       Set to "1" to skip Playwright browser E2E verification
 *   ALLOW_FRESH_DB     Set to "1" to skip historical baseline floor checks
 *   BENCH_COUNT        Number of writes in throughput benchmark (default: 100)
 *   EMBEDDING_WAIT_MS  Max ms to wait for background ONNX embeddings (default: 120000)
 *
 * Flags:
 *   --secured-only     Run only Health + Auth/OAuth 2.1/API Key security verification
 */

import assert from "node:assert/strict";
import { testWorkspaceBlobs, testMemoryAttachments } from "./file-blobs.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// Resolve the local dependency or a test-only installation provided via NODE_PATH.
const loadPlaywright = () => createRequire(import.meta.url)("playwright");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const BRAIN_URL = (process.env.BRAIN_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const INITIAL_API_KEY = process.env.BRAIN_API_KEY || "";
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || "";
const SKIP_DOCKER_PSQL = process.env.SKIP_DOCKER_PSQL === "1";
const SKIP_STDIO = process.env.SKIP_STDIO === "1";
const SKIP_BROWSER = process.env.SKIP_BROWSER === "1";
const ALLOW_FRESH_DB = process.env.ALLOW_FRESH_DB === "1";
const BENCH_COUNT = Math.max(10, Number.parseInt(process.env.BENCH_COUNT || "100", 10));
const EMBEDDING_WAIT_MS = Math.max(10000, Number.parseInt(process.env.EMBEDDING_WAIT_MS || "120000", 10));
const SECURED_ONLY = process.argv.includes("--secured-only");

const RUN_ID = crypto.randomBytes(4).toString("hex");

// Shared mutable state across tests
const ctx = {
  authMode: "local_open",
  bearerToken: INITIAL_API_KEY,
  mcpSessionId: null,
  rpcId: 1,
  baselineStatusCounts: null,
  baselineDbCounts: null,
  quantumThreadId: null,
  quantumTopicId: null,
  quantumMemoryIds: [],
  semanticMemoryId: null,
  privateMemoryId: null,
  throwawayMemoryId: null,
  projectId: null,
  wsSparkId: null,
  wsMoabId: null,
  workflowId: null,
  scheduleId: null,
  connectorIds: [],
};

const results = [];

function log(msg) {
  console.log(msg);
}

async function runTest(name, fn) {
  const start = performance.now();
  try {
    const detail = await fn();
    const ms = Math.round(performance.now() - start);
    results.push({ name, status: "PASS", ms, detail: detail || "" });
    log(`  [PASS] ${name} (${ms}ms)${detail ? ` — ${detail}` : ""}`);
    return true;
  } catch (err) {
    const ms = Math.round(performance.now() - start);
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, status: "FAIL", ms, error: message });
    log(`  [FAIL] ${name} (${ms}ms)\n         ${message}`);
    if (process.env.E2E_VERBOSE === "1" && err instanceof Error && err.stack) {
      console.error(err.stack);
    }
    return false;
  }
}

function skipTest(name, reason) {
  results.push({ name, status: "SKIP", ms: 0, detail: reason });
  log(`  [SKIP] ${name} — ${reason}`);
}

function authHeaders(extra = {}, tokenOverride = undefined) {
  const headers = { ...extra };
  const token = tokenOverride !== undefined ? tokenOverride : ctx.bearerToken;
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

async function httpJson(urlPath, options = {}) {
  const {
    method = "GET",
    body = undefined,
    headers = {},
    token = undefined,
    expectedStatus = null,
    redirect = "follow",
  } = options;

  const reqHeaders = authHeaders(headers, token);
  let reqBody = body;
  if (body !== undefined && typeof body === "object" && !(body instanceof URLSearchParams) && typeof body !== "string") {
    reqHeaders["Content-Type"] = reqHeaders["Content-Type"] || "application/json";
    reqBody = JSON.stringify(body);
  }

  const res = await fetch(`${BRAIN_URL}${urlPath}`, {
    method,
    headers: reqHeaders,
    body: reqBody,
    redirect,
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (expectedStatus !== null) {
    const allowed = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
    assert.ok(
      allowed.includes(res.status),
      `${method} ${urlPath} expected status ${allowed.join("|")}, got ${res.status}. Body: ${text.slice(0, 500)}`
    );
  }

  return { status: res.status, headers: res.headers, text, json };
}

function parseSseOrJson(text, contentType) {
  const trimmed = (text || "").trim();
  if (!trimmed) return null;
  if ((contentType || "").includes("text/event-stream") || trimmed.startsWith("data:") || trimmed.startsWith("event:")) {
    const lines = trimmed.split(/\r?\n/);
    const dataChunks = [];
    for (const line of lines) {
      if (line.startsWith("data:")) {
        dataChunks.push(line.slice(5).trim());
      }
    }
    for (let i = dataChunks.length - 1; i >= 0; i--) {
      if (!dataChunks[i]) continue;
      try {
        return JSON.parse(dataChunks[i]);
      } catch {
        // continue
      }
    }
    throw new Error(`Could not parse JSON-RPC payload from SSE response: ${trimmed.slice(0, 300)}`);
  }
  return JSON.parse(trimmed);
}

async function mcpRequest(method, params = undefined, opts = {}) {
  const {
    isNotification = false,
    sessionId = ctx.mcpSessionId,
    token = undefined,
    expectedStatus = null,
  } = opts;

  const payload = { jsonrpc: "2.0", method };
  if (!isNotification) {
    payload.id = ctx.rpcId++;
  }
  if (params !== undefined) {
    payload.params = params;
  }

  const headers = authHeaders(
    {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    token
  );
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }

  const res = await fetch(`${BRAIN_URL}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });

  const returnedSession = res.headers.get("mcp-session-id");
  if (returnedSession && !opts.ignoreSessionUpdate) {
    ctx.mcpSessionId = returnedSession;
  }

  const text = await res.text();
  const contentType = res.headers.get("content-type") || "";

  if (expectedStatus !== null) {
    const allowed = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
    assert.ok(
      allowed.includes(res.status),
      `MCP ${method} expected status ${allowed.join("|")}, got ${res.status}. Body: ${text.slice(0, 500)}`
    );
  }

  if (isNotification && (res.status === 202 || res.status === 204 || !text.trim())) {
    return { status: res.status, headers: res.headers, rpc: null };
  }

  let rpc = null;
  if (text.trim()) {
    try {
      rpc = parseSseOrJson(text, contentType);
    } catch {
      rpc = null;
    }
  }

  return { status: res.status, headers: res.headers, text, rpc };
}

function parseMcpToolResult(rpcResponse, toolName) {
  assert.ok(rpcResponse, `MCP ${toolName} returned empty RPC body`);
  assert.equal(rpcResponse.error, undefined, `MCP ${toolName} returned JSON-RPC error: ${JSON.stringify(rpcResponse.error)}`);
  assert.ok(rpcResponse.result, `MCP ${toolName} missing result: ${JSON.stringify(rpcResponse)}`);
  assert.notEqual(
    rpcResponse.result.isError,
    true,
    `MCP ${toolName} returned tool error: ${JSON.stringify(rpcResponse.result)}`
  );

  const content = rpcResponse.result.content || [];
  const rawText = content
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");

  let parsed = null;
  if (rpcResponse.result.structuredContent && typeof rpcResponse.result.structuredContent === "object") {
    parsed = rpcResponse.result.structuredContent;
  } else if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { text: rawText };
    }
  } else {
    parsed = rpcResponse.result;
  }

  return { parsed, rawText, result: rpcResponse.result };
}

async function mcpToolCall(name, args = {}, opts = {}) {
  const res = await mcpRequest("tools/call", { name, arguments: args }, { expectedStatus: 200, ...opts });
  return parseMcpToolResult(res.rpc, name);
}

function runDockerPsql(sql) {
  const cmd = `psql -U "\${POSTGRES_USER:-brain}" -d "\${POSTGRES_DB:-brain}" -tAc ${JSON.stringify(sql)}`;
  const out = execFileSync("docker", ["compose", "exec", "-T", "db", "sh", "-c", cmd], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return out.trim();
}

function base64Url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function tokenizeWords(text) {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3)
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// Group 1: Health & Status + Auth Bootstrap
// ============================================================================
async function suiteHealthAndStatus() {
  log("\n=== 1. Health & Status ===");

  await runTest("GET /api/health confirms DB & pgvectorscale", async () => {
    const { json } = await httpJson("/api/health", { expectedStatus: 200, token: "" });
    assert.equal(json.status, "ok", `Expected status=ok, got ${JSON.stringify(json)}`);
    assert.equal(json.db, "connected", `Expected db=connected, got ${JSON.stringify(json)}`);
    assert.equal(json.pgvectorscale, true, `Expected pgvectorscale=true, got ${JSON.stringify(json)}`);
    return `status=${json.status}, pgvectorscale=${json.pgvectorscale}`;
  });

  await runTest("GET /api/auth/me detects auth_mode & establishes session if secured", async () => {
    const { json } = await httpJson("/api/auth/me", { expectedStatus: 200 });
    assert.ok(
      json.auth_mode === "local_open" || json.auth_mode === "secured",
      `Unexpected auth_mode: ${JSON.stringify(json)}`
    );
    ctx.authMode = json.auth_mode;

    if (ctx.authMode === "secured" && !ctx.bearerToken) {
      assert.ok(
        ADMIN_PASSCODE,
        "Server is in AUTH_MODE=secured; set ADMIN_PASSCODE or BRAIN_API_KEY to authenticate E2E suite"
      );
      const login = await httpJson("/api/auth/login", {
        method: "POST",
        body: { passcode: ADMIN_PASSCODE },
        token: "",
        expectedStatus: 200,
      });
      const tok = login.json?.token || login.json?.session_token || login.json?.access_token;
      assert.ok(tok, `POST /api/auth/login did not return token: ${login.text}`);
      ctx.bearerToken = tok;
    }

    return `auth_mode=${ctx.authMode}, authenticated=${Boolean(json.authenticated || ctx.bearerToken)}`;
  });

  await runTest("GET /api/status returns queue & entity counts (and records R5 baseline)", async () => {
    const { json } = await httpJson("/api/status", { expectedStatus: 200 });
    assert.ok(json.auth_mode, "missing auth_mode");
    assert.ok(json.embedding_provider, "missing embedding_provider");
    assert.ok(json.queue && typeof json.queue.pending_memories === "number", `invalid queue: ${JSON.stringify(json.queue)}`);
    assert.ok(typeof json.queue.ready_memories === "number", "missing queue.ready_memories");
    assert.ok(typeof json.queue.failed_memories === "number", "missing queue.failed_memories");
    assert.ok(json.counts && typeof json.counts.memories === "number", `invalid counts: ${JSON.stringify(json.counts)}`);
    ctx.baselineStatusCounts = { ...json.counts };

    if (!SKIP_DOCKER_PSQL) {
      const row = runDockerPsql(
        "SELECT (SELECT count(*) FROM memories) || ',' || (SELECT count(*) FROM threads) || ',' || (SELECT count(*) FROM topics) || ',' || (SELECT count(*) FROM graph_nodes) || ',' || (SELECT count(*) FROM graph_edges);"
      );
      const parts = row.split(",").map((x) => Number.parseInt(x.trim(), 10));
      if (parts.length === 5 && parts.every((n) => Number.isFinite(n))) {
        ctx.baselineDbCounts = {
          memories: parts[0],
          threads: parts[1],
          topics: parts[2],
          graph_nodes: parts[3],
          graph_edges: parts[4],
        };
      }
    }
    return `provider=${json.embedding_provider} (${json.embedding_model || "default"}), memories=${json.counts.memories}`;
  });
}

// ============================================================================
// Group 2: Postgres DiskANN Index Verification
// ============================================================================
async function suitePostgresDiskann() {
  log("\n=== 2. Postgres Extensions & pgvectorscale DiskANN Indexes ===");
  if (SKIP_DOCKER_PSQL) {
    skipTest("Postgres extensions & DiskANN verification", "SKIP_DOCKER_PSQL=1");
    return;
  }

  await runTest("Postgres has vector, vectorscale & pgcrypto extensions", async () => {
    const out = runDockerPsql(
      "SELECT extname FROM pg_extension WHERE extname IN ('vector','vectorscale','pgcrypto') ORDER BY extname;"
    );
    const exts = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const req of ["pgcrypto", "vector", "vectorscale"]) {
      assert.ok(exts.includes(req), `Missing Postgres extension '${req}'. Found: ${exts.join(", ")}`);
    }
    return `extensions=[${exts.join(", ")}]`;
  });

  await runTest("Postgres has DiskANN indexes on memories & graph_nodes plus GIN FTS index", async () => {
    const diskannOut = runDockerPsql(
      "SELECT tablename || ':' || indexname FROM pg_indexes WHERE indexdef ILIKE '%USING diskann%' ORDER BY tablename, indexname;"
    );
    const diskannIndexes = diskannOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    assert.ok(
      diskannIndexes.some((x) => x.startsWith("memories:")),
      `Missing DiskANN index on memories table. Found: ${diskannIndexes.join(", ")}`
    );
    assert.ok(
      diskannIndexes.some((x) => x.startsWith("graph_nodes:")),
      `Missing DiskANN index on graph_nodes table. Found: ${diskannIndexes.join(", ")}`
    );

    const ginOut = runDockerPsql(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'memories' AND indexdef ILIKE '%USING gin%';"
    );
    const ginIndexes = ginOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    assert.ok(ginIndexes.length >= 1, "Missing GIN full-text index on memories");

    return `diskann=[${diskannIndexes.join(", ")}], gin=[${ginIndexes.join(", ")}]`;
  });

  await runTest("Postgres has exact zero-duplicate canonical indexes & embedding_claimed_at columns", async () => {
    const colOut = runDockerPsql(
      "SELECT table_name || '.' || column_name FROM information_schema.columns WHERE table_schema='public' AND column_name='embedding_claimed_at' ORDER BY table_name;"
    );
    const cols = colOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    assert.deepEqual(
      cols,
      ["graph_nodes.embedding_claimed_at", "memories.embedding_claimed_at"],
      `Missing embedding_claimed_at columns. Found: ${cols.join(", ")}`
    );

    const expectedCanonical = [
      "idx_memories_embedding_diskann",
      "idx_graph_nodes_embedding_diskann",
      "idx_memories_search_tsv",
      "idx_threads_date_topic",
      "idx_threads_date_updated",
      "idx_threads_topic_id",
      "idx_threads_last_agent",
      "idx_threads_updated_at",
      "idx_memories_date_topic_agent",
      "idx_memories_thread_turn",
      "idx_memories_topic_id",
      "idx_memories_source_agent",
      "idx_memories_created_at",
      "idx_memories_pending_embedding",
      "idx_graph_nodes_pending_embedding",
      "idx_graph_nodes_type_canonical",
      "idx_graph_nodes_mention_count",
      "idx_graph_edges_source_id",
      "idx_graph_edges_target_id",
      "idx_graph_edges_evidence_memory",
      "idx_memory_entities_node_id",
      "idx_oauth_codes_expires",
      "idx_oauth_tokens_client",
      "idx_oauth_tokens_expires",
      "idx_activity_events_created_at",
      // R1-R4 canonical indexes (SPEC.md §2.2)
      "idx_memories_memory_type",
      "idx_memories_external_id",
      "idx_workspaces_project_id",
      "idx_workspace_snapshots_ws",
      "idx_workspace_files_ws_path",
      "idx_workspace_files_project_id",
      "idx_code_symbols_ws_name",
      "idx_file_attachments_blob",
      "idx_file_attachments_memory",
      "idx_code_symbols_file_id",
      "idx_workflows_project_ws",
      "idx_task_runs_status_created",
      "idx_task_runs_workspace",
      "idx_task_run_nodes_run_id",
      "idx_scheduled_tasks_due",
      "idx_ingestion_connectors_type",
      "idx_ingestion_runs_connector",
      // R6 canonical indexes (Workflow Builder)
      "idx_workflows_category",
      "idx_workflow_model_providers_kind",
      "idx_workflow_templates_category",
    ];

    const idxOut = runDockerPsql(
      "SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname LIKE 'idx_%' ORDER BY indexname;"
    );
    const actualIndexes = idxOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const name of expectedCanonical) {
      assert.ok(actualIndexes.includes(name), `Missing canonical index '${name}'`);
    }
    assert.equal(
      actualIndexes.length,
      expectedCanonical.length,
      `Expected exactly ${expectedCanonical.length} canonical idx_* indexes (zero duplicates), found ${actualIndexes.length}: ${actualIndexes.join(", ")}`
    );

    // Also verify zero duplicate index expressions on the same table
    const dupOut = runDockerPsql(
      "SELECT tablename || ':' || regexp_replace(indexdef, 'INDEX [^ ]+ ON', 'INDEX ON') FROM pg_indexes WHERE schemaname='public' AND indexname LIKE 'idx_%';"
    );
    const normalizedDefs = dupOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    assert.equal(
      new Set(normalizedDefs).size,
      normalizedDefs.length,
      `Duplicate index definitions detected in pg_indexes!`
    );

    return `${actualIndexes.length} canonical indexes (0 duplicates) + embedding_claimed_at verified`;
  });
}

// ============================================================================
// Group 3: Full MCP Streamable HTTP Lifecycle
// ============================================================================
async function suiteMcpLifecycle() {
  log("\n=== 3. MCP Streamable HTTP Lifecycle (POST /mcp) ===");

  await runTest("MCP initialize + notifications/initialized + ping", async () => {
    const init = await mcpRequest(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "brain-e2e-verifier", version: "1.0.0" },
      },
      { expectedStatus: 200 }
    );
    assert.ok(init.rpc?.result?.protocolVersion, `Missing protocolVersion: ${JSON.stringify(init.rpc)}`);
    assert.ok(init.rpc?.result?.serverInfo?.name, `Missing serverInfo: ${JSON.stringify(init.rpc)}`);
    assert.ok(init.rpc?.result?.capabilities?.tools, "Missing tools capability");
    assert.ok(init.rpc?.result?.capabilities?.prompts, "Missing prompts capability");
    assert.ok(init.rpc?.result?.capabilities?.resources, "Missing resources capability");
    for (const feature of ["brain://guide", "impact", "code_rename", "code_get_source"]) {
      assert.ok(init.rpc.result.instructions.includes(feature), `Missing initialization guidance for ${feature}`);
    }

    await mcpRequest("notifications/initialized", {}, { isNotification: true, expectedStatus: [200, 202, 204] });

    const ping = await mcpRequest("ping", {}, { expectedStatus: 200 });
    assert.equal(ping.rpc?.error, undefined, `MCP ping failed: ${JSON.stringify(ping.rpc)}`);

    return `protocol=${init.rpc.result.protocolVersion}, session=${ctx.mcpSessionId || "stateless"}`;
  });

  await runTest("MCP tools/list exposes all 14 Brain tools with schemas", async () => {
    const res = await mcpRequest("tools/list", {}, { expectedStatus: 200 });
    const tools = res.rpc?.result?.tools || [];
    const names = tools.map((t) => t.name);
    const expectedTools = [
      "memory_recall",
      "memory_resume",
      "memory_store_turn",
      "memory_update_handoff",
      "memory_graph_query",
      "memory_list_timeline",
      "memory_manage",
      "workspace_list",
      "workspace_sync_status",
      "code_graph_query",
      "code_get_file",
      "code_get_symbol",
      "code_rename",
      "code_get_source",
    ];
    for (const toolName of expectedTools) {
      assert.ok(names.includes(toolName), `Missing MCP tool '${toolName}'. Found: ${names.join(", ")}`);
      const def = tools.find((t) => t.name === toolName);
      assert.ok(def.inputSchema && def.inputSchema.type === "object", `Tool ${toolName} missing object inputSchema`);
    }
    return `${expectedTools.length}/${expectedTools.length} tools verified`;
  });

  await runTest("MCP prompts/list & prompts/get expose all four prompts", async () => {
    const res = await mcpRequest("prompts/list", {}, { expectedStatus: 200 });
    const prompts = res.rpc?.result?.prompts || [];
    const names = prompts.map((p) => p.name);
    for (const p of ["brain-loop", "brain-resume", "brain-handoff", "brain-code"]) {
      assert.ok(names.includes(p), `Missing MCP prompt '${p}'. Found: ${names.join(", ")}`);
    }

    const workspace_id = "c11681be-7f22-45e8-a489-4a6ac0d17180";
    const code = await mcpRequest("prompts/get", { name: "brain-code", arguments: { workspace_id } });
    const guide = code.rpc.result.messages[0].content.text;
    for (const feature of [workspace_id, "impact", "changed_paths", "code_get_source", "expected_snapshot_id"]) {
      assert.ok(guide.includes(feature), `Missing guidance for ${feature}`);
    }
    const got = await mcpRequest(
      "prompts/get",
      { name: "brain-resume", arguments: { topic: "quantum-compiler" } },
      { expectedStatus: 200 }
    );
    const messages = got.rpc?.result?.messages || [];
    assert.ok(messages.length >= 1, `prompts/get returned no messages: ${JSON.stringify(got.rpc)}`);
    return `prompts=[${names.join(", ")}]`;
  });

  await runTest("MCP resources/list & resources/read expose four resources including the agent guide", async () => {
    const res = await mcpRequest("resources/list", {}, { expectedStatus: 200 });
    const resources = res.rpc?.result?.resources || [];
    const uris = resources.map((r) => r.uri);
    for (const u of ["brain://timeline/recent", "brain://handoff/latest", "brain://topics", "brain://guide"]) {
      assert.ok(uris.includes(u), `Missing MCP resource '${u}'. Found: ${uris.join(", ")}`);
    }

    const guide = await mcpRequest("resources/read", { uri: "brain://guide" });
    const loop = await mcpRequest("prompts/get", { name: "brain-loop" });
    assert.equal(guide.rpc.result.contents[0].text, loop.rpc.result.messages[0].content.text);
    assert.match(guide.rpc.result.contents[0].text, /code_rename/);
    const readRes = await mcpRequest("resources/read", { uri: "brain://topics" }, { expectedStatus: 200 });
    const contents = readRes.rpc?.result?.contents || [];
    assert.ok(contents.length >= 1, `resources/read returned no contents: ${JSON.stringify(readRes.rpc)}`);
    return `resources=[${uris.join(", ")}]`;
  });
}

// ============================================================================
// Group 4: Cross-Agent Conversation Continuity, Embeddings, Semantic Recall & Graph
// ============================================================================
async function suiteCrossAgentContinuity() {
  log("\n=== 4. Cross-Agent Continuity, Real ONNX Embeddings, Semantic Recall & Graph ===");

  await runTest("Turn 1 (chatgpt): memory_store_turn creates topic, thread, entities & relations", async () => {
    const { parsed } = await mcpToolCall("memory_store_turn", {
      source_agent: "chatgpt",
      topic: "quantum-compiler",
      thread_title: `Fault-Tolerant Quantum Compiler Architecture (${RUN_ID})`,
      model: "gpt-4.1",
      user_message:
        "Let's design a fault-tolerant compiler pipeline for planar surface codes on superconducting qubits using magic state distillation and lattice surgery.",
      assistant_message:
        "We should introduce a ZX-calculus T-gate reduction pass before lattice surgery scheduling, targeting planar surface code distance d=15 mapped onto a heavy-hex topology.",
      summary: "Initial surface-code quantum compiler architecture with ZX-calculus optimization",
      tags: ["quantum", "compiler", "surface-code", RUN_ID],
      handoff: {
        current_goal: "Design fault-tolerant lattice surgery compiler pipeline",
        key_decisions: [
          "Use ZX-calculus for T-gate reduction",
          "Target planar surface code distance d=15",
        ],
        open_next_steps: [
          "Benchmark routing overhead on heavy-hex topology",
          "Evaluate decoder latency budget",
        ],
        summary: "Initial architecture for surface-code quantum compiler",
      },
      entities: [
        {
          name: "ZX-Calculus Optimizer",
          node_type: "concept",
          description: "Graph-based Clifford+T circuit simplification pass",
        },
        {
          name: "Surface Code d15",
          node_type: "project",
          description: "Planar topological error correction layout",
        },
        {
          name: "Heavy-Hex Topology",
          node_type: "entity",
          description: "Sparse superconducting qubit connectivity graph",
        },
      ],
      relations: [
        {
          source: "ZX-Calculus Optimizer",
          source_type: "concept",
          relation: "optimizes_for",
          target: "Surface Code d15",
          target_type: "project",
        },
        {
          source: "Surface Code d15",
          source_type: "project",
          relation: "mapped_onto",
          target: "Heavy-Hex Topology",
          target_type: "entity",
        },
      ],
    });

    assert.ok(parsed.thread_id, `Missing thread_id in response: ${JSON.stringify(parsed)}`);
    assert.ok(Array.isArray(parsed.memory_ids) && parsed.memory_ids.length >= 1, `Missing memory_ids: ${JSON.stringify(parsed)}`);
    assert.ok((parsed.graph_nodes_upserted ?? 0) >= 3, `Expected >=3 graph nodes upserted: ${JSON.stringify(parsed)}`);
    assert.ok((parsed.graph_edges_upserted ?? 0) >= 2, `Expected >=2 graph edges upserted: ${JSON.stringify(parsed)}`);

    ctx.quantumThreadId = parsed.thread_id;
    ctx.quantumTopicId = parsed.topic_id || null;
    ctx.quantumMemoryIds.push(...parsed.memory_ids);
    return `thread=${parsed.thread_id.slice(0, 8)}, memories=${parsed.memory_ids.length}, latency=${parsed.latency_ms}ms`;
  });

  await runTest("Turn 2 (claude): continues same thread, updates decisions/next_steps & graph", async () => {
    assert.ok(ctx.quantumThreadId, "Requires Turn 1 thread_id");
    const { parsed } = await mcpToolCall("memory_store_turn", {
      source_agent: "claude",
      topic: "quantum-compiler",
      thread_id: ctx.quantumThreadId,
      model: "claude-sonnet-4",
      user_message:
        "Now let's specify the real-time cryogenic syndrome decoder latency budget to prevent backlog divergence.",
      assistant_message:
        "Implement a Union-Find decoder in pipelined FPGA logic sustaining under 400 nanoseconds per syndrome measurement round, and validate logical error thresholds using Stim Monte Carlo simulations.",
      summary: "Selected 400ns pipelined Union-Find FPGA syndrome decoder and Stim validation",
      tags: ["decoder", "fpga", "union-find", RUN_ID],
      handoff: {
        current_goal: "Design fault-tolerant lattice surgery compiler pipeline and sub-400ns FPGA decoder",
        key_decisions: [
          "Use ZX-calculus for T-gate reduction",
          "Target planar surface code distance d=15",
          "Adopt Union-Find FPGA decoder under 400ns per round",
        ],
        open_next_steps: [
          "Synthesize Verilog prototype for Union-Find decoder",
          "Verify logical error rate via Stim",
        ],
        summary: "Compiler architecture plus sub-400ns Union-Find FPGA decoder specification",
      },
      entities: [
        {
          name: "Union-Find FPGA Decoder",
          node_type: "concept",
          description: "Pipelined hardware syndrome decoder running below 400ns",
        },
        {
          name: "Stim Simulator",
          node_type: "entity",
          description: "Fast stabilizer circuit simulator for threshold benchmarks",
        },
      ],
      relations: [
        {
          source: "Surface Code d15",
          source_type: "project",
          relation: "decoded_by",
          target: "Union-Find FPGA Decoder",
          target_type: "concept",
        },
        {
          source: "Union-Find FPGA Decoder",
          source_type: "concept",
          relation: "validated_with",
          target: "Stim Simulator",
          target_type: "entity",
        },
      ],
    });

    assert.equal(parsed.thread_id, ctx.quantumThreadId, "Turn 2 did not attach to existing thread_id");
    assert.ok(Array.isArray(parsed.memory_ids) && parsed.memory_ids.length >= 1, "Turn 2 returned no memory_ids");
    ctx.quantumMemoryIds.push(...parsed.memory_ids);
    return `attached to thread=${ctx.quantumThreadId.slice(0, 8)}, nodes_upserted=${parsed.graph_nodes_upserted}`;
  });

  await runTest("memory_update_handoff updates thread handoff cleanly", async () => {
    assert.ok(ctx.quantumThreadId, "Requires quantum thread_id");
    const { parsed } = await mcpToolCall("memory_update_handoff", {
      thread_id: ctx.quantumThreadId,
      open_next_steps: [
        "Synthesize Verilog prototype for Union-Find decoder",
        "Verify logical error rate via Stim",
        "Profile heavy-hex SWAP routing depth",
      ],
    });
    assert.ok(parsed, "memory_update_handoff returned empty payload");
    return `handoff updated`;
  });

  await runTest("Turn 3 (antigravity): memory_resume returns complete cross-agent handoff brief", async () => {
    assert.ok(ctx.quantumThreadId, "Requires quantum thread_id");
    const { parsed, rawText } = await mcpToolCall("memory_resume", {
      topic: "quantum-compiler",
      thread_id: ctx.quantumThreadId,
      target_agent: "antigravity",
      recent_turns: 8,
    });

    const blob = `${rawText}\n${JSON.stringify(parsed)}`.toLowerCase();
    assert.ok(blob.includes("chatgpt"), `Handoff brief missing chatgpt provenance: ${blob.slice(0, 400)}`);
    assert.ok(blob.includes("claude"), `Handoff brief missing claude provenance: ${blob.slice(0, 400)}`);
    assert.ok(blob.includes("union-find"), "Handoff brief missing updated Union-Find decision");
    assert.ok(blob.includes("stim"), "Handoff brief missing Stim next step");
    assert.ok(blob.includes("heavy-hex"), "Handoff brief missing updated SWAP routing next step / entity");
    assert.ok(blob.includes("zx-calculus"), "Handoff brief missing Turn 1 context / graph node");

    if (typeof parsed === "object" && parsed.handoff_brief) {
      assert.ok(parsed.handoff_brief.length > 100, "handoff_brief markdown is unexpectedly short");
    }
    return `ChatGPT + Claude provenance, goal/decisions/next_steps, turns & graph nodes verified`;
  });

  await runTest("Store dedicated zero-keyword-overlap memory & private memory for recall/manage tests", async () => {
    const semanticStore = await mcpToolCall("memory_store_turn", {
      source_agent: "grok",
      topic: `nature-journal-${RUN_ID}`,
      thread_title: `Autumn Meadow Notes (${RUN_ID})`,
      content:
        "My golden retriever puppy loves chasing tennis balls across the emerald meadow behind our farmhouse every crisp autumn sunrise.",
      summary: "Golden retriever playing with tennis balls in the autumn meadow at sunrise",
      tags: ["semantic-probe", RUN_ID],
    });
    assert.ok(semanticStore.parsed.memory_ids?.length >= 1, "Failed to store semantic probe memory");
    ctx.semanticMemoryId = semanticStore.parsed.memory_ids[0];

    const privateStore = await mcpToolCall("memory_store_turn", {
      source_agent: "cursor",
      topic: "quantum-compiler",
      thread_id: ctx.quantumThreadId,
      content: `Confidential off-the-record canary secret token ${RUN_ID}-cobalt-orchid`,
      is_private: true,
      tags: ["private-probe"],
    });
    assert.ok(privateStore.parsed.memory_ids?.length >= 1, "Failed to store private probe memory");
    ctx.privateMemoryId = privateStore.parsed.memory_ids[0];

    const throwaway = await mcpToolCall("memory_store_turn", {
      source_agent: "windsurf",
      topic: "quantum-compiler",
      thread_id: ctx.quantumThreadId,
      content: `Temporary throwaway note to test deletion ${RUN_ID}`,
    });
    ctx.throwawayMemoryId = throwaway.parsed.memory_ids[0];

    return `stored semantic=${ctx.semanticMemoryId.slice(0, 8)}, private=${ctx.privateMemoryId.slice(0, 8)}`;
  });

  await runTest("Background local ONNX worker generates real 384-dim embeddings (embedding_status='ready')", async () => {
    const deadline = Date.now() + EMBEDDING_WAIT_MS;
    let lastStatus = null;

    while (Date.now() < deadline) {
      const { json } = await httpJson("/api/status", { expectedStatus: 200 });
      lastStatus = json;
      const pending = json.queue.pending_memories + json.queue.pending_nodes;
      if (json.queue.ready_memories >= 3 && pending === 0) {
        break;
      }
      await sleep(1000);
    }

    assert.ok(lastStatus, "Failed to fetch /api/status");
    assert.equal(
      lastStatus.queue.failed_memories,
      0,
      `Embedding worker reported failed_memories=${lastStatus.queue.failed_memories}`
    );
    assert.ok(
      lastStatus.queue.ready_memories >= 3 && lastStatus.queue.pending_memories === 0,
      `Timed out after ${EMBEDDING_WAIT_MS}ms waiting for embeddings. Queue: ${JSON.stringify(lastStatus.queue)}`
    );

    let dimsInfo = `ready=${lastStatus.queue.ready_memories}`;
    if (!SKIP_DOCKER_PSQL && ctx.semanticMemoryId) {
      const out = runDockerPsql(
        `SELECT embedding_status || ':' || vector_dims(embedding) FROM memories WHERE id = '${ctx.semanticMemoryId}';`
      );
      assert.equal(out, "ready:384", `Expected ready:384 in Postgres for ${ctx.semanticMemoryId}, got '${out}'`);
      dimsInfo += `, postgres_verified=${out}`;
    }
    return dimsInfo;
  });

  await runTest("memory_recall finds memory via pure semantic DiskANN vector search (0 shared keywords)", async () => {
    const storedContent =
      "My golden retriever puppy loves chasing tennis balls across the emerald meadow behind our farmhouse every crisp autumn sunrise.";
    const semanticQuery = "canine playing fetch outdoors during early morning";

    // Prove mathematically there is ZERO keyword overlap (words >= 3 chars)
    const contentTokens = tokenizeWords(storedContent);
    const queryTokens = tokenizeWords(semanticQuery);
    const overlap = [...queryTokens].filter((t) => contentTokens.has(t));
    assert.equal(overlap.length, 0, `Test bug: unexpected keyword overlap: ${overlap.join(", ")}`);

    const { parsed, rawText } = await mcpToolCall("memory_recall", {
      query: semanticQuery,
      limit: 5,
    });

    const haystack = `${rawText}\n${JSON.stringify(parsed)}`.toLowerCase();
    assert.ok(
      haystack.includes("golden retriever") || haystack.includes(ctx.semanticMemoryId),
      `Semantic recall failed to retrieve zero-keyword-overlap memory for query "${semanticQuery}". Response: ${haystack.slice(0, 600)}`
    );
    return `0 shared keywords, matched golden retriever memory via DiskANN`;
  });

  await runTest("memory_graph_query traverses multi-hop graph (2 hops) with evidence memories", async () => {
    const { parsed, rawText } = await mcpToolCall("memory_graph_query", {
      entity: "ZX-Calculus Optimizer",
      hops: 2,
      depth: 2,
    });

    const blob = `${rawText}\n${JSON.stringify(parsed)}`.toLowerCase();
    assert.ok(blob.includes("surface code d15"), `1-hop neighbor missing: ${blob.slice(0, 500)}`);
    assert.ok(
      blob.includes("union-find fpga decoder") || blob.includes("heavy-hex topology"),
      `2-hop neighbor missing from multi-hop traversal: ${blob.slice(0, 500)}`
    );
    const nodes = parsed.nodes || [];
    const edges = parsed.edges || [];
    const evidence = parsed.evidence_memories || [];
    assert.ok(nodes.length >= 3, `Expected >=3 nodes in 2-hop subgraph, got ${nodes.length}`);
    assert.ok(edges.length >= 2, `Expected >=2 edges in 2-hop subgraph, got ${edges.length}`);
    assert.ok(evidence.length >= 1, `Expected >=1 evidence memory, got ${evidence.length}`);
    return `nodes=${nodes.length}, edges=${edges.length}, evidence=${evidence.length}`;
  });

  await runTest("memory_list_timeline & memory_manage (pin, unpin, privacy, update, delete)", async () => {
    const tl = await mcpToolCall("memory_list_timeline", {
      topic: "quantum-compiler",
      limit: 20,
    });
    const tlBlob = `${tl.rawText}\n${JSON.stringify(tl.parsed)}`.toLowerCase();
    assert.ok(tlBlob.includes("quantum"), "memory_list_timeline missing quantum-compiler");

    // Verify private memory is hidden by default and visible with include_private: true
    const recallPublic = await mcpToolCall("memory_recall", {
      query: `${RUN_ID}-cobalt-orchid`,
      include_private: false,
      limit: 10,
    });
    assert.ok(
      !`${recallPublic.rawText}\n${JSON.stringify(recallPublic.parsed)}`.includes(`${RUN_ID}-cobalt-orchid`),
      "Private memory leaked when include_private=false!"
    );

    const recallPrivate = await mcpToolCall("memory_recall", {
      query: `${RUN_ID}-cobalt-orchid`,
      include_private: true,
      limit: 10,
    });
    assert.ok(
      `${recallPrivate.rawText}\n${JSON.stringify(recallPrivate.parsed)}`.includes(`${RUN_ID}-cobalt-orchid`),
      "Private memory not returned when include_private=true!"
    );

    // Verify memory_resume excludes private memories on the thread by default
    const resumePublic = await mcpToolCall("memory_resume", {
      thread_id: ctx.quantumThreadId,
      recent_turns: 20,
    });
    assert.ok(
      !`${resumePublic.rawText}\n${JSON.stringify(resumePublic.parsed)}`.includes(`${RUN_ID}-cobalt-orchid`),
      "Private memory leaked in memory_resume!"
    );

    // Verify a private-only thread is hidden from default GET /api/timeline
    const privThreadTitle = `Private Only Vault ${RUN_ID}`;
    const privOnly = await mcpToolCall("memory_store_turn", {
      source_agent: "cursor",
      topic: `private-vault-${RUN_ID}`,
      thread_title: privThreadTitle,
      content: `Top secret vault note ${RUN_ID}`,
      is_private: true,
    });
    const privOnlyThreadId = privOnly.parsed?.thread_id;
    const timelineDefault = await httpJson("/api/timeline", { expectedStatus: 200 });
    assert.ok(
      !timelineDefault.text.includes(privThreadTitle),
      "Private-only thread leaked in default GET /api/timeline!"
    );
    if (privOnlyThreadId) {
      await httpJson(`/api/threads/${privOnlyThreadId}`, { method: "DELETE", expectedStatus: [200, 204] });
    }

    // Pin -> verify -> unpin
    const targetMem = ctx.quantumMemoryIds[0];
    await mcpToolCall("memory_manage", { action: "pin", memory_id: targetMem });
    let threadDetail = await httpJson(`/api/threads/${ctx.quantumThreadId}`, { expectedStatus: 200 });
    let memRow = (threadDetail.json.memories || []).find((m) => m.id === targetMem);
    assert.equal(memRow?.pinned, true, "Memory was not pinned after memory_manage(pin)");

    await mcpToolCall("memory_manage", { action: "unpin", memory_id: targetMem });
    threadDetail = await httpJson(`/api/threads/${ctx.quantumThreadId}`, { expectedStatus: 200 });
    memRow = (threadDetail.json.memories || []).find((m) => m.id === targetMem);
    assert.equal(memRow?.pinned, false, "Memory was not unpinned after memory_manage(unpin)");

    // Toggle private via memory_manage
    await mcpToolCall("memory_manage", {
      action: "set_private",
      memory_id: ctx.privateMemoryId,
      is_private: false,
    });
    await mcpToolCall("memory_manage", {
      action: "set_private",
      memory_id: ctx.privateMemoryId,
      is_private: true,
    });

    // Update & delete throwaway memory
    await mcpToolCall("memory_manage", {
      action: "update_memory",
      memory_id: ctx.throwawayMemoryId,
      content: `Updated throwaway content ${RUN_ID}`,
    });
    await mcpToolCall("memory_manage", {
      action: "delete_memory",
      memory_id: ctx.throwawayMemoryId,
    });
    threadDetail = await httpJson(`/api/threads/${ctx.quantumThreadId}`, { expectedStatus: 200 });
    assert.ok(
      !(threadDetail.json.memories || []).some((m) => m.id === ctx.throwawayMemoryId),
      "Deleted throwaway memory still present in thread"
    );

    return `timeline + privacy filter + pin/unpin/update/delete verified`;
  });
}

// ============================================================================
// Group 5: scripts/brain-mcp-stdio.mjs E2E Test
// ============================================================================
async function suiteStdioBridge() {
  log("\n=== 5. Stdio MCP Bridge (scripts/brain-mcp-stdio.mjs) ===");
  const scriptPath = path.join(REPO_ROOT, "scripts", "brain-mcp-stdio.mjs");
  if (SKIP_STDIO) {
    skipTest("scripts/brain-mcp-stdio.mjs E2E", "SKIP_STDIO=1");
    return;
  }

  await runTest("brain-mcp-stdio.mjs --self-test exits 0", async () => {
    assert.ok(fs.existsSync(scriptPath), `Missing ${scriptPath}`);
    execFileSync(process.execPath, [scriptPath, "--self-test"], {
      cwd: REPO_ROOT,
      env: { ...process.env, BRAIN_URL },
      encoding: "utf8",
      timeout: 10000,
    });
    return `--self-test OK`;
  });

  await runTest("brain-mcp-stdio.mjs handles initialize -> tools/list -> memory_list_timeline over stdio", async () => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        BRAIN_URL,
        ...(ctx.bearerToken ? { BRAIN_API_KEY: ctx.bearerToken } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stderrBuf = "";
    let stdoutBuf = "";
    const responsesById = new Map();
    const waiters = new Map();

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (err) {
          throw new Error(`Invalid JSON on stdio bridge stdout: "${line}". stderr: ${stderrBuf}`);
        }
        if (parsed.id !== undefined) {
          responsesById.set(parsed.id, parsed);
          const w = waiters.get(parsed.id);
          if (w) {
            waiters.delete(parsed.id);
            w.resolve(parsed);
          }
        }
      }
    });

    function waitForId(id, timeoutMs = 10000) {
      if (responsesById.has(id)) return Promise.resolve(responsesById.get(id));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`Timeout waiting for stdio response id=${id}. stderr=${stderrBuf}`));
        }, timeoutMs);
        waiters.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
        });
      });
    }

    try {
      // 1. initialize
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "stdio-e2e", version: "1.0.0" },
          },
        }) + "\n"
      );
      const initRes = await waitForId(1);
      assert.ok(initRes.result?.serverInfo, `stdio initialize invalid: ${JSON.stringify(initRes)}`);

      // 2. notifications/initialized (no response expected)
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");

      // 3. tools/list
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
      const toolsRes = await waitForId(2);
      assert.ok(toolsRes.result.tools.some(t => t.name === "code_get_source"));
      assert.ok(toolsRes.result.tools.some(t => t.name === "code_rename"));
      assert.ok(toolsRes.result.tools.find(t => t.name === "code_graph_query").inputSchema.properties.mode.enum.includes("impact"));

      // 4. tools/call memory_list_timeline
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "memory_list_timeline", arguments: { limit: 5 } },
        }) + "\n"
      );
      const tlRes = await waitForId(3);
      assert.ok(tlRes.result?.content?.length >= 1, `stdio memory_list_timeline invalid: ${JSON.stringify(tlRes)}`);

      child.stdin.end();
      const exitCode = await new Promise((resolve) => {
        const t = setTimeout(() => {
          child.kill("SIGTERM");
          resolve(-1);
        }, 5000);
        child.once("exit", (code) => {
          clearTimeout(t);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0, `stdio bridge exited with code ${exitCode}. stderr=${stderrBuf}`);
      return `initialize + tools/list (${toolsRes.result.tools.length}) + memory_list_timeline OK`;
    } finally {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    }
  });
}

// ============================================================================
// Group 6: REST API, Analytics, Search, Thread Merge, Handoff, Import/Export/Restore
// ============================================================================
async function suiteRestAndImportExport() {
  log("\n=== 6. REST API, Search, Merge, Handoff Prompt, Import, Export & Restore ===");

  await runTest("Topics, Threads, Timeline, Graph, Analytics & Setup Configs endpoints", async () => {
    const slug = `e2e-topic-${RUN_ID}`;
    const createdTopic = await httpJson("/api/topics", {
      method: "POST",
      body: { slug, name: `E2E Topic ${RUN_ID}`, description: "Created by E2E test", color: "#10b981" },
      expectedStatus: [200, 201],
    });
    assert.ok(createdTopic.json?.id || createdTopic.json?.topic?.id, `POST /api/topics invalid: ${createdTopic.text}`);

    const topics = await httpJson("/api/topics", { expectedStatus: 200 });
    const topicList = Array.isArray(topics.json) ? topics.json : topics.json?.topics || [];
    assert.ok(topicList.some((t) => t.slug === slug), "Newly created topic not listed in GET /api/topics");

    const threads = await httpJson("/api/threads?limit=20", { expectedStatus: 200 });
    assert.ok(Array.isArray(threads.json?.threads), "GET /api/threads missing threads array");

    const timeline = await httpJson("/api/timeline", { expectedStatus: 200 });
    assert.ok(Array.isArray(timeline.json?.heatmap), "GET /api/timeline missing heatmap array");
    assert.ok(Array.isArray(timeline.json?.days), "GET /api/timeline missing days array");

    const graph = await httpJson("/api/graph?limit=100", { expectedStatus: 200 });
    assert.ok(Array.isArray(graph.json?.nodes) && graph.json.nodes.length >= 1, "GET /api/graph returned no nodes");
    assert.ok(Array.isArray(graph.json?.edges), "GET /api/graph missing edges array");

    const firstEntityNode = graph.json.nodes.find((n) => n.id && !String(n.id).startsWith("synth:")) || graph.json.nodes[0];
    if (firstEntityNode && /^[0-9a-f-]{36}$/i.test(String(firstEntityNode.id))) {
      const nodeDetail = await httpJson(`/api/graph/node/${firstEntityNode.id}`, { expectedStatus: 200 });
      assert.ok(nodeDetail.json?.node, "GET /api/graph/node/:id missing node");
      assert.ok(Array.isArray(nodeDetail.json?.neighbors), "GET /api/graph/node/:id missing neighbors");
      assert.ok(Array.isArray(nodeDetail.json?.evidence_memories), "GET /api/graph/node/:id missing evidence_memories");
    }

    const analytics = await httpJson("/api/analytics", { expectedStatus: 200 });
    assert.ok(analytics.json?.totals, "GET /api/analytics missing totals");
    assert.equal(typeof analytics.json.workload.symbols, "number");
    assert.equal(typeof analytics.json.workload.enabled, "number");
    assert.ok(Array.isArray(analytics.json?.by_agent), "GET /api/analytics missing by_agent");
    assert.ok(Array.isArray(analytics.json?.by_date), "GET /api/analytics missing by_date");
    assert.ok(Array.isArray(analytics.json?.top_topics), "GET /api/analytics missing top_topics");

    const setup = await httpJson(`/api/setup/configs?url=${encodeURIComponent(BRAIN_URL)}`, { expectedStatus: 200 });
    const profiles = setup.json.agents;
    for (const agent of ["antigravity", "claude-code", "claude-desktop", "chatgpt", "grok", "cursor", "opencode",
                         "windsurf", "codex", "gemini-cli", "copilot", "cline", "continue"]) {
      const profile = profiles.find(item => item.id === agent);
      assert.ok(profile, `GET /api/setup/configs missing agent '${agent}'`);
      assert.ok(profile.cli_command.endsWith("--dry-run"));
      assert.ok(profile.instructions.includes(JSON.stringify(agent)));
      for (const feature of ["brain://guide", "impact", "code_rename", "code_get_source"]) {
        assert.ok(profile.instructions.includes(feature), `Missing ${feature} for ${agent}`);
      }
    }

    return `topics=${topicList.length}, graph_nodes=${graph.json.nodes.length}, agents=${analytics.json.by_agent.length}`;
  });

  await runTest("POST /api/search supports hybrid, vector, keyword & graph modes with score breakdown", async () => {
    for (const mode of ["hybrid", "vector", "keyword", "graph"]) {
      const res = await httpJson("/api/search", {
        method: "POST",
        body: { query: "Union-Find FPGA decoder", mode, limit: 5 },
        expectedStatus: 200,
      });
      assert.ok(Array.isArray(res.json?.results), `mode=${mode} missing results array`);
      assert.ok(Array.isArray(res.json?.matched_nodes), `mode=${mode} missing matched_nodes array`);
      if (mode === "hybrid" || mode === "keyword") {
        assert.ok(res.json.results.length >= 1, `mode=${mode} returned 0 results`);
        const top = res.json.results[0];
        assert.ok(top.memory?.id, `mode=${mode} result missing memory`);
        assert.equal(typeof top.combined_score, "number", `mode=${mode} missing numeric combined_score`);
      }
    }
    return `all 4 search modes returned structured scores`;
  });

  await runTest("Thread PATCH, Handoff Prompt & Thread Merge", async () => {
    // Create two threads via POST /api/memories
    const m1 = await httpJson("/api/memories", {
      method: "POST",
      body: {
        source_agent: "codex",
        topic: `merge-test-${RUN_ID}`,
        thread_title: `Merge Target Thread ${RUN_ID}`,
        role: "turn",
        content: `Merge target memory alpha ${RUN_ID}`,
      },
      expectedStatus: [200, 201],
    });
    const m2 = await httpJson("/api/memories", {
      method: "POST",
      body: {
        source_agent: "gemini-cli",
        topic: `merge-test-${RUN_ID}`,
        thread_title: `Merge Source Thread ${RUN_ID}`,
        role: "turn",
        content: `Merge source memory beta ${RUN_ID}`,
      },
      expectedStatus: [200, 201],
    });

    const targetId = m1.json?.thread_id || m1.json?.memory?.thread_id;
    const sourceId = m2.json?.thread_id || m2.json?.memory?.thread_id;
    assert.ok(targetId && sourceId && targetId !== sourceId, `Expected 2 distinct threads, got ${targetId} & ${sourceId}`);

    // PATCH target thread
    await httpJson(`/api/threads/${targetId}`, {
      method: "PATCH",
      body: { current_goal: `Unified goal ${RUN_ID}` },
      expectedStatus: 200,
    });

    // POST handoff-prompt
    const hp = await httpJson(`/api/threads/${targetId}/handoff-prompt`, {
      method: "POST",
      body: { target_agent: "cursor" },
      expectedStatus: 200,
    });
    const promptStr = hp.json?.prompt || hp.json?.handoff_prompt || hp.text;
    assert.ok(promptStr && promptStr.includes(`Unified goal ${RUN_ID}`), `Handoff prompt missing goal: ${promptStr.slice(0, 300)}`);

    // Merge source into target
    await httpJson("/api/threads/merge", {
      method: "POST",
      body: { target_thread_id: targetId, source_thread_ids: [sourceId] },
      expectedStatus: 200,
    });

    const merged = await httpJson(`/api/threads/${targetId}`, { expectedStatus: 200 });
    const contents = (merged.json?.memories || []).map((m) => m.content).join("\n");
    assert.ok(contents.includes(`alpha ${RUN_ID}`), "Merged thread missing target memory");
    assert.ok(contents.includes(`beta ${RUN_ID}`), "Merged thread missing source memory");
    return `merged 2 threads (${merged.json.memories.length} memories) + handoff prompt verified`;
  });

  await runTest("POST /api/import imports tests/fixtures/chatgpt-sample.json (3 conversations) & markdown", async () => {
    const chatgptRaw = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "chatgpt-sample.json"), "utf8"));
    const imp = await httpJson("/api/import", {
      method: "POST",
      body: { format: "chatgpt", data: chatgptRaw, source_agent: "chatgpt" },
      expectedStatus: 200,
    });
    assert.ok((imp.json?.threads_created ?? 0) >= 3, `Expected >=3 threads_created, got ${JSON.stringify(imp.json)}`);
    assert.ok((imp.json?.memories_created ?? 0) >= 6, `Expected >=6 memories_created, got ${JSON.stringify(imp.json)}`);

    const mdImp = await httpJson("/api/import", {
      method: "POST",
      body: {
        format: "markdown",
        default_topic: `md-import-${RUN_ID}`,
        source_agent: "claude",
        data: `# Markdown Import Test ${RUN_ID}\n\nUser: Summarize our deployment checklist.\n\nAssistant: Verify DiskANN index health, backup snapshots, and TLS certs.`,
      },
      expectedStatus: 200,
    });
    assert.ok((mdImp.json?.memories_created ?? 0) >= 1, `Markdown import created 0 memories: ${JSON.stringify(mdImp.json)}`);

    return `chatgpt: ${imp.json.threads_created} threads / ${imp.json.memories_created} memories (${imp.json.duration_ms}ms)`;
  });

  await runTest("GET /api/export (privacy filtering, JSON & Markdown) + POST /api/restore round-trip & backup fixture", async () => {
    const mdExp = await httpJson("/api/export?format=markdown", { expectedStatus: 200 });
    assert.ok(mdExp.text.length > 100 && mdExp.text.includes("#"), "Markdown export returned empty/invalid content");
    assert.ok(!mdExp.text.includes(`${RUN_ID}-cobalt-orchid`), "Private memory leaked in default Markdown export!");

    // Default JSON export excludes private memories
    const jsonExpPublic = await httpJson("/api/export?format=json", { expectedStatus: 200 });
    assert.ok(jsonExpPublic.json && Array.isArray(jsonExpPublic.json.threads), `JSON export missing threads: ${jsonExpPublic.text.slice(0, 300)}`);
    assert.ok(Array.isArray(jsonExpPublic.json.memories), "JSON export missing memories");
    assert.ok(
      !jsonExpPublic.text.includes(`${RUN_ID}-cobalt-orchid`),
      "Private memory leaked in default GET /api/export?format=json!"
    );

    // Explicit include_private=true includes private memories
    const jsonExp = await httpJson("/api/export?format=json&include_private=true", { expectedStatus: 200 });
    assert.ok(
      jsonExp.text.includes(`${RUN_ID}-cobalt-orchid`),
      "Private memory missing from GET /api/export?format=json&include_private=true!"
    );

    // Empty/invalid snapshot rejected with 400
    await httpJson("/api/restore", {
      method: "POST",
      body: {},
      expectedStatus: 400,
    });

    // Idempotent restore of live-exported E2E run subset (verifies zero duplicates across
    // topics/threads/memories/graph_nodes/graph_edges/memory_entities without churning 67k+ live rows
    // or racing concurrent user Brain MCP turns on the host)
    const runThreadIds = new Set(
      (jsonExp.json.threads || [])
        .filter((th) => th.id === ctx.quantumThreadId || String(th.title || "").includes(RUN_ID))
        .map((th) => th.id)
    );
    const subsetThreads = (jsonExp.json.threads || []).filter((th) => runThreadIds.has(th.id));
    const subsetMemories = (jsonExp.json.memories || []).filter((m) => runThreadIds.has(m.thread_id));
    const runTopicIds = new Set(
      [...subsetThreads.map((th) => th.topic_id), ...subsetMemories.map((m) => m.topic_id)].filter(Boolean)
    );
    const subsetTopics = (jsonExp.json.topics || []).filter((tp) => runTopicIds.has(tp.id));
    const subsetMemIds = new Set(subsetMemories.map((m) => m.id));
    const subsetMemEntities = (jsonExp.json.memory_entities || []).filter((me) => subsetMemIds.has(me.memory_id));
    const subsetNodeIds = new Set(subsetMemEntities.map((me) => me.node_id));
    const subsetNodes = (jsonExp.json.graph_nodes || []).filter((n) => subsetNodeIds.has(n.id));
    const subsetEdges = (jsonExp.json.graph_edges || []).filter(
      (e) => subsetNodeIds.has(e.source_id) && subsetNodeIds.has(e.target_id)
    );
    assert.ok(
      subsetThreads.length >= 2 && subsetMemories.length >= 3,
      `Expected live export subset for run ${RUN_ID} to include >=2 threads & >=3 memories`
    );

    const preRestoreCounts = new Map();
    for (const th of subsetThreads) {
      const detail = await httpJson(`/api/threads/${th.id}`, { expectedStatus: 200 });
      preRestoreCounts.set(th.id, (detail.json?.memories || []).length);
    }

    await httpJson("/api/restore", {
      method: "POST",
      body: {
        format: jsonExp.json.format || "brain_json",
        version: jsonExp.json.version || "1.0",
        topics: subsetTopics,
        threads: subsetThreads,
        memories: subsetMemories,
        graph_nodes: subsetNodes,
        graph_edges: subsetEdges,
        memory_entities: subsetMemEntities,
      },
      expectedStatus: 200,
    });

    for (const [tid, beforeLen] of preRestoreCounts.entries()) {
      const detail = await httpJson(`/api/threads/${tid}`, { expectedStatus: 200 });
      const afterLen = (detail.json?.memories || []).length;
      assert.equal(
        afterLen,
        beforeLen,
        `Idempotent restore duplicated memories on thread ${tid}: before=${beforeLen}, after=${afterLen}`
      );
    }

    // Restore static fixture brain-backup-sample.json
    const backupFixture = JSON.parse(
      fs.readFileSync(path.join(__dirname, "fixtures", "brain-backup-sample.json"), "utf8")
    );
    await httpJson("/api/restore", {
      method: "POST",
      body: backupFixture,
      expectedStatus: 200,
    });

    const restoredThread = await httpJson("/api/threads/22222222-2222-4222-8222-222222222201", { expectedStatus: 200 });
    assert.ok(
      restoredThread.json?.thread?.title?.includes("Lock-Free Ring Buffer"),
      `Backup fixture thread not found after restore: ${restoredThread.text.slice(0, 300)}`
    );
    assert.ok((restoredThread.json?.memories || []).length >= 2, "Backup fixture memories missing after restore");

    return `json(pub=${jsonExpPublic.json.memories.length}, all=${jsonExp.json.memories.length}) + md(${mdExp.text.length}B) + privacy + 400 empty + idempotent restore OK`;
  });
}

// ============================================================================
// Group 7: Live WebSocket /ws Test
// ============================================================================
async function suiteWebSocket() {
  log("\n=== 7. Live WebSocket (/ws) Event Streaming ===");

  await runTest("MCP monitor measures successes and tool errors without publishing arguments", async () => {
    const route = "/api/analytics/operations";
    const before = await httpJson(route, { expectedStatus: 200 });
    assert.equal(before.json.database.connected, true);
    assert.ok(before.json.database.stats.bytes > 0);
    assert.ok(before.json.database.latency_ms >= 0);
    assert.ok(before.json.pool.max >= before.json.pool.size);
    if (ctx.authMode === "secured") await httpJson(route, { token: "", expectedStatus: 401 });

    const marker = "private-payload-" + RUN_ID;
    await mcpRequest("ping", { marker }, { expectedStatus: 200 });
    const bad = await mcpRequest("tools/call", { name: marker, arguments: { marker } }, { expectedStatus: 200 });
    assert.equal(bad.rpc.result.isError, true);
    const after = await httpJson(route, { expectedStatus: 200 });
    assert.ok(!after.text.includes(marker));
    const { traffic } = after.json;
    const samples = traffic.recent.filter(e => e.payload.sequence > before.json.traffic.sequence);
    assert.ok(samples.some(e => e.summary === "ping" && !e.payload.failed));
    assert.ok(samples.some(e => e.summary === "unknown tool" && e.payload.failed && e.payload.status === 200));
    assert.ok(traffic.operations["unknown tool"].errors > 0);
    assert.ok(traffic.minutes.length && traffic.minutes.length <= 60);
    assert.ok(traffic.recent.length <= 120);
  });

  await runTest("WebSocket /ws receives live event when memory_store_turn is invoked", async () => {
    const wsBase = BRAIN_URL.replace(/^http/, "ws");
    let wsUrl = `${wsBase}/ws`;
    if (ctx.bearerToken) {
      const ticketRes = await httpJson("/api/auth/ws-ticket", { method: "POST", expectedStatus: 200 });
      assert.ok(ticketRes.json?.ticket, `POST /api/auth/ws-ticket missing ticket: ${ticketRes.text}`);
      wsUrl = `${wsBase}/ws?ticket=${encodeURIComponent(ticketRes.json.ticket)}`;
    }

    const ws = new WebSocket(wsUrl);
    const received = [];

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`WebSocket connection to ${wsUrl} timed out`)), 5000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(`WebSocket error: ${ev.message || "connection failed"}`));
      });
    });

    const marker = `ws-live-${RUN_ID}`;
    let matchedEvent = null;

    const eventPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`No matching WS event within 5s. Received ${received.length} events: ${JSON.stringify(received.slice(0, 3))}`)),
        5000
      );
      ws.addEventListener("message", (ev) => {
        const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
        received.push(raw);
        if (raw.includes(marker) || raw.includes("antigravity")) {
          matchedEvent = raw;
          clearTimeout(timer);
          resolve(raw);
        }
      });
    });

    await mcpToolCall("memory_store_turn", {
      source_agent: "antigravity",
      topic: marker,
      thread_title: `Live WebSocket Probe ${marker}`,
      content: `Triggering real-time WebSocket activity broadcast for ${marker}`,
    });

    await eventPromise;
    ws.close();

    let parsed = null;
    try {
      parsed = JSON.parse(matchedEvent);
    } catch {
      parsed = null;
    }
    assert.ok(parsed && (parsed.event_type || parsed.type), `WS event is not structured ActivityEvent JSON: ${matchedEvent}`);
    return `event_type=${parsed.event_type || parsed.type}, total_received=${received.length}`;
  });
}

// ============================================================================
// Group 8: Write-Speed Throughput Benchmark
// ============================================================================
async function suiteWriteBenchmark() {
  log(`\n=== 8. Write-Speed Throughput Benchmark (${BENCH_COUNT} concurrent writes) ===`);

  await runTest(`Burst ${BENCH_COUNT} concurrent non-blocking writes (REST + MCP)`, async () => {
    const concurrency = 16;
    const latencies = [];
    let nextIdx = 0;
    const benchTopic = `bench-${RUN_ID}`;

    const tStart = performance.now();

    async function worker() {
      while (true) {
        const i = nextIdx++;
        if (i >= BENCH_COUNT) return;
        const wStart = performance.now();
        if (i % 2 === 0) {
          await httpJson("/api/memories", {
            method: "POST",
            body: {
              source_agent: "codex",
              topic: benchTopic,
              thread_title: `Throughput Bench Thread ${RUN_ID}`,
              role: "turn",
              content: `Benchmark REST write #${i} in run ${RUN_ID} testing sub-millisecond async commit path.`,
            },
            expectedStatus: [200, 201],
          });
        } else {
          await mcpToolCall("memory_store_turn", {
            source_agent: "antigravity",
            topic: benchTopic,
            thread_title: `Throughput Bench Thread ${RUN_ID}`,
            content: `Benchmark MCP write #${i} in run ${RUN_ID} testing fast non-blocking persistence.`,
          });
        }
        latencies.push(performance.now() - wStart);
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const totalMs = performance.now() - tStart;
    latencies.sort((a, b) => a - b);

    const minMs = latencies[0];
    const p50 = percentile(latencies, 50);
    const p95 = percentile(latencies, 95);
    const p99 = percentile(latencies, 99);
    const maxMs = latencies[latencies.length - 1];
    const wps = (BENCH_COUNT / (totalMs / 1000)).toFixed(1);

    assert.equal(latencies.length, BENCH_COUNT, "Not all benchmark writes completed");
    assert.ok(p50 < 250, `Write p50 too slow (${p50.toFixed(1)}ms >= 250ms) — write path may be blocking on embeddings!`);
    assert.ok(p95 < 1000, `Write p95 too slow (${p95.toFixed(1)}ms >= 1000ms)`);

    return `${BENCH_COUNT} writes in ${Math.round(totalMs)}ms (${wps} writes/s) | min=${minMs.toFixed(1)}ms p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms p99=${p99.toFixed(1)}ms max=${maxMs.toFixed(1)}ms`;
  });
}

// ============================================================================
// Group 9: Security, API Keys & OAuth 2.1 (Discovery + DCR + PKCE S256 + Refresh)
// ============================================================================
async function suiteSecurityAndOAuth() {
  log("\n=== 9. Security, Bearer API Keys & OAuth 2.1 (DCR + PKCE S256) ===");

  if (ctx.authMode === "secured") {
    await runTest("AUTH_MODE=secured rejects unauthenticated /mcp & /api/threads with 401", async () => {
      const mcpUnauth = await mcpRequest("tools/list", {}, { token: "", expectedStatus: 401, ignoreSessionUpdate: true });
      const wwwAuth = mcpUnauth.headers.get("www-authenticate") || "";
      assert.ok(
        wwwAuth.toLowerCase().includes("bearer"),
        `401 on /mcp missing Bearer WWW-Authenticate header: "${wwwAuth}"`
      );

      await httpJson("/api/threads", { token: "", expectedStatus: 401 });
      await httpJson("/api/auth/login", {
        method: "POST",
        body: { passcode: "definitely-wrong-passcode-xyz" },
        token: "",
        expectedStatus: 401,
      });
      return `401 enforced on /mcp (WWW-Authenticate present), /api/threads, and bad login`;
    });
  }

  await runTest("OAuth 2.1 RFC 9728 & RFC 8414 discovery endpoints", async () => {
    const prm = await httpJson("/.well-known/oauth-protected-resource", { token: "", expectedStatus: 200 });
    assert.ok(prm.json?.resource, `Missing resource in protected-resource metadata: ${prm.text}`);
    assert.ok(Array.isArray(prm.json?.authorization_servers) && prm.json.authorization_servers.length >= 1, "Missing authorization_servers");

    const as = await httpJson("/.well-known/oauth-authorization-server", { token: "", expectedStatus: 200 });
    assert.ok(as.json?.issuer, "Missing issuer");
    assert.ok(as.json?.authorization_endpoint, "Missing authorization_endpoint");
    assert.ok(as.json?.token_endpoint, "Missing token_endpoint");
    assert.ok(as.json?.registration_endpoint, "Missing registration_endpoint");
    assert.ok(
      (as.json?.code_challenge_methods_supported || []).includes("S256"),
      `S256 not listed in code_challenge_methods_supported: ${as.text}`
    );
    return `issuer=${as.json.issuer}, PKCE=S256`;
  });

  await runTest("OAuth 2.1 DCR (rejects javascript: URI) -> PKCE S256 -> /oauth/token -> /mcp + scope & refresh hardening", async () => {
    // Reject unsafe redirect_uri schemes (javascript:, data:, non-loopback http:)
    await httpJson("/oauth/register", {
      method: "POST",
      token: "",
      body: {
        client_name: `Unsafe Redirect Client ${RUN_ID}`,
        redirect_uris: ["javascript:alert(1)"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      expectedStatus: 400,
    });

    const redirectUri = "http://127.0.0.1:9999/oauth/callback";
    const reg = await httpJson("/oauth/register", {
      method: "POST",
      token: "",
      body: {
        client_name: `E2E OAuth Client ${RUN_ID}`,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      expectedStatus: [200, 201],
    });
    const clientId = reg.json?.client_id;
    assert.ok(clientId, `POST /oauth/register did not return client_id: ${reg.text}`);

    const codeVerifier = base64Url(crypto.randomBytes(32));
    const codeChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());
    const state = `state-${RUN_ID}`;

    const authParams = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      scope: "mcp",
      state,
    });

    // GET consent screen
    const consentGet = await httpJson(`/oauth/authorize?${authParams.toString()}`, {
      token: "",
      expectedStatus: 200,
    });
    assert.ok(
      consentGet.text.includes(`E2E OAuth Client ${RUN_ID}`),
      `GET /oauth/authorize consent HTML missing client name`
    );

    // POST approval (include decision=approve & passcode if configured)
    const form = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      scope: "mcp",
      state,
      decision: "approve",
    });
    if (ADMIN_PASSCODE) {
      form.set("passcode", ADMIN_PASSCODE);
    }

    const consentPost = await fetch(`${BRAIN_URL}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      redirect: "manual",
    });
    assert.ok(
      [302, 303, 307].includes(consentPost.status),
      `POST /oauth/authorize expected 302/303 redirect, got ${consentPost.status}: ${(await consentPost.text()).slice(0, 400)}`
    );

    const loc = consentPost.headers.get("location");
    assert.ok(loc && loc.startsWith(redirectUri), `Unexpected redirect Location: ${loc}`);
    const redirected = new URL(loc);
    const code = redirected.searchParams.get("code");
    assert.ok(code, `Missing authorization code in redirect Location: ${loc}`);
    assert.equal(redirected.searchParams.get("state"), state, "OAuth state mismatch");

    // Verify /oauth/token requires both client_id and redirect_uri (rolls back / rejects before consuming)
    await httpJson("/oauth/token", {
      method: "POST",
      token: "",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
      expectedStatus: [400, 401],
    });
    await httpJson("/oauth/token", {
      method: "POST",
      token: "",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        code_verifier: codeVerifier,
      }).toString(),
      expectedStatus: [400, 401],
    });

    // Exchange code + PKCE code_verifier for access_token & refresh_token
    const tokenRes = await httpJson("/oauth/token", {
      method: "POST",
      token: "",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
      }).toString(),
      expectedStatus: 200,
    });
    const accessToken = tokenRes.json?.access_token;
    const refreshToken = tokenRes.json?.refresh_token;
    assert.ok(accessToken, `POST /oauth/token missing access_token: ${tokenRes.text}`);

    // Use OAuth access_token on POST /mcp
    const authedMcp = await mcpRequest("tools/list", {}, { token: accessToken, expectedStatus: 200, ignoreSessionUpdate: true });
    assert.ok((authedMcp.rpc?.result?.tools || []).length >= 7, "OAuth Bearer token failed on /mcp tools/list");

    // In secured mode, verify mcp-only OAuth token cannot escalate to admin endpoints
    let scopeInfo = "";
    if (ctx.authMode === "secured") {
      await httpJson("/api/auth/keys", { token: accessToken, expectedStatus: 403 });
      await httpJson("/api/auth/keys", {
        method: "POST",
        token: accessToken,
        body: { name: "should-fail-escalation" },
        expectedStatus: 403,
      });
      await httpJson("/api/export?format=json", { token: accessToken, expectedStatus: 403 });
      await httpJson("/api/restore", { method: "POST", token: accessToken, body: {}, expectedStatus: 403 });
      scopeInfo = ", mcp-only 403 on admin routes OK";
    }

    // Verify authorization code cannot be replayed
    await httpJson("/oauth/token", {
      method: "POST",
      token: "",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
      }).toString(),
      expectedStatus: [400, 401],
    });

    // Test refresh_token grant: missing client_id rejected, valid client_id succeeds
    let refreshedInfo = "no refresh_token";
    if (refreshToken) {
      await httpJson("/oauth/token", {
        method: "POST",
        token: "",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }).toString(),
        expectedStatus: [400, 401],
      });

      const ref = await httpJson("/oauth/token", {
        method: "POST",
        token: "",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: clientId,
        }).toString(),
        expectedStatus: 200,
      });
      assert.ok(ref.json?.access_token, `refresh_token grant failed: ${ref.text}`);
      refreshedInfo = "refresh_token OK (client_id required)";
    }

    return `client=${clientId.slice(0, 10)}, javascript: rejected, code->token->mcp OK, replay rejected, ${refreshedInfo}${scopeInfo}`;
  });

  if (ctx.authMode === "secured") {
    await runTest("POST /api/auth/ws-ticket connects to /ws?ticket=... and rejects ticket replay", async () => {
      const wsBase = BRAIN_URL.replace(/^http/, "ws");

      // Unauthenticated /ws must fail
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/ws`);
        const t = setTimeout(() => {
          ws.close();
          reject(new Error("Unauthenticated /ws neither opened nor failed"));
        }, 4000);
        ws.addEventListener("open", () => {
          clearTimeout(t);
          ws.close();
          reject(new Error("Unauthenticated /ws unexpectedly succeeded in secured mode!"));
        });
        ws.addEventListener("error", () => {
          clearTimeout(t);
          resolve();
        });
      });

      // Obtain short-lived single-use ticket
      const tRes = await httpJson("/api/auth/ws-ticket", { method: "POST", expectedStatus: 200 });
      const ticket = tRes.json?.ticket;
      assert.ok(ticket && ticket.length >= 16, `Invalid ws-ticket response: ${tRes.text}`);

      const wsUrl = `${wsBase}/ws?ticket=${encodeURIComponent(ticket)}`;

      // First use succeeds
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const t = setTimeout(() => reject(new Error("WS ticket connection timed out")), 4000);
        ws.addEventListener("open", () => {
          clearTimeout(t);
          ws.close();
          resolve();
        });
        ws.addEventListener("error", (ev) => {
          clearTimeout(t);
          reject(new Error(`WS ticket connection failed: ${ev.message || "error"}`));
        });
      });

      // Second use (replay) MUST be rejected
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const t = setTimeout(() => {
          ws.close();
          reject(new Error("WS replayed ticket neither opened nor failed"));
        }, 4000);
        ws.addEventListener("open", () => {
          clearTimeout(t);
          ws.close();
          reject(new Error("Replayed WS ticket was accepted!"));
        });
        ws.addEventListener("error", () => {
          clearTimeout(t);
          resolve();
        });
      });

      return `ws-ticket connected once & replay rejected`;
    });
  }

  await runTest("Bearer API key creation, listing, authenticated /mcp call & revocation", async () => {
    const created = await httpJson("/api/auth/keys", {
      method: "POST",
      body: { name: `e2e-key-${RUN_ID}`, scopes: ["mcp", "api"] },
      expectedStatus: [200, 201],
    });
    const keyId = created.json?.id || created.json?.key?.id;
    const plaintext =
      created.json?.plaintext_key ||
      created.json?.api_key ||
      (typeof created.json?.key === "string" ? created.json.key : null) ||
      created.json?.token;
    assert.ok(keyId, `POST /api/auth/keys missing id: ${created.text}`);
    assert.ok(plaintext && plaintext.length >= 16, `POST /api/auth/keys missing plaintext key: ${created.text}`);

    const listed = await httpJson("/api/auth/keys", { expectedStatus: 200 });
    const keysArr = Array.isArray(listed.json) ? listed.json : listed.json?.keys || [];
    assert.ok(keysArr.some((k) => k.id === keyId), "Newly created API key not returned by GET /api/auth/keys");
    assert.ok(!JSON.stringify(keysArr).includes(plaintext), "GET /api/auth/keys leaked plaintext secret!");

    // Authenticated /mcp call with new API key
    const mcpRes = await mcpRequest("ping", {}, { token: plaintext, expectedStatus: 200, ignoreSessionUpdate: true });
    assert.equal(mcpRes.rpc?.error, undefined, "New API key failed on /mcp ping");

    // Revoke key
    await httpJson(`/api/auth/keys/${keyId}`, { method: "DELETE", expectedStatus: [200, 204] });

    // In secured mode, verify revoked key is immediately rejected
    if (ctx.authMode === "secured") {
      await mcpRequest("ping", {}, { token: plaintext, expectedStatus: 401, ignoreSessionUpdate: true });
      await httpJson("/api/threads", { token: plaintext, expectedStatus: 401 });
    }

    return `created, authenticated /mcp, revoked${ctx.authMode === "secured" ? " & 401 confirmed" : ""}`;
  });
}

// ============================================================================
// Group 10: Frontend Static Serving & SPA Fallback
// ============================================================================
async function suiteFrontendServing() {
  log("\n=== 10. Frontend Static Asset Serving & SPA Fallback ===");

  await runTest("GET / serves built HTML and linked JS/CSS assets return HTTP 200", async () => {
    const root = await httpJson("/", { token: "", expectedStatus: 200 });
    const ct = root.headers.get("content-type") || "";
    assert.ok(ct.includes("text/html"), `GET / expected text/html, got ${ct}`);
    assert.ok(root.text.includes("<html") || root.text.includes("<!doctype html"), "GET / did not return HTML document");

    // Extract /assets/... references from <script src="..."> and <link href="...">
    const assetMatches = [...root.text.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g)].map((m) => m[1]);
    assert.ok(assetMatches.length >= 1, `No built /assets/* references found in index.html`);

    const uniqueAssets = [...new Set(assetMatches)];
    for (const assetPath of uniqueAssets) {
      const assetRes = await fetch(`${BRAIN_URL}${assetPath}`);
      const body = await assetRes.text();
      assert.equal(assetRes.status, 200, `Asset ${assetPath} returned ${assetRes.status}`);
      assert.ok(body.length > 0, `Asset ${assetPath} returned empty body`);
    }

    // SPA fallback route check
    const spa = await httpJson("/threads", { token: "", expectedStatus: 200 });
    assert.ok((spa.headers.get("content-type") || "").includes("text/html"), "SPA fallback /threads did not return HTML");

    return `index.html + ${uniqueAssets.length} assets + SPA fallback OK`;
  });
}

// ============================================================================
// Group 11: R1 — Projects, Workspaces, Uncommitted Sync, Code Graph & MCP Tools
// ============================================================================
async function suiteR1ProjectsWorkspacesCodeGraph() {
  log("\n=== 11. R1: Projects, Workspaces, Uncommitted Sync & Code Graph ===");

  const sampleFiles = [
    {
      path: "src/auth.ts",
      change_kind: "modified",
      content: [
        "export interface AuthPrincipal {",
        "  subject: string;",
        "  scopes: string[];",
        "}",
        "",
        "export function verifyToken(rawToken: string): AuthPrincipal {",
        "  const parts = rawToken.split('.');",
        "  return { subject: parts[0] || 'anon', scopes: ['mcp', 'api'] };",
        "}",
        "",
        "export class SessionManager {",
        "  validate(token: string): boolean {",
        "    const principal = verifyToken(token);",
        "    return principal.scopes.includes('api');",
        "  }",
        "}",
        "",
      ].join("\n"),
    },
    {
      path: "src/routes.ts",
      change_kind: "added",
      content: [
        "import { verifyToken, SessionManager } from './auth';",
        "",
        "export function handleAuthRequest(header: string): boolean {",
        "  const mgr = new SessionManager();",
        "  const principal = verifyToken(header);",
        "  return Boolean(principal.subject) && mgr.validate(header);",
        "}",
        "",
      ].join("\n"),
    },
    {
      path: "scripts/indexer.py",
      change_kind: "added",
      content: [
        "import hashlib",
        "",
        "def compute_digest(payload: str) -> str:",
        "    return hashlib.sha256(payload.encode('utf-8')).hexdigest()",
        "",
        "class AstIndexer:",
        "    def extract_symbols(self, source: str) -> list:",
        "        return [line.strip() for line in source.splitlines() if line.startswith('def ')]",
        "",
      ].join("\n"),
    },
    {
      path: "crates/core/lib.rs",
      change_kind: "modified",
      content: [
        "use std::collections::HashMap;",
        "",
        "pub struct GraphIndex {",
        "    pub adjacency: HashMap<String, Vec<String>>,",
        "}",
        "",
        "impl GraphIndex {",
        "    pub fn query_neighbors(&self, key: &str) -> Vec<String> {",
        "        self.adjacency.get(key).cloned().unwrap_or_default()",
        "    }",
        "}",
        "",
        "pub fn compute_hash(input: &str) -> usize {",
        "    input.len()",
        "}",
        "",
      ].join("\n"),
    },
    {
      path: "db/schema.sql",
      change_kind: "added",
      content: [
        "CREATE TABLE IF NOT EXISTS audit_logs (",
        "    id UUID PRIMARY KEY,",
        "    actor TEXT NOT NULL,",
        "    created_at TIMESTAMPTZ NOT NULL DEFAULT now()",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs (created_at DESC);",
        "",
      ].join("\n"),
    },
  ];

  await runTest("Create Project + 2 Workspaces (dev-laptop & review-desktop)", async () => {
    const slug = `e2e-code-proj-${RUN_ID}`;
    const projRes = await httpJson("/api/projects", {
      method: "POST",
      body: {
        name: `E2E Code Graph Project ${RUN_ID}`,
        slug,
        description: "Cross-machine uncommitted workspace sync verification",
        default_branch: "main",
      },
      expectedStatus: [200, 201],
    });
    const project = projRes.json?.project || projRes.json;
    assert.ok(project?.id, `POST /api/projects missing id: ${projRes.text}`);
    ctx.projectId = project.id;

    const sparkRes = await httpJson(`/api/projects/${ctx.projectId}/workspaces`, {
      method: "POST",
      body: {
        name: "feature-code-graph",
        machine_name: "dev-laptop",
        branch: "feat/code-graph",
        base_commit: "deadbeef",
      },
      expectedStatus: [200, 201],
    });
    const wsSpark = sparkRes.json?.workspace || sparkRes.json;
    assert.ok(wsSpark?.id, `Failed to create dev-laptop workspace: ${sparkRes.text}`);
    ctx.wsSparkId = wsSpark.id;

    const moabRes = await httpJson(`/api/projects/${ctx.projectId}/workspaces`, {
      method: "POST",
      body: {
        name: "feature-code-graph",
        machine_name: "review-desktop",
        branch: "feat/code-graph",
        base_commit: "deadbeef",
      },
      expectedStatus: [200, 201],
    });
    const wsMoab = moabRes.json?.workspace || moabRes.json;
    assert.ok(wsMoab?.id, `Failed to create review-desktop workspace: ${moabRes.text}`);
    assert.notEqual(wsSpark.id, wsMoab.id, "Distinct machines should receive distinct workspace IDs");
    ctx.wsMoabId = wsMoab.id;

    const listed = await httpJson(`/api/projects/${ctx.projectId}`, { expectedStatus: 200 });
    assert.ok((listed.json?.workspaces || []).length >= 2, "GET /api/projects/:id missing workspaces");
    return `project=${ctx.projectId.slice(0, 8)}, spark=${ctx.wsSparkId.slice(0, 8)}, moab=${ctx.wsMoabId.slice(0, 8)}`;
  });

  const blobTestOptions = { httpJson, mcpToolCall, project: ctx.projectId, authHeaders,
    base: BRAIN_URL, secured: ctx.authMode === "secured" };
  await runTest("Workspace files round-trip exact bytes", () => testWorkspaceBlobs(blobTestOptions));
  await runTest("Thread and memory attachments stay scoped and survive backup", () => testMemoryAttachments(blobTestOptions));

  await runTest("Push uncommitted TS/Py/Rust/SQL files to dev-laptop, sync & pull exact files into review-desktop", async () => {
    assert.ok(ctx.wsSparkId && ctx.wsMoabId, "Requires workspaces");

    const pushRes = await httpJson(`/api/workspaces/${ctx.wsSparkId}/push`, {
      method: "POST",
      body: {
        machine_name: "dev-laptop",
        branch: "feat/code-graph",
        base_commit: "deadbeef",
        message: `Uncommitted WIP push ${RUN_ID}`,
        incremental: true,
        files: sampleFiles,
        deleted_paths: [],
      },
      expectedStatus: 200,
    });

    assert.equal(pushRes.json?.files_synced, sampleFiles.length, `Unexpected files_synced: ${pushRes.text}`);
    assert.ok((pushRes.json?.symbols_indexed ?? 0) >= 8, `Expected >=8 symbols_indexed, got ${pushRes.text}`);
    assert.ok((pushRes.json?.graph_nodes_upserted ?? 0) >= 10, `Expected >=10 graph_nodes_upserted, got ${pushRes.text}`);
    assert.ok((pushRes.json?.graph_edges_upserted ?? 0) >= 8, `Expected >=8 graph_edges_upserted, got ${pushRes.text}`);
    const snap1Id = pushRes.json?.snapshot?.id;
    assert.ok(snap1Id, "Missing snapshot.id on push");

    // Cross-machine pull preview from dev-laptop into review-desktop
    const crossPull = await httpJson(
      `/api/workspaces/${ctx.wsMoabId}/pull?source_workspace_id=${encodeURIComponent(ctx.wsSparkId)}`,
      { expectedStatus: 200 }
    );
    assert.equal(crossPull.json?.files?.length, sampleFiles.length, `Cross-workspace pull file count mismatch: ${crossPull.text}`);
    for (const expectedFile of sampleFiles) {
      const got = crossPull.json.files.find((f) => f.path === expectedFile.path);
      assert.ok(got, `Missing file ${expectedFile.path} in pull response`);
      assert.equal(got.content, expectedFile.content, `Content mismatch for ${expectedFile.path}`);
    }

    // Materialize sync from dev-laptop -> review-desktop
    const syncRes = await httpJson(`/api/workspaces/${ctx.wsMoabId}/sync-from/${ctx.wsSparkId}`, {
      method: "POST",
      expectedStatus: 200,
    });
    assert.equal(syncRes.json?.files_synced, sampleFiles.length, `sync-from files_synced mismatch: ${syncRes.text}`);
    assert.ok((syncRes.json?.symbols_indexed ?? 0) >= 8, "sync-from did not index code symbols on target workspace");

    // Diff pull check after a second incremental push
    const push2 = await httpJson(`/api/workspaces/${ctx.wsSparkId}/push`, {
      method: "POST",
      body: {
        machine_name: "dev-laptop",
        message: `Incremental edit ${RUN_ID}`,
        incremental: true,
        files: [
          {
            path: "src/extra_delta.ts",
            change_kind: "added",
            content: "export function deltaHelper(): number { return 42; }\n",
          },
        ],
        deleted_paths: [],
      },
      expectedStatus: 200,
    });
    assert.ok(push2.json?.snapshot?.id, "Missing snapshot2 id");

    // Explorer history is metadata-only. Compare contents by exact workspace, snapshot and path.
    const historyUrl = `/api/workspaces/${ctx.wsSparkId}/snapshots`;
    const targetUrl = `${historyUrl}/${push2.json.snapshot.id}`;
    const history = await httpJson(`${historyUrl}?summary=true`, { expectedStatus: 200 });
    assert.deepEqual(history.json.snapshots[0].manifest, []);
    const older = await httpJson(`${historyUrl}?before=${push2.json.snapshot.id}`, { expectedStatus: 200 });
    assert.equal(older.json.snapshots[0].id, snap1Id);
    assert.equal(older.json.snapshots[0].manifest.length, sampleFiles.length);
    const changes = await httpJson(targetUrl, { expectedStatus: 200 });
    assert.equal(changes.json.base_id, snap1Id);
    assert.deepEqual(changes.json.changes, [{ path: "src/extra_delta.ts", kind: "added" }]);
    const pair = await httpJson(`${targetUrl}?base_id=${snap1Id}&path=src%2Fextra_delta.ts`, { expectedStatus: 200 });
    assert.equal(pair.json.before, null);
    assert.equal(pair.json.after.content, "export function deltaHelper(): number { return 42; }\n");
    const reverse = await httpJson(`${historyUrl}/${snap1Id}?base_id=${push2.json.snapshot.id}`, { expectedStatus: 200 });
    assert.deepEqual(reverse.json.changes, [{ path: "src/extra_delta.ts", kind: "deleted" }]);
    await httpJson(`${targetUrl}?base_id=${syncRes.json.snapshot.id}`, { expectedStatus: 404 });
    await httpJson(`${historyUrl}/${syncRes.json.snapshot.id}`, { expectedStatus: 404 });
    await httpJson(`${targetUrl}?path=..%2Foutside`, { expectedStatus: 400 });

    const diffPull = await httpJson(
      `/api/workspaces/${ctx.wsSparkId}/pull?since_snapshot_id=${encodeURIComponent(snap1Id)}`,
      { expectedStatus: 200 }
    );
    assert.ok(
      (diffPull.json?.files || []).some((f) => f.path === "src/extra_delta.ts"),
      `Diff pull missing newly added file: ${diffPull.text}`
    );
    assert.equal(
      (diffPull.json?.deleted_paths || []).length,
      0,
      `Diff pull since_snapshot_id falsely reported unchanged files in deleted_paths: ${JSON.stringify(diffPull.json?.deleted_paths)}`
    );

    // Regression: multiline string literals / docstrings / template literals must not emit fake imports
    const parserProbeFiles = [
      {
        path: "py/mod_str_probe.py",
        change_kind: "added",
        content: 'doc = """\nimport fake_py_doc_mod\n"""\nfrom real_py_mod import real_sym\ndef ok_py():\n    return 1\n',
      },
      {
        path: "src/tpl_str_probe.ts",
        change_kind: "added",
        content: 'const doc = `\nimport { FakeTpl } from "./fake_tpl";\n`;\nimport { verifyToken } from "./auth";\nexport function tplFn() { return verifyToken("a"); }\n',
      },
      {
        path: "src/mod_str_probe.go",
        change_kind: "added",
        content: 'package main\nvar s = `\nimport "fake/go/pkg"\n`\nfunc OkGo() {}\n',
      },
      {
        path: "src/lib_str_probe.rs",
        change_kind: "added",
        content: 'pub fn ok_rs() {\n    let _s = "x;\nuse fake_rs::bogus;";\n}\n',
      },
    ];
    await httpJson(`/api/workspaces/${ctx.wsSparkId}/push`, {
      method: "POST",
      body: {
        machine_name: "dev-laptop",
        message: `Multiline string parser regression ${RUN_ID}`,
        incremental: true,
        files: parserProbeFiles,
      },
      expectedStatus: 200,
    });
    for (const [filePath, forbidden, expected] of [
      ["py/mod_str_probe.py", "fake_py_doc_mod", "real_py_mod"],
      ["src/tpl_str_probe.ts", "./fake_tpl", "./auth"],
      ["src/mod_str_probe.go", "fake/go/pkg", null],
      ["src/lib_str_probe.rs", "fake_rs::bogus", null],
    ]) {
      const fRes = await httpJson(
        `/api/code/file?workspace_id=${encodeURIComponent(ctx.wsSparkId)}&path=${encodeURIComponent(filePath)}`,
        { expectedStatus: 200 }
      );
      const imports = fRes.json?.file?.ast_summary?.imports || [];
      assert.ok(
        !imports.includes(forbidden),
        `code_parser emitted string-literal import '${forbidden}' in ${filePath}: ${JSON.stringify(imports)}`
      );
      if (expected) {
        assert.ok(
          imports.includes(expected),
          `code_parser missed real import '${expected}' in ${filePath}: ${JSON.stringify(imports)}`
        );
      }
    }

    return `synced ${sampleFiles.length} files, ${pushRes.json.symbols_indexed} symbols, diff pull & string-literal import regression verified`;
  });

  await runTest("CLI scripts/brain-sync.mjs pushes uncommitted git WIP and pulls to isolated temp dir without commits", async () => {
    const syncScript = path.join(REPO_ROOT, "scripts", "brain-sync.mjs");
    assert.ok(fs.existsSync(syncScript), `Missing CLI script ${syncScript}`);

    const tmpSpark = fs.mkdtempSync(path.join(os.tmpdir(), "brain-sync-spark-"));
    const tmpMoab = fs.mkdtempSync(path.join(os.tmpdir(), "brain-sync-moab-"));

    try {
      // Set up git repo in tmpSpark with a committed baseline file, then add uncommitted files (NO git commit!)
      execFileSync("git", ["init", "-q"], { cwd: tmpSpark });
      execFileSync("git", ["config", "user.email", "e2e@brain.local"], { cwd: tmpSpark });
      execFileSync("git", ["config", "user.name", "Brain E2E"], { cwd: tmpSpark });
      fs.writeFileSync(path.join(tmpSpark, "README.md"), "# Committed Baseline\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: tmpSpark });
      execFileSync("git", ["commit", "-q", "-m", "baseline"], { cwd: tmpSpark });

      // Uncommitted TS + Python files + file to prune
      fs.mkdirSync(path.join(tmpSpark, "src"), { recursive: true });
      const uncommittedTs = `// Uncommitted CLI test ${RUN_ID}\nexport function cliSyncProbe(): string {\n  return "ok-${RUN_ID}";\n}\n`;
      const uncommittedPy = `# Uncommitted py ${RUN_ID}\ndef cli_helper_fn(x: int) -> int:\n    return x + 1\n`;
      const toDeleteTs = `export const ephemeralFlag = true;\n`;

      fs.writeFileSync(path.join(tmpSpark, "src", "cli_probe.ts"), uncommittedTs, "utf8");
      fs.writeFileSync(path.join(tmpSpark, "src", "cli_helper.py"), uncommittedPy, "utf8");
      fs.writeFileSync(path.join(tmpSpark, "src", "to_delete.ts"), toDeleteTs, "utf8");

      const cliEnv = {
        ...process.env,
        BRAIN_URL,
        ...(ctx.bearerToken ? { BRAIN_API_KEY: ctx.bearerToken } : {}),
      };

      execFileSync(
        process.execPath,
        [syncScript, "push", "--workspace", ctx.wsSparkId, "--path", tmpSpark, "--message", `CLI push ${RUN_ID}`],
        { cwd: REPO_ROOT, env: cliEnv, encoding: "utf8", timeout: 20000 }
      );

      // Pull from dev-laptop into review-desktop temp dir via --sync --from-workspace
      execFileSync(
        process.execPath,
        [
          syncScript,
          "pull",
          "--workspace",
          ctx.wsMoabId,
          "--from-workspace",
          ctx.wsSparkId,
          "--sync",
          "--path",
          tmpMoab,
        ],
        { cwd: REPO_ROOT, env: cliEnv, encoding: "utf8", timeout: 20000 }
      );

      assert.equal(
        fs.readFileSync(path.join(tmpMoab, "src", "cli_probe.ts"), "utf8"),
        uncommittedTs,
        "Pulled uncommitted TS file content mismatch"
      );
      assert.equal(
        fs.readFileSync(path.join(tmpMoab, "src", "cli_helper.py"), "utf8"),
        uncommittedPy,
        "Pulled uncommitted Python file content mismatch"
      );

      // Capture snapshot before deletion, then delete src/to_delete.ts via push and verify pruning
      const preDelWs = await httpJson(`/api/workspaces/${ctx.wsSparkId}`, { expectedStatus: 200 });
      const snapBeforeDelete = preDelWs.json?.workspace?.last_snapshot_id;

      await httpJson(`/api/workspaces/${ctx.wsSparkId}/push`, {
        method: "POST",
        body: {
          machine_name: "dev-laptop",
          message: "Prune deleted file",
          incremental: true,
          files: [],
          deleted_paths: ["src/to_delete.ts"],
        },
        expectedStatus: 200,
      });

      if (snapBeforeDelete) {
        const delDiff = await httpJson(
          `/api/workspaces/${ctx.wsSparkId}/pull?since_snapshot_id=${encodeURIComponent(snapBeforeDelete)}`,
          { expectedStatus: 200 }
        );
        assert.ok(
          (delDiff.json?.deleted_paths || []).includes("src/to_delete.ts"),
          `deleted_paths missing 'src/to_delete.ts' after delete: ${JSON.stringify(delDiff.json?.deleted_paths)}`
        );
      }

      const afterDeleteSearch = await httpJson(
        `/api/code/search?workspace_id=${encodeURIComponent(ctx.wsSparkId)}&q=ephemeralFlag`,
        { expectedStatus: 200 }
      );
      assert.equal(
        (afterDeleteSearch.json?.symbols || []).filter((s) => s.file_path === "src/to_delete.ts").length,
        0,
        "Deleted file symbols were not pruned from code_symbols!"
      );

      const graphAfterDel = await httpJson(
        `/api/graph?category=code&workspace_id=${encodeURIComponent(ctx.wsSparkId)}&limit=200`,
        { expectedStatus: 200 }
      );
      const nodeNamesAfterDel = (graphAfterDel.json?.nodes || []).map((n) => n.name);
      assert.ok(
        !nodeNamesAfterDel.includes("src/to_delete.ts") && !nodeNamesAfterDel.includes("ephemeralFlag"),
        `Deleted file/symbol graph nodes were not pruned from GET /api/graph: ${JSON.stringify(nodeNamesAfterDel)}`
      );

      return `CLI push -> review-desktop pull exact match + stale node pruning verified`;
    } finally {
      fs.rmSync(tmpSpark, { recursive: true, force: true });
      fs.rmSync(tmpMoab, { recursive: true, force: true });
    }
  });

  await runTest("AST/symbol/dependency graph & MCP code_get_file/code_get_symbol/code_graph_query work with zero disk reads", async () => {
    assert.ok(ctx.wsSparkId, "Requires dev-laptop workspace");

    // REST code search & file endpoints
    const searchRes = await httpJson(
      `/api/code/search?workspace_id=${encodeURIComponent(ctx.wsSparkId)}&q=verifyToken`,
      { expectedStatus: 200 }
    );
    assert.ok(
      (searchRes.json?.symbols || []).some((s) => s.symbol_name === "verifyToken" && s.file_path === "src/auth.ts"),
      `GET /api/code/search missing verifyToken symbol: ${searchRes.text}`
    );

    const fileRes = await httpJson(
      `/api/code/file?workspace_id=${encodeURIComponent(ctx.wsSparkId)}&path=${encodeURIComponent("src/auth.ts")}`,
      { expectedStatus: 200 }
    );
    assert.ok(fileRes.json?.content?.includes("export function verifyToken"), "GET /api/code/file content mismatch");
    assert.ok((fileRes.json?.symbols || []).length >= 3, "GET /api/code/file missing parsed symbols");

    // Graph endpoint category filtering
    const codeGraph = await httpJson(
      `/api/graph?category=code&workspace_id=${encodeURIComponent(ctx.wsSparkId)}&limit=100`,
      { expectedStatus: 200 }
    );
    const codeTypes = new Set((codeGraph.json?.nodes || []).map((n) => n.node_type));
    assert.ok(codeTypes.has("code_file") && codeTypes.has("code_symbol"), `Expected code_file + code_symbol in code graph, got ${[...codeTypes].join(",")}`);
    assert.ok((codeGraph.json?.edges || []).length >= 4, "Expected code dependency/defines edges in code graph");

    // MCP code & workspace tools
    const wsList = await mcpToolCall("workspace_list", { project_id: ctx.projectId });
    assert.ok(JSON.stringify(wsList.parsed).includes("dev-laptop"), "workspace_list missing dev-laptop");

    const wsStatus = await mcpToolCall("workspace_sync_status", { workspace_id: ctx.wsSparkId });
    assert.ok(JSON.stringify(wsStatus.parsed).includes("src/auth.ts") || wsStatus.parsed?.snapshot_count >= 1 || wsStatus.parsed?.file_count >= 5, `workspace_sync_status unexpected: ${wsStatus.rawText}`);

    const mcpFile = await mcpToolCall("code_get_file", {
      workspace_id: ctx.wsSparkId,
      file_path: "crates/core/lib.rs",
    });
    const mcpFileBlob = `${mcpFile.rawText}\n${JSON.stringify(mcpFile.parsed)}`;
    assert.ok(mcpFileBlob.includes("pub struct GraphIndex"), "code_get_file missing Rust GraphIndex source");

    const mcpSym = await mcpToolCall("code_get_symbol", {
      workspace_id: ctx.wsSparkId,
      symbol_name: "verifyToken",
    });
    const mcpSymBlob = `${mcpSym.rawText}\n${JSON.stringify(mcpSym.parsed)}`;
    assert.ok(mcpSymBlob.includes("verifyToken") && mcpSymBlob.includes("src/auth.ts"), "code_get_symbol missing verifyToken details");

    const mcpGraph = await mcpToolCall("code_graph_query", {
      workspace_id: ctx.wsSparkId,
      query: "GraphIndex",
      hops: 2,
    });
    const mcpGraphBlob = `${mcpGraph.rawText}\n${JSON.stringify(mcpGraph.parsed)}`;
    assert.ok(mcpGraphBlob.includes("GraphIndex"), "code_graph_query missing GraphIndex node/symbol");

    return "REST and core code retrieval tools verified without local disk access";
  });

  await runTest("Workspace code analysis traces callers, changes and scope through REST and MCP", async () => {
    const base = `/api/workspaces/${ctx.wsSparkId}/intelligence`;
    const { json: impact } = await httpJson(`${base}?mode=impact&symbol_name=verifyToken&depth=1`, { expectedStatus: 200 });
    const route = impact.nodes.find(n => n.name === "handleAuthRequest");
    assert.equal(route?.depth, 1, "Expected handleAuthRequest to call verifyToken directly");
    const { parsed: trace } = await mcpToolCall("code_graph_query", {
      workspace_id: ctx.wsSparkId, mode: "trace", node_id: route.id, target_id: impact.focus,
    });
    assert.equal(trace.trace_found, true);
    assert.equal(trace.edges[0].relation, "calls");
    assert.equal(trace.edges[0].line, 5);
    assert.equal(trace.edges[0].confidence, "inferred");
    const { json: changes } = await httpJson(`${base}?mode=changes`, { expectedStatus: 200 });
    assert.ok(changes.deleted_paths.includes("src/to_delete.ts"));
    assert.equal(changes.stats.changed, 0, "Unchanged active files must not count as edits");
    await httpJson(`/api/workspaces/${ctx.wsMoabId}/intelligence?mode=context&node_id=${route.id}`, {
      expectedStatus: 404,
    });
    return "line-level evidence, snapshot deletions and cross-workspace isolation verified";
  });

  // Keep the workbench fixture intact for later browser checks. Each run gets a
  // separate machine workspace so a failed test never mutates a user's sources.
  let ws, base, id, original;
  await runTest("Impact covers direct and transitive callers, affected tests, execution paths and Git paths", async () => {
    const created = await httpJson(`/api/projects/${ctx.projectId}/workspaces`, {
      method: "POST", body: { name: "impact", machine_name: "lab", branch: "main" }, expectedStatus: [200, 201],
    });
    ws = (created.json.workspace || created.json).id;
    base = `/api/workspaces/${ws}`;
    const files = [
      { path: "src/price.ts", content: "export function calculateFare() { return 3; }\n" },
      { path: "src/route.ts", content: "import { calculateFare } from './price';\nexport function planJourney() { return calculateFare(); }\n// calculateFare\n" },
      { path: "tests/journey.test.ts", content: "import { planJourney } from '../src/route';\nexport function testJourney() { return planJourney(); }\n" },
      { path: "src/local.ts", content: "export function example(calculateFare: number) { return calculateFare; }\n" },
    ];
    const pushed = await httpJson(base + "/push", {method:"POST", body:{files,incremental:true}, expectedStatus:200});
    original = pushed.json.snapshot.id;
    const graph = (mode, opts = {}) => mcpToolCall("code_graph_query", {workspace_id:ws, mode, ...opts}).then(r => r.parsed);
    const res = await graph("impact", {symbol_name: "calculateFare"});
    id = res.focus;
    assert.ok(id);
    assert.equal(res.impact.direct, 1);
    assert.equal(res.impact.transitive, 1);
    assert.equal(res.impact.tests[0].path, "tests/journey.test.ts");
    assert.equal((await graph("impact", {node_id:id, depth:1})).impact.depth_limited, true);
    const path = await graph("flows", {symbol_name:"testJourney"});
    assert.ok(path.flows.some(f => f.steps.at(-1) === id && f.steps.length === 3));
    const proposal = await graph("changes", {changed_paths:["src/price.ts","untracked.ts"]});
    assert.equal(proposal.proposed, true);
    assert.deepEqual(proposal.impact.unmatched_paths, ["untracked.ts"]);
    assert.equal(proposal.impact.test_count, 1);
    await httpJson(`/api/workspaces/${ctx.wsSparkId}/intelligence?mode=changes&base_id=${original}`, { expectedStatus:404 });
    return "three-node path, projected Git changes, unknown paths and scoped baseline verified";
  });

  await runTest("Workspace documents and transcript evidence resolve to code, stay isolated and can be removed", async () => {
    assert.ok(ws && id);
    const post = body => httpJson(base + "/media", { method:"POST", body, expectedStatus:[200,201] });
    const md = await post({path:"guide.md",content:"# Journey cost\nThe planner calls `calculateFare`.\n"});
    const asset = md.json.asset;
    assert.ok(asset.links.some(e => e.target_id === id && e.line === 2));
    const { parsed: full } = await mcpToolCall("code_get_source", {workspace_id:ws,id:asset.id});
    assert.match(full.asset.text, /calculateFare/);
    const { json: linked } = await httpJson(base + "/intelligence?mode=context&node_id=" + asset.id,{expectedStatus:200});
    assert.ok(linked.edges.some(e => e.target === id && e.confidence === "resolved"));
    const v = (await post({path:"design.mp4",transcript:"Journey Planning depends on Ticket Sales."})).json.asset;
    assert.ok(v.links.some(e => e.relation === "depends_on" && e.confidence === "inferred"));
    await httpJson(`/api/workspaces/${ctx.wsSparkId}/media?id=${asset.id}`, { expectedStatus:404 });
    await httpJson(base + "/media",{method:"POST",body:{path:"../private.txt",content:"Bad path"},expectedStatus:400});
    for (const entry of [asset, v]) {
      await httpJson(base + "/media?id=" + entry.id, {method:"DELETE",expectedStatus:200});
      await httpJson(base + "/media?id=" + entry.id, {expectedStatus:404});
    }
    return "resolved symbols, line evidence, inferred relationships and scoped removal verified";
  });

  await runTest("Semantic rename previews, checks snapshot freshness, applies through MCP and reindexes", async () => {
    assert.ok(ws && id);
    const args = {workspace_id:ws,node_id:id,new_name:"priceJourney"};
    const preview = (await mcpToolCall("code_rename", args)).parsed;
    assert.equal(preview.applied, false);
    assert.equal(preview.snapshot_id, original);
    assert.equal(preview.edit_count, 3);
    assert.deepEqual(preview.files.map(f => f.path).sort(), ["src/price.ts","src/route.ts"]);
    await httpJson(base + "/rename",{method:"POST",body:{...args,apply:true},expectedStatus:400});
    const apply = {...args,apply:true,expected_snapshot_id:original};
    const updated = (await mcpToolCall("code_rename",apply)).parsed;
    assert.ok(updated.applied && updated.new_snapshot_id !== original);
    await httpJson(base + "/rename",{method:"POST",body:apply,expectedStatus:409});
    const after = (await httpJson(base + "/intelligence?mode=impact&symbol_name=priceJourney",{expectedStatus:200})).json;
    assert.equal(after.impact.test_count, 1);
    const route = (await httpJson(`/api/code/file?workspace_id=${ws}&path=src/route.ts`, {expectedStatus:200})).text;
    assert.ok(route.includes("return priceJourney();") && route.includes("// calculateFare"));
    await httpJson(base + "/push", { method:"POST",body:{files:[],incremental:true,deleted_paths:["src/price.ts"]},expectedStatus:200 });
    const diff = (await httpJson(base + "/intelligence?mode=changes",{expectedStatus:200})).json;
    assert.equal(diff.impact.risk,"high");
    assert.ok(diff.impact.broken_references > 0);
    assert.ok(diff.impact.tests.some(t => t.path === "tests/journey.test.ts"));
    assert.ok(diff.symbol_changes.some(s => s.name === "priceJourney" && s.kind === "removed"));
    return "rename, preserved shadowing and comments, stale rejection, deleted symbol impact verified";
  });

  await runTest("Index an existing synced document and exclude stale evidence after a push", async () => {
    const path = "docs/guide.md";
    const push = content => httpJson(base + "/push", {
      method: "POST", body: { files: [{path,content}], incremental: true }, expectedStatus: 200,
    });
    const index = async () => (await httpJson(base + "/media", {
      method: "POST", body: { path }, expectedStatus: 200,
    })).json.asset;
    await push("# Journeys\nDispatch calls planJourney.");
    const doc = await index();
    assert.ok(doc.from_workspace && !doc.stale);
    assert.ok(doc.links.some(e => e.target === "planJourney"));
    await push("# Journeys\nDispatch uses Revenue.");
    const source = await mcpToolCall("code_get_source", {workspace_id:ws, id:doc.id});
    assert.equal(source.parsed.asset.stale, true);
    await httpJson(base + "/intelligence?mode=context&node_id=" + doc.id, {expectedStatus:404});
    const current = await index();
    assert.equal(current.id, doc.id);
    assert.equal(current.stale, false);
    assert.ok(!current.links.some(e => e.target === "planJourney"));
    return "synced source freshness, stable ID and re-index verified";
  });
}

// ============================================================================
// Group 12: R2 — Browser / Playwright Knowledge Graph Drill-Down & Force Controls
// ============================================================================
async function suiteR2BrowserGraphControls() {
  log("\n=== 12. R2: Browser Knowledge Graph Drill-Down & Force Controls ===");
  if (SKIP_BROWSER) {
    skipTest("Playwright Knowledge Graph drill-down & force controls", "SKIP_BROWSER=1");
    return;
  }

  let playwrightMod;
  try {
    playwrightMod = loadPlaywright();
  } catch (err) {
    skipTest("Playwright Knowledge Graph drill-down & force controls", `Playwright unavailable: ${err.message}`);
    return;
  }

  const chromium = playwrightMod.chromium || playwrightMod.default?.chromium;
  assert.ok(chromium, "Playwright module missing chromium export");

  await runTest("Chromium Dual-Theme Studio (Daylight->Graphite), Dashboard, Visual Workflows, M365 Wizard, Workspaces, Conversations & Graph Forces", async () => {
    let browser;
    try {
      browser = await chromium.launch({ headless: true });
    } catch {
      const fallbackBin = fs.existsSync("/usr/bin/google-chrome")
        ? "/usr/bin/google-chrome"
        : "/snap/bin/chromium";
      browser = await chromium.launch({ headless: true, executablePath: fallbackBin });
    }

    const screenshotDir = process.env.BRAIN_SCREENSHOT_DIR;

    async function saveShot(page, filename) {
      if (!screenshotDir) return;
      await page.screenshot({ path: path.join(screenshotDir, filename), fullPage: false });
    }

    const consoleErrors = [];
    const pageErrors = [];
    const failedHttpRequests = [];

    try {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 2,
      });
      if (ctx.bearerToken) {
        await context.addInitScript((tok) => {
          localStorage.setItem("brain_auth_token", tok);
        }, ctx.bearerToken);
      }

      const page = await context.newPage();
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push(msg.text());
        }
      });
      page.on("response", (res) => {
        const url = res.url();
        if (url.startsWith(BRAIN_URL) && res.status() >= 400) {
          failedHttpRequests.push(`${res.status()} ${res.request().method()} ${url}`);
        }
      });

      const clickSidebarItem = async (...labels) => {
        for (const label of labels) {
          const loc = page
            .locator(`aside button:has-text("${label}"), nav button:has-text("${label}"), button:has-text("${label}")`)
            .first();
          if (await loc.isVisible().catch(() => false)) {
            await loc.click();
            await page.waitForTimeout(550);
            return label;
          }
        }
        throw new Error(`Sidebar navigation button not found for any of: ${labels.join(", ")}`);
      };

      await page.goto(BRAIN_URL, { waitUntil: "networkidle", timeout: 30000 });
      await page.waitForTimeout(650);

      // 1. Assert default Crisp Daylight (data-theme="light") on boot
      const initialTheme = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
      assert.equal(
        initialTheme,
        "light",
        `Expected default Crisp Daylight theme (data-theme="light") on boot, got "${initialTheme}"`
      );

      // 2. Dashboard View (default landing or click Dashboard)
      await clickSidebarItem("Dashboard");
      await page.waitForTimeout(450);
      const dashText = (await page.locator("body").innerText()).toLowerCase();
      assert.ok(
        dashText.includes("memor") && (dashText.includes("goal") || dashText.includes("continue") || dashText.includes("decision") || dashText.includes("dashboard")),
        "Executive Dashboard view did not render expected sections"
      );
      await saveShot(page, "v3-01-dashboard-light.png");

      await clickSidebarItem("Analytics");
      await page.getByText("Database health", { exact: true }).waitFor({ state: "visible" });
      await page.locator(".monitor-tabs button").filter({ hasText: "MCP traffic" }).click();
      const monitor = page.locator(".monitor");
      await monitor.getByPlaceholder("Filter by operation or client").fill("ping");
      await monitor.getByRole("button", { name: "Pause", exact: true }).click();
      const client = await mcpRequest("initialize", {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex-cli", version: "test" }
      }, { sessionId: null, ignoreSessionUpdate: true, expectedStatus: 200 });
      await mcpRequest("ping", {}, { sessionId: client.headers.get("mcp-session-id"), ignoreSessionUpdate: true, expectedStatus: 200 });
      await monitor.getByRole("button", { name: "Resume", exact: true }).click();
      const liveRow = monitor.locator("section").filter({ hasText: "Recent MCP requests" }).locator("tbody tr").first();
      await liveRow.filter({ hasText: "ping" }).filter({ hasText: "Codex" }).waitFor({ timeout: 4000 });
      await monitor.locator(".monitor-tabs button").filter({ hasText: "Infrastructure" }).click();
      await monitor.getByText("Vector indexes", { exact: true }).waitFor();
      await monitor.locator(".monitor-tabs button").filter({ hasText: "Memory" }).click();
      await monitor.locator(".plot rect").first().waitFor();

      // 3. Workflows & Agents (Visual Step Builder + Starter Templates, no raw JSON forced)
      await clickSidebarItem("Workflows & Agents", "Workflows");
      await page.waitForTimeout(500);
      const wfText = (await page.locator("body").innerText()).toLowerCase();
      assert.ok(
        wfText.includes("workflow") && (wfText.includes("template") || wfText.includes("step") || wfText.includes("schedule")),
        "Visual Workflows Studio did not render expected sections"
      );
      // Verify no visible raw JSON textarea with `"graph_spec"` or `"depends_on"` is forced on default view
      const visibleRawJsonArea = await page.evaluate(() => {
        const areas = Array.from(document.querySelectorAll("textarea"));
        return areas.some((ta) => {
          const style = window.getComputedStyle(ta);
          const visible = style.display !== "none" && style.visibility !== "hidden" && ta.offsetHeight > 0;
          const val = `${ta.value} ${ta.placeholder}`;
          return visible && (val.includes('"depends_on"') || val.includes('"node_type"'));
        });
      });
      assert.equal(visibleRawJsonArea, false, "WorkflowsView still exposes a raw JSON DAG textarea by default!");
      await saveShot(page, "v3-02-workflows-light.png");

      // 4. Connectors (Zero-Azure-ID M365 modal + 2-field Gmail modal)
      await clickSidebarItem("Connectors");
      await page.waitForTimeout(500);
      const connText = (await page.locator("body").innerText()).toLowerCase();
      assert.ok(
        connText.includes("microsoft 365") && connText.includes("gmail"),
        "ConnectorsView missing Microsoft 365 or Google Gmail cards"
      );

      // 4a. Open Connect Microsoft 365 modal & assert ZERO Azure Client ID / Tenant ID fields visible by default
      const m365Btn = page
        .locator('[data-testid="catalog-email_m365"]')
        .first();
      await m365Btn.click();
      const m365Modal = page.locator('[data-testid="m365-wizard-modal"]');
      await m365Modal.waitFor({ state: "visible", timeout: 5000 });
      await page.waitForTimeout(350);

      const m365SignInVisible = await page.locator('[data-testid="m365-start-device-btn"]').isVisible();
      const m365ClientIdVisible = await page.locator('[data-testid="m365-client-id-input"]').isVisible();
      const m365TenantIdVisible = await page.locator('[data-testid="m365-tenant-id-input"]').isVisible();
      assert.equal(m365SignInVisible, true, "Connect Microsoft 365 modal missing primary 'Sign in with Microsoft 365' button");
      assert.equal(m365ClientIdVisible, false, "Connect Microsoft 365 modal should NOT expose Azure Client ID field by default");
      assert.equal(m365TenantIdVisible, false, "Connect Microsoft 365 modal should NOT expose Entra Tenant ID field by default");
      await saveShot(page, "g4-03-m365-zero-id-modal.png");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);

      // 4b. Open Connect Gmail modal & assert 2-field Gmail Address + App Password (zero raw token textboxes)
      const gmailBtn = page
        .locator('[data-testid="catalog-email_gmail"]')
        .first();
      await gmailBtn.click();
      const gmailModal = page.locator('[data-testid="gmail-wizard-modal"]');
      await gmailModal.waitFor({ state: "visible", timeout: 5000 });
      await page.waitForTimeout(350);

      const gmailModalText = (await gmailModal.innerText()).toLowerCase();
      assert.ok(
        gmailModalText.includes("gmail address") && gmailModalText.includes("app password"),
        "Connect Gmail modal missing 2-field Gmail Address + Google App Password form"
      );
      assert.ok(
        !gmailModalText.includes("refresh token") && !gmailModalText.includes("access token"),
        "Connect Gmail modal still exposes raw OAuth token fields!"
      );
      await saveShot(page, "g4-04-gmail-simple-modal.png");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);

      // 5. Browse the synced source tree and inspect the last deletion in snapshot history.
      await clickSidebarItem("Projects", "Workspaces & Code");
      const projects = page.getByTestId("projects-view");
      await projects.waitFor({ state: "visible" });
      if (ctx.wsSparkId) {
        await projects.getByRole("button", { name: /^Select project,/ }).click();
        await projects.locator(".project-options").getByText(`E2E Code Graph Project ${RUN_ID}`, { exact: true }).click();
        await projects.getByRole("button", { name: /^Select workspace,/ }).click();
        await projects.locator(".project-options").getByText("feature-code-graph · dev-laptop", { exact: true }).click();
        await projects.getByLabel("Filter files").fill("auth.ts");
        await projects.locator('.project-tree [title="src/auth.ts"]').click();
        await projects.locator(".project-line").filter({ hasText: "verifyToken" }).first().waitFor();
        await projects.getByTestId("projects-tab-changes").click();
        await projects.locator('.project-tree [title="src/to_delete.ts"]').click();
        await projects.locator(".project-line.deleted").filter({ hasText: "ephemeralFlag" }).waitFor();
        await saveShot(page, "projects-snapshot-diff.png");
        await projects.getByRole("button", { name: "Analyze impact" }).click();
        await projects.locator(".ci-impact").waitFor();
        await projects.locator(".ci-panel").getByText("src/to_delete.ts", { exact: true }).first().waitFor();
        await clickSidebarItem("Knowledge Graph");
        await page.getByTestId("graph-category-code").click();
        await page.getByLabel("Open a workspace code graph").selectOption(ctx.wsSparkId);
        await page.getByRole("heading", { name: "Workspace map" }).waitFor();
        await projects.getByRole("button", { name: "Snapshot impact" }).click();
        await page.getByRole("heading", { name: "Snapshot impact", level: 3 }).waitFor();
        await projects.getByLabel("Find a file or symbol").fill("verifyToken");
        await projects.locator(".ci-results").getByText("verifyToken", { exact: true }).first().click();
        await projects.getByRole("button", { name: "Rename", exact: true }).click();
        const rename = page.getByRole("dialog", { name: "Rename symbol" });
        await rename.getByLabel("New name").fill("validateSessionToken");
        await rename.getByRole("button", { name: "Preview edits" }).click();
        await rename.locator("ins").filter({hasText:"validateSessionToken"}).first().waitFor({timeout:10000});
        await rename.getByRole("button", { name: "Cancel" }).click();
        await projects.getByRole("button", { name: "Sources", exact: true }).click();
        const sources = page.getByRole("dialog", { name: "Graph sources" });
        await sources.getByRole("button", { name: "Add source" }).click();
        await sources.getByRole("button", { name: "Paste text or transcript" }).click();
        await sources.getByLabel("Source path").fill("review.mp4");
        await sources.getByLabel("Extracted text").fill("Session review uses verifyToken.");
        await sources.getByRole("button", { name: "Extract and link" }).click();
        await sources.locator("article").getByRole("button", {name:"verifyToken",exact:true}).first().waitFor();
        await sources.locator("article small button").first().click();
        await sources.locator("mark").filter({hasText:"verifyToken"}).waitFor();
        await sources.getByRole("button", { name: "Open in graph" }).click();
        await projects.getByRole("button", { name: "View source" }).click();
        await sources.getByRole("button", { name: "Remove", exact: true }).click();
        await sources.getByRole("button", { name: "Confirm removal" }).click();
        await sources.getByRole("button", { name: "Add source" }).waitFor();
        await sources.getByRole("button", { name: "Close dialog" }).click();
      }

      // 6. Conversations (Threads & Handoff)
      await clickSidebarItem("Conversations", "Threads");
      await page.waitForTimeout(550);
      const threadsText = (await page.locator("body").innerText()).toLowerCase();
      assert.ok(
        threadsText.includes("handoff") || threadsText.includes("conversation") || threadsText.includes("thread"),
        "Conversations view did not render"
      );

      // 7. Full-Bleed Knowledge Graph (Floating Search/Filters, Auto-Labeled Hubs, Hide Isolated ON, Bottom-Right Dock)
      await clickSidebarItem("Knowledge Graph");
      const canvas = page.locator("canvas[data-node-count]");
      await canvas.waitFor({ state: "visible", timeout: 15000 });

      await page.waitForFunction(
        () => {
          const el = document.querySelector("canvas[data-node-count]");
          return el && Number(el.getAttribute("data-node-count") || "0") > 0;
        },
        null,
        { timeout: 15000 }
      );

      // Allow initial layout + fitToScreen() to settle
      await page.waitForTimeout(850);

      // Assert full-bleed canvas (no stacked 4-row header + 15-pill horizontal-scroll rainbow strip eating top height)
      const box = await canvas.boundingBox();
      assert.ok(box && box.width > 900 && box.height >= 760, `Expected full-bleed graph canvas (>=900x760), got ${JSON.stringify(box)}`);
      assert.equal(await page.locator('[data-testid="graph-search-input"]').isVisible(), true, "Missing floating graph search input");
      assert.equal(await page.locator('[data-testid="toggle-graph-filters"]').isVisible(), true, "Missing floating Filters button");
      assert.equal(await page.locator('[data-testid="toggle-force-controls"]').isVisible(), true, "Missing bottom-right Layout/Forces dock button");

      const hasHorizontalPillStrip = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll("main div"));
        return els.some((el) => el.scrollWidth > el.clientWidth + 40 && el.clientHeight > 0 && el.clientHeight < 60);
      });
      assert.equal(hasHorizontalPillStrip, false, "GraphView still renders a horizontal-scrolling top filter pill strip!");

      // Open Filters popover briefly to confirm 'Hide isolated nodes (0 connections)' is ON by default
      await page.locator('[data-testid="toggle-graph-filters"]').click();
      const hideIsolatedCheckbox = page.locator('[data-testid="toggle-hide-isolated"]');
      await hideIsolatedCheckbox.waitFor({ state: "visible", timeout: 5000 });
      assert.equal(await hideIsolatedCheckbox.isChecked(), true, "Expected 'Hide isolated nodes' to be ON by default");
      await page.locator('[data-testid="toggle-graph-filters"]').click();
      await page.waitForTimeout(250);

      await saveShot(page, "g4-02-graph-light.png");

      // Open Node Inspector via floating search autocomplete (or spiral canvas click fallback)
      const inspector = page.locator('[data-testid="graph-node-inspector"]');
      let inspectorOpened = await inspector.isVisible();

      if (!inspectorOpened) {
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        const offsets = [[0, 0]];
        for (let r = 18; r <= Math.min(box.width, box.height) * 0.42; r += 22) {
          for (let a = 0; a < 16; a++) {
            const rad = (a / 16) * Math.PI * 2;
            offsets.push([Math.round(Math.cos(rad) * r), Math.round(Math.sin(rad) * r)]);
          }
        }
        for (const [dx, dy] of offsets) {
          await page.mouse.click(cx + dx, cy + dy);
          await page.waitForTimeout(90);
          if (await inspector.isVisible()) {
            inspectorOpened = true;
            break;
          }
        }
      }
      if (!inspectorOpened) {
        const searchInput = page.locator('[data-testid="graph-search-input"]');
        await searchInput.click();
        await searchInput.fill("a");
        await page.waitForTimeout(250);
        const firstMatch = page.locator('[data-testid="graph-autocomplete-dropdown"] button').first();
        if (await firstMatch.isVisible().catch(() => false)) {
          await firstMatch.click();
          await page.waitForTimeout(350);
          inspectorOpened = await inspector.isVisible();
        }
        await searchInput.fill("");
      }
      assert.ok(inspectorOpened, "Failed to open graph-node-inspector on Knowledge Graph");

      // Expand Neighbors + Focus Subgraph drill-down
      const expandBtn = page.locator('[data-testid="drill-expand-neighbors"]');
      if (await expandBtn.isVisible()) {
        await expandBtn.click();
        await page.waitForTimeout(350);
      }

      const focusBtn = page.locator('[data-testid="drill-focus-subgraph"]');
      await focusBtn.waitFor({ state: "visible", timeout: 5000 });
      await focusBtn.click();
      await page.waitForTimeout(500);

      const focusedCount = Number((await canvas.getAttribute("data-node-count")) || "0");
      assert.ok(focusedCount >= 1, `Focus Subgraph resulted in 0 nodes`);

      // Return to full graph if Back to Full Graph button is present so Force Sliders act on multi-node graph
      const backFullBtn = page.locator('button:has-text("Back to Full Graph"), button:has-text("Full Graph")').first();
      if (await backFullBtn.isVisible().catch(() => false)) {
        await backFullBtn.click();
        await page.waitForTimeout(450);
      }

      // Open Forces panel & verify telemetry + layout spread changes
      const forcesToggle = page.locator('[data-testid="toggle-force-controls"]');
      await forcesToggle.click();
      const forcesPanel = page.locator('[data-testid="force-controls-panel"]');
      await forcesPanel.waitFor({ state: "visible", timeout: 5000 });

      const activeForceNodeCount = Number((await canvas.getAttribute("data-node-count")) || "0");
      const chargeBefore = await canvas.getAttribute("data-force-charge");
      const spreadBefore = Number((await canvas.getAttribute("data-layout-spread")) || "0");

      const setRangeSlider = async (testId, valueStr) => {
        const slider = page.locator(`[data-testid="${testId}"]`);
        await slider.waitFor({ state: "visible", timeout: 5000 });
        await slider.fill(valueStr);
      };

      await setRangeSlider("force-slider-charge", "-720");
      await setRangeSlider("force-slider-link-distance", "230");
      await setRangeSlider("force-slider-collide", "30");

      // Allow d3-force ticks to advance and update canvas telemetry
      await page.waitForTimeout(650);

      const chargeAfter = await canvas.getAttribute("data-force-charge");
      const linkDistAfter = await canvas.getAttribute("data-force-link-distance");
      const collideAfter = await canvas.getAttribute("data-force-collide");
      const alphaAfter = Number((await canvas.getAttribute("data-sim-alpha")) || "0");
      const spreadAfter = Number((await canvas.getAttribute("data-layout-spread")) || "0");

      assert.equal(chargeAfter, "-720", `Expected data-force-charge=-720, got ${chargeAfter}`);
      assert.notEqual(chargeAfter, chargeBefore, "Charge force control did not change from initial value");
      assert.equal(linkDistAfter, "230", `Expected data-force-link-distance=230, got ${linkDistAfter}`);
      assert.equal(collideAfter, "30", `Expected data-force-collide=30, got ${collideAfter}`);
      assert.ok(alphaAfter > 0.005, `Expected active simulation alpha > 0.005 after slider change, got ${alphaAfter}`);
      if (activeForceNodeCount > 1) {
        assert.notEqual(
          spreadAfter.toFixed(2),
          spreadBefore.toFixed(2),
          `Expected measurable layout spread change (${spreadBefore} -> ${spreadAfter})`
        );
      }
      // Close Layout popover & Node Inspector and re-fit before toggling to Dark + Collapsed Sidebar Rail
      await forcesToggle.click();
      await page.keyboard.press("Escape").catch(() => {});
      const fitBtn = page.locator('button[title="Fit graph to screen"]').first();
      if (await fitBtn.isVisible().catch(() => false)) {
        await fitBtn.click();
        await page.waitForTimeout(450);
      }

      // 8. Toggle Light -> Dark (Refined Graphite), collapse sidebar rail & verify ZERO horizontal overflow
      const themeBtn = page
        .locator('button[aria-label="Toggle color theme"], button[title*="Refined Graphite"], aside button:has-text("Dark")')
        .first();
      await themeBtn.waitFor({ state: "visible", timeout: 5000 });
      await themeBtn.click();
      await page.waitForTimeout(450);

      const afterToggleTheme = await page.evaluate(() => ({
        attr: document.documentElement.getAttribute("data-theme"),
        hasDarkClass: document.documentElement.classList.contains("dark"),
      }));
      assert.equal(afterToggleTheme.attr, "dark", `Expected data-theme="dark" after toggle, got "${afterToggleTheme.attr}"`);
      assert.equal(afterToggleTheme.hasDarkClass, true, "Expected html.dark class after switching to dark theme");

      const collapseBtn = page.locator('button[aria-label="Collapse sidebar"]').first();
      await collapseBtn.waitFor({ state: "visible", timeout: 5000 });
      await collapseBtn.click();
      await page.waitForTimeout(450);

      const railMetrics = await page.evaluate(() => {
        const railEl = document.querySelector("aside > div") || document.querySelector("aside");
        if (!railEl) return { found: false };
        const rect = railEl.getBoundingClientRect();
        const text = (railEl.innerText || "").trim();
        return {
          found: true,
          width: Math.round(rect.width),
          clientWidth: railEl.clientWidth,
          scrollWidth: railEl.scrollWidth,
          text,
        };
      });
      assert.equal(railMetrics.found, true, "Collapsed sidebar rail element not found");
      assert.ok(railMetrics.width <= 68, `Expected collapsed w-16 rail (<=68px), got ${railMetrics.width}px`);
      assert.ok(
        railMetrics.scrollWidth <= railMetrics.clientWidth + 1,
        `Collapsed sidebar rail has horizontal overflow: scrollWidth=${railMetrics.scrollWidth} > clientWidth=${railMetrics.clientWidth}`
      );
      assert.equal(
        railMetrics.text,
        "",
        `Collapsed sidebar rail leaked visible text ("${railMetrics.text}") instead of clean icon-only controls`
      );

      await saveShot(page, "g4-01-graph-dark-collapsed.png");

      // Expand sidebar rail back & verify Dark Dashboard + Workflows
      const expandRailBtn = page
        .locator('button[aria-label="Expand sidebar"], button[title="Expand sidebar"]')
        .first();
      await expandRailBtn.click();
      await page.waitForTimeout(350);

      await clickSidebarItem("Dashboard");
      await page.waitForTimeout(450);
      await saveShot(page, "v3-05-dashboard-dark.png");

      await clickSidebarItem("Workflows & Agents", "Workflows");
      await page.waitForTimeout(450);

      assert.deepEqual(pageErrors, [], `Uncaught browser page errors: ${pageErrors.join(" | ")}`);
      assert.deepEqual(consoleErrors, [], `Browser console errors: ${consoleErrors.join(" | ")}`);
      assert.deepEqual(failedHttpRequests, [], `Failed HTTP requests (>=400): ${failedHttpRequests.join(" | ")}`);

      return `theme light->dark OK, 6 workspaces + M365 wizard + Visual Workflows + Graph forces (${spreadBefore.toFixed(1)}->${spreadAfter.toFixed(1)}) OK`;
    } finally {
      await browser.close();
    }
  });

  await runTest("H4 Chromium guard (local_open): bad Gmail password keeps modal open w/ inline error (never LoginScreen), OAuth tab shows Client ID fields, Gmail cards show Re-authenticate", async () => {
    let browser;
    try {
      browser = await chromium.launch({ headless: true });
    } catch {
      const fallbackBin = fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : "/snap/bin/chromium";
      browser = await chromium.launch({ headless: true, executablePath: fallbackBin });
    }
    const screenshotDir = process.env.BRAIN_SCREENSHOT_DIR || null;
    const imap = await startMockGimapRejectServer();
    const h4Email = `h4-ui-${RUN_ID}@gmail.com`;
    const probeEmail = `h4-probe-${RUN_ID}@gmail.com`;
    const pageErrors = [];
    const unauthorized = [];

    // Disabled (never-synced) Gmail IMAP probe card with host imap.gmail.com to verify the Re-authenticate button
    await httpJson("/api/connectors", {
      method: "POST",
      body: {
        name: `Gmail (${probeEmail})`,
        connector_type: "email_imap",
        topic_slug: `h4-probe-${RUN_ID}`,
        enabled: false,
        config: { host: "imap.gmail.com", port: 993, tls: true, username: probeEmail, password: `probe-${RUN_ID}` },
      },
      expectedStatus: [200, 201],
    });

    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
      if (ctx.bearerToken) {
        await context.addInitScript((tok) => localStorage.setItem("brain_auth_token", tok), ctx.bearerToken);
      }
      const page = await context.newPage();
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("response", (res) => {
        if (res.url().startsWith(BRAIN_URL) && res.status() === 401) unauthorized.push(`${res.request().method()} ${res.url()}`);
      });

      // Redirect ONLY this synthetic connector's IMAP host to the local mock Gimap (avoids hitting real Google)
      await page.route(
        (url) => url.pathname === "/api/connectors",
        async (route) => {
          const req = route.request();
          if (req.method() === "POST") {
            try {
              const body = JSON.parse(req.postData() || "{}");
              if (body?.config?.username === h4Email) {
                body.config.host = imap.host;
                body.config.port = imap.port;
                body.config.tls = false;
                await route.continue({ postData: JSON.stringify(body) });
                return;
              }
            } catch {
              // fall through
            }
          }
          await route.continue();
        }
      );

      await page.goto(BRAIN_URL, { waitUntil: "networkidle", timeout: 30000 });
      await page.locator('aside button:has-text("Connectors")').first().click();
      await page.waitForTimeout(600);

      await page.locator('[data-testid="catalog-email_gmail"]').first().click();
      const modal = page.locator('[data-testid="gmail-wizard-modal"]');
      await modal.waitFor({ state: "visible", timeout: 5000 });

      const modalText = (await modal.innerText()).toLowerCase();
      assert.ok(modalText.includes("google blocks regular account passwords"), "Missing App Password helper banner");

      await modal.locator('input[type="email"]').fill(h4Email);
      await modal.locator('input[type="password"]').first().fill("my-regular-google-password");
      await modal.locator('button[type="submit"]').click();

      const errBanner = modal.locator("text=myaccount.google.com/apppasswords").last();
      await errBanner.waitFor({ state: "visible", timeout: 20000 });
      await page.waitForTimeout(400);

      assert.equal(await modal.isVisible(), true, "Gmail modal closed after failed credential verification");
      const bodyText = await page.locator("body").innerText();
      assert.ok(!/admin passcode/i.test(bodyText), "LoginScreen / 'Admin Passcode' rendered after upstream Gmail failure!");
      assert.ok(!/connected gmail/i.test(bodyText), "Fake 'Connected Gmail' success shown despite failed login");
      assert.ok(imap.state.logins >= 1, "Mock Gimap never received LOGIN from UI-created connector");
      const me = await httpJson("/api/auth/me", { expectedStatus: 200 });
      assert.equal(me.json?.auth_mode, ctx.authMode, "Auth mode changed after upstream Gmail failure");
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "h4-01-gmail-app-password.png"), fullPage: false });

      // Google OAuth 2.0 tab: Client ID / Secret / Redirect URI visible directly when GOOGLE_CLIENT_ID unset
      const defaults = (await httpJson("/api/connectors", { expectedStatus: 200 })).json?.oauth_defaults || {};
      await modal.locator('button:has-text("Google OAuth 2.0")').click();
      await page.waitForTimeout(400);
      let oauthDetail = `google_client_id_configured=${defaults.google_client_id_configured}`;
      if (!defaults.google_client_id_configured) {
        for (const label of ["Google Client ID", "Google Client Secret", "Authorized Redirect URI"]) {
          assert.equal(
            await modal.locator(`label:has-text("${label}")`).first().isVisible(),
            true,
            `OAuth tab hides '${label}' even though GOOGLE_CLIENT_ID is not configured`
          );
        }
        const signInBtn = modal.locator('button:has-text("Sign in with Google")').first();
        assert.equal(await signInBtn.isDisabled(), true, "Sign in with Google should be disabled until a Client ID is entered");
        oauthDetail += ", Client ID/Secret/Redirect visible, Sign-in gated";
      }
      if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "h4-02-gmail-oauth-tab.png"), fullPage: false });

      await page.keyboard.press("Escape");
      await page.waitForTimeout(400);

      const reauthOnGmail = await page.evaluate((name) => {
        return Array.from(document.querySelectorAll('button[title="Reconnect Google Gmail account"]')).some(
          (b) => (b.textContent || "").includes("Re-authenticate") && (b.closest('[data-testid="connector-row"]')?.textContent || "").includes(name)
        );
      }, `Gmail (${probeEmail})`);
      assert.equal(reauthOnGmail, true, "Gmail connector card missing Re-authenticate button");

      assert.deepEqual(unauthorized, [], `Unexpected HTTP 401 responses: ${unauthorized.join(" | ")}`);
      assert.deepEqual(pageErrors, [], `Uncaught browser page errors: ${pageErrors.join(" | ")}`);
      return `inline App Password error + modal kept open + 0 LoginScreen + 0 HTTP 401, ${oauthDetail}, Gmail Re-authenticate OK`;
    } finally {
      await browser.close();
      imap.server.close();
      const list = await httpJson("/api/connectors").catch(() => null);
      for (const c of list?.json?.connectors || []) {
        if ((c.name || "").includes(h4Email) || c.config?.username === h4Email || (c.name || "").includes(probeEmail)) {
          await httpJson(`/api/connectors/${c.id}`, { method: "DELETE", expectedStatus: [200, 204] }).catch(() => {});
        }
      }
    }
  });
}

// ============================================================================
// Group 13: R3 — Workspace-Scoped Remote Agents, DAG Workflows & Scheduler
// ============================================================================
async function suiteR3AgentsWorkflowsScheduler() {
  log("\n=== 13. R3: Remote Agents, Task-Graph Workflows & Scheduler ===");

  async function pollRunDone(runId, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const detail = await httpJson(`/api/runs/${runId}`, { expectedStatus: 200 });
      const st = detail.json?.run?.status;
      if (st === "completed" || st === "failed" || st === "cancelled") {
        return detail.json;
      }
      await sleep(300);
    }
    throw new Error(`Timed out waiting for task_run ${runId} to finish`);
  }

  await runTest("Workspace-scoped brain_graph_agent executes using graph context (graph_hits > 0, disk_reads === 0)", async () => {
    assert.ok(ctx.wsSparkId, "Requires dev-laptop workspace from R1");
    const runRes = await httpJson("/api/agents/run", {
      method: "POST",
      body: {
        title: `Graph-First Review ${RUN_ID}`,
        project_id: ctx.projectId,
        workspace_id: ctx.wsSparkId,
        agent_type: "brain_graph_agent",
        prompt: "Inspect AuthPrincipal, verifyToken, and GraphIndex from the workspace code graph.",
        file_paths: ["src/auth.ts", "crates/core/lib.rs"],
        allow_disk_fallback: false,
      },
      expectedStatus: [200, 201],
    });
    const runId = runRes.json?.id || runRes.json?.run?.id;
    assert.ok(runId, `POST /api/agents/run missing id: ${runRes.text}`);

    const detail = await pollRunDone(runId);
    assert.equal(detail.run.status, "completed", `Agent run failed: ${JSON.stringify(detail.run)}`);
    assert.ok(detail.run.graph_hits > 0, `Expected graph_hits > 0, got ${detail.run.graph_hits}`);
    assert.equal(detail.run.disk_reads, 0, `Expected disk_reads === 0, got ${detail.run.disk_reads}`);
    assert.ok((detail.run.result_summary || "").length > 0, "Agent run missing result_summary");
    return `run=${runId.slice(0, 8)}, graph_hits=${detail.run.graph_hits}, disk_reads=${detail.run.disk_reads}`;
  });

  await runTest("Multi-step DAG workflow rejects cycles, runs parallel branches & propagates upstream outputs", async () => {
    assert.ok(ctx.wsSparkId, "Requires dev-laptop workspace from R1");

    // Cycle detection check
    await httpJson("/api/workflows", {
      method: "POST",
      body: {
        name: `Cyclic Invalid Workflow ${RUN_ID}`,
        project_id: ctx.projectId,
        workspace_id: ctx.wsSparkId,
        graph_spec: {
          nodes: [
            { key: "a", title: "A", node_type: "graph_query", depends_on: ["b"], config: {} },
            { key: "b", title: "B", node_type: "graph_query", depends_on: ["a"], config: {} },
          ],
          edges: [
            { from: "a", to: "b" },
            { from: "b", to: "a" },
          ],
        },
      },
      expectedStatus: 400,
    });

    const wfRes = await httpJson("/api/workflows", {
      method: "POST",
      body: {
        name: `Parallel Graph Audit DAG ${RUN_ID}`,
        description: "Parallel graph_query branches -> agent_task -> store_memory",
        project_id: ctx.projectId,
        workspace_id: ctx.wsSparkId,
        graph_spec: {
          nodes: [
            {
              key: "query_ts",
              title: "Query TS Symbols",
              node_type: "graph_query",
              depends_on: [],
              config: { query: "verifyToken", hops: 2 },
            },
            {
              key: "query_rust",
              title: "Query Rust Symbols",
              node_type: "graph_query",
              depends_on: [],
              config: { query: "GraphIndex", hops: 2 },
            },
            {
              key: "agent_synth",
              title: "Synthesize Graph Audit",
              node_type: "agent_task",
              depends_on: ["query_ts", "query_rust"],
              config: {
                agent_type: "brain_graph_agent",
                prompt: "Synthesize cross-language findings from query_ts and query_rust",
                file_paths: ["src/auth.ts", "crates/core/lib.rs"],
                allow_disk_fallback: false,
              },
            },
            {
              key: "persist_audit",
              title: "Persist Audit Memory",
              node_type: "store_memory",
              depends_on: ["agent_synth"],
              config: { topic: `workflow-audit-${RUN_ID}` },
            },
          ],
          edges: [
            { from: "query_ts", to: "agent_synth" },
            { from: "query_rust", to: "agent_synth" },
            { from: "agent_synth", to: "persist_audit" },
          ],
        },
      },
      expectedStatus: [200, 201],
    });
    const wf = wfRes.json?.workflow || wfRes.json;
    assert.ok(wf?.id, `POST /api/workflows missing id: ${wfRes.text}`);
    ctx.workflowId = wf.id;

    const runRes = await httpJson(`/api/workflows/${ctx.workflowId}/run`, {
      method: "POST",
      body: {
        prompt: `Run full DAG audit ${RUN_ID}`,
        project_id: ctx.projectId,
        workspace_id: ctx.wsSparkId,
      },
      expectedStatus: [200, 201],
    });
    const runId = runRes.json?.id || runRes.json?.run?.id;
    assert.ok(runId, `POST /api/workflows/:id/run missing id: ${runRes.text}`);

    const detail = await pollRunDone(runId);
    assert.equal(detail.run.status, "completed", `Workflow run failed: ${JSON.stringify(detail.run)}`);
    assert.equal(detail.nodes.length, 4, `Expected 4 task_run_nodes, got ${detail.nodes.length}`);
    for (const node of detail.nodes) {
      assert.equal(node.status, "completed", `Node ${node.node_key} status=${node.status} error=${node.error}`);
    }
    const agentNode = detail.nodes.find((n) => n.node_key === "agent_synth");
    assert.ok(agentNode && agentNode.graph_hits > 0 && agentNode.disk_reads === 0, `agent_synth metrics invalid: ${JSON.stringify(agentNode)}`);

    const runsList = await httpJson(`/api/runs?workspace_id=${encodeURIComponent(ctx.wsSparkId)}`, { expectedStatus: 200 });
    assert.ok((runsList.json?.runs || []).some((r) => r.id === runId), "GET /api/runs missing workflow run");

    // Verify run cancellation endpoint on a fresh workflow run
    const cancelTarget = await httpJson(`/api/workflows/${ctx.workflowId}/run`, {
      method: "POST",
      body: { prompt: `Cancel probe ${RUN_ID}`, project_id: ctx.projectId, workspace_id: ctx.wsSparkId },
      expectedStatus: [200, 201],
    });
    const cancelRunId = cancelTarget.json?.id || cancelTarget.json?.run?.id;
    assert.ok(cancelRunId, "Missing cancelTarget run id");
    await httpJson(`/api/runs/${cancelRunId}/cancel`, { method: "POST", expectedStatus: 200 });
    const afterCancel = await pollRunDone(cancelRunId);
    assert.ok(
      ["cancelled", "completed", "failed"].includes(afterCancel.run.status),
      `Unexpected status after cancel: ${afterCancel.run.status}`
    );

    // Regression: transitive DAG skip propagation (A -> B -> C where A fails -> both B and C must be 'skipped')
    const failWfRes = await httpJson("/api/workflows", {
      method: "POST",
      body: {
        name: `Transitive Skip Propagation DAG ${RUN_ID}`,
        project_id: ctx.projectId,
        workspace_id: ctx.wsSparkId,
        graph_spec: {
          nodes: [
            {
              key: "step_a",
              title: "Failing Root Step",
              node_type: "shell_cmd",
              depends_on: [],
              config: { command: "exit 1" },
            },
            {
              key: "step_b",
              title: "Direct Dependent",
              node_type: "graph_query",
              depends_on: ["step_a"],
              config: { query: "verifyToken" },
            },
            {
              key: "step_c",
              title: "Transitive Dependent",
              node_type: "store_memory",
              depends_on: ["step_b"],
              config: { topic: `skip-probe-${RUN_ID}` },
            },
          ],
          edges: [
            { from: "step_a", to: "step_b" },
            { from: "step_b", to: "step_c" },
          ],
        },
      },
      expectedStatus: [200, 201],
    });
    const failWf = failWfRes.json?.workflow || failWfRes.json;
    assert.ok(failWf?.id, `Failed creating skip-propagation workflow: ${failWfRes.text}`);
    const failRunRes = await httpJson(`/api/workflows/${failWf.id}/run`, {
      method: "POST",
      body: { project_id: ctx.projectId, workspace_id: ctx.wsSparkId },
      expectedStatus: [200, 201],
    });
    const failRunId = failRunRes.json?.id || failRunRes.json?.run?.id;
    assert.ok(failRunId, "Missing failRunId");
    const failDetail = await pollRunDone(failRunId);
    assert.equal(failDetail.run.status, "failed", `Expected overall run status=failed, got ${failDetail.run.status}`);
    const statusByKey = Object.fromEntries((failDetail.nodes || []).map((n) => [n.node_key, n.status]));
    assert.equal(statusByKey.step_a, "failed", `Expected step_a=failed: ${JSON.stringify(statusByKey)}`);
    assert.equal(statusByKey.step_b, "skipped", `Expected step_b=skipped: ${JSON.stringify(statusByKey)}`);
    assert.equal(statusByKey.step_c, "skipped", `Expected transitive step_c=skipped (not pending): ${JSON.stringify(statusByKey)}`);

    return `4/4 DAG nodes completed, cancel OK, transitive skip A->B->C verified`;
  });

  await runTest("PATCH /api/workflows/{id} updates workflow name & graph_spec in-place, rejects DAG cycles (400), and runs cleanly", async () => {
    assert.ok(ctx.wsSparkId, "Requires dev-laptop workspace from R1");

    const createRes = await httpJson("/api/workflows", {
      method: "POST",
      body: {
        name: `Editable Visual Workflow ${RUN_ID}`,
        description: "Initial 1-step workflow before in-place edit",
        project_id: ctx.projectId,
        workspace_id: ctx.wsSparkId,
        graph_spec: {
          nodes: [
            {
              key: "step_1",
              title: "Initial Graph Query",
              node_type: "graph_query",
              depends_on: [],
              config: { query: "verifyToken", hops: 1 },
            },
          ],
          edges: [],
        },
      },
      expectedStatus: [200, 201],
    });
    const createdWf = createRes.json?.workflow || createRes.json;
    assert.ok(createdWf?.id, `Failed creating editable workflow: ${createRes.text}`);

    // 1. Reject DAG cycle on PATCH with HTTP 400
    await httpJson(`/api/workflows/${createdWf.id}`, {
      method: "PATCH",
      body: {
        graph_spec: {
          nodes: [
            { key: "n1", title: "Step 1", node_type: "graph_query", depends_on: ["n2"], config: { query: "a" } },
            { key: "n2", title: "Step 2", node_type: "graph_query", depends_on: ["n1"], config: { query: "b" } },
          ],
          edges: [
            { from: "n1", to: "n2" },
            { from: "n2", to: "n1" },
          ],
        },
      },
      expectedStatus: 400,
    });

    // 2. Valid in-place PATCH updating name, description & 2-step DAG
    const updatedName = `Updated Visual Workflow Studio ${RUN_ID}`;
    const patchRes = await httpJson(`/api/workflows/${createdWf.id}`, {
      method: "PATCH",
      body: {
        name: updatedName,
        description: "Updated in-place via PATCH /api/workflows/:id",
        graph_spec: {
          nodes: [
            {
              key: "lookup_code",
              title: "Search Code Graph",
              node_type: "graph_query",
              depends_on: [],
              config: { query: "GraphIndex", hops: 2 },
            },
            {
              key: "save_summary",
              title: "Save Studio Summary",
              node_type: "store_memory",
              depends_on: ["lookup_code"],
              config: { topic: `workflow-patch-${RUN_ID}` },
            },
          ],
          edges: [{ from: "lookup_code", to: "save_summary" }],
        },
      },
      expectedStatus: 200,
    });
    const patchedWf = patchRes.json?.workflow || patchRes.json;
    assert.equal(patchedWf?.id, createdWf.id, "PATCH changed workflow ID");
    assert.equal(patchedWf?.name, updatedName, `PATCH name mismatch: ${patchRes.text}`);
    assert.equal((patchedWf?.graph_spec?.nodes || []).length, 2, "PATCH did not update graph_spec nodes");

    // 3. Execute updated workflow & verify both updated steps complete
    const runRes = await httpJson(`/api/workflows/${createdWf.id}/run`, {
      method: "POST",
      body: { prompt: `Execute updated workflow ${RUN_ID}`, project_id: ctx.projectId, workspace_id: ctx.wsSparkId },
      expectedStatus: [200, 201],
    });
    const runId = runRes.json?.id || runRes.json?.run?.id;
    assert.ok(runId, "Missing run id after PATCH");
    const runDetail = await pollRunDone(runId);
    assert.equal(runDetail.run.status, "completed", `Patched workflow run failed: ${JSON.stringify(runDetail.run)}`);
    assert.equal(runDetail.nodes.length, 2, `Expected 2 nodes in patched workflow run, got ${runDetail.nodes.length}`);

    return `cycle 400 rejected, PATCH updated to 2-step DAG & completed cleanly`;
  });

  await runTest("Scheduled task manual trigger + automatic interval scheduler execution (+ cleanup)", async () => {
    assert.ok(ctx.workflowId && ctx.wsSparkId, "Requires workflow and workspace");

    const schedRes = await httpJson("/api/schedules", {
      method: "POST",
      body: {
        name: `E2E Interval Schedule ${RUN_ID}`,
        description: "Automated task-graph trigger verification",
        project_id: ctx.projectId,
        workspace_id: ctx.wsSparkId,
        workflow_id: ctx.workflowId,
        schedule_kind: "interval",
        interval_seconds: 5,
        task_template: {
          agent_type: "brain_graph_agent",
          title: `Scheduled Graph Check ${RUN_ID}`,
          prompt: "Verify scheduled graph check",
        },
        enabled: true,
      },
      expectedStatus: [200, 201],
    });
    const sched = schedRes.json?.schedule || schedRes.json;
    assert.ok(sched?.id, `POST /api/schedules missing id: ${schedRes.text}`);
    assert.ok(sched.next_run_at, `Expected next_run_at to be populated on create: ${schedRes.text}`);
    ctx.scheduleId = sched.id;

    try {
      // 1. Manual trigger
      const trigRes = await httpJson(`/api/schedules/${ctx.scheduleId}/trigger`, {
        method: "POST",
        expectedStatus: [200, 201],
      });
      const trigRunId = trigRes.json?.run?.id;
      assert.ok(trigRunId, `Trigger response missing run.id: ${trigRes.text}`);
      assert.ok((trigRes.json?.schedule?.run_count ?? 0) >= 1, "Schedule run_count did not increment on trigger");
      await pollRunDone(trigRunId);

      // 2. Wait up to 20s for automatic background scheduler loop (10s poll + 5s interval)
      const deadline = Date.now() + 20000;
      let autoFired = false;
      let latestSched = null;
      while (Date.now() < deadline) {
        const listRes = await httpJson("/api/schedules", { expectedStatus: 200 });
        const schedules = Array.isArray(listRes.json) ? listRes.json : listRes.json?.schedules || [];
        latestSched = schedules.find((s) => s.id === ctx.scheduleId);
        if (latestSched && latestSched.run_count >= 2 && latestSched.last_run_id !== trigRunId) {
          autoFired = true;
          break;
        }
        await sleep(1000);
      }
      assert.ok(
        autoFired,
        `Scheduler did not automatically fire within 20s. Latest schedule: ${JSON.stringify(latestSched)}`
      );

      // Verify auto-fired run completes
      const autoDetail = await pollRunDone(latestSched.last_run_id);
      assert.equal(autoDetail.run.status, "completed", `Auto-scheduled run failed: ${JSON.stringify(autoDetail.run)}`);

      return `manual trigger + auto-scheduler fired (run_count=${latestSched.run_count})`;
    } finally {
      // Disable & delete test schedule so it does not keep firing every 5s
      await httpJson(`/api/schedules/${ctx.scheduleId}`, {
        method: "DELETE",
        expectedStatus: [200, 204],
      }).catch(() => {});
    }
  });

  await runTest("R6: Workflow providers catalog (secret redaction + CLI detection), test-step (db_query, {{...}} interpolation, condition_router), and bulk-delete", async () => {
    const cleanupProviderIds = [];
    const cleanupWorkflowIds = [];
    const rawApiKey = `sk-e2e-secret-${RUN_ID}-do-not-leak`;

    try {
      // 1. GET /api/workflow-providers catalog + secret redaction lifecycle
      const cat0 = await httpJson("/api/workflow-providers", { expectedStatus: 200 });
      assert.ok(Array.isArray(cat0.json?.providers), "providers must be an array");
      assert.ok(Array.isArray(cat0.json?.env_providers), "env_providers must be an array");
      assert.ok(Array.isArray(cat0.json?.local_servers), "local_servers must be an array");
      assert.ok(Array.isArray(cat0.json?.detected_clis), "detected_clis must be an array");
      const cliNames = cat0.json.detected_clis.map((c) => c.name);
      assert.ok(cliNames.includes("claude"), `detected_clis missing claude: ${cliNames.join(",")}`);
      assert.ok(cliNames.includes("ollama"), `detected_clis missing ollama: ${cliNames.join(",")}`);

      const createProv = await httpJson("/api/workflow-providers", {
        method: "POST",
        body: {
          name: `E2E Provider ${RUN_ID}`,
          provider_kind: "openai",
          default_model: "gpt-4o-mini",
          api_key: rawApiKey,
          extra_headers: { "X-Secret-Header": rawApiKey },
        },
        expectedStatus: [200, 201],
      });
      const prov = createProv.json?.provider || createProv.json;
      assert.ok(prov?.id, `POST /api/workflow-providers missing id: ${createProv.text}`);
      cleanupProviderIds.push(prov.id);
      assert.equal(prov.has_api_key, true, "Expected has_api_key=true");
      assert.equal(prov.api_key, "***", "Expected redacted api_key='***'");
      assert.ok(!createProv.text.includes(rawApiKey), "Raw API key leaked in POST /api/workflow-providers");

      // PATCH with "***" preserves secret
      const patchProv = await httpJson(`/api/workflow-providers/${prov.id}`, {
        method: "PATCH",
        body: { default_model: "gpt-4.1-mini", api_key: "***" },
        expectedStatus: 200,
      });
      const patched = patchProv.json?.provider || patchProv.json;
      assert.equal(patched?.has_api_key, true, "PATCH with '***' lost stored api_key");
      assert.equal(patched?.default_model, "gpt-4.1-mini");
      assert.ok(!patchProv.text.includes(rawApiKey), "Raw API key leaked in PATCH /api/workflow-providers");

      const cat1 = await httpJson("/api/workflow-providers", { expectedStatus: 200 });
      assert.ok(!cat1.text.includes(rawApiKey), "Raw API key leaked in GET /api/workflow-providers");

      // 2. POST /api/workflows/test-step: db_query against brain_postgres
      const dbStep = await httpJson("/api/workflows/test-step", {
        method: "POST",
        body: {
          node: {
            key: "count_wf",
            title: "Count Workflows",
            node_type: "db_query",
            config: {
              db_kind: "brain_postgres",
              read_only: true,
              sql: "SELECT count(*)::int AS total_workflows FROM workflows",
            },
          },
        },
        expectedStatus: 200,
      });
      assert.equal(dbStep.json?.ok, true, `test-step db_query failed: ${dbStep.text}`);
      assert.equal(dbStep.json?.output?.row_count, 1, `Expected 1 row from db_query: ${dbStep.text}`);
      const totalWf = dbStep.json?.output?.rows?.[0]?.total_workflows;
      assert.equal(typeof totalWf, "number", `Expected integer total_workflows: ${dbStep.text}`);

      // 3. POST /api/workflows/test-step: transform_json with {{...}} & {{previous.*}} interpolation
      const interpStep = await httpJson("/api/workflows/test-step", {
        method: "POST",
        body: {
          prompt: `audit-${RUN_ID}`,
          input: { env: "staging" },
          mock_upstream: {
            count_wf: { output: `${totalWf} workflows`, rows: [{ total_workflows: totalWf }] },
          },
          node: {
            key: "fmt",
            title: "Format Digest",
            node_type: "transform_json",
            depends_on: ["count_wf"],
            config: {
              mode: "template",
              template: "prompt={{prompt}} env={{input.env}} count={{count_wf.rows.0.total_workflows}} prev={{previous.output}}",
            },
          },
        },
        expectedStatus: 200,
      });
      assert.equal(interpStep.json?.ok, true, `test-step transform_json failed: ${interpStep.text}`);
      assert.equal(
        interpStep.json?.output?.output,
        `prompt=audit-${RUN_ID} env=staging count=${totalWf} prev=${totalWf} workflows`
      );

      // 4. POST /api/workflows/test-step: condition_router true & false evaluation
      const condTrue = await httpJson("/api/workflows/test-step", {
        method: "POST",
        body: {
          mock_upstream: { count_wf: { rows: [{ total_workflows: 5 }] } },
          node: {
            key: "gate",
            node_type: "condition_router",
            config: { left: "{{count_wf.rows.0.total_workflows}}", operator: "gt", right: "0" },
          },
        },
        expectedStatus: 200,
      });
      assert.equal(condTrue.json?.ok, true, `condition_router true failed: ${condTrue.text}`);
      assert.equal(condTrue.json?.output?.matched, true);
      assert.equal(condTrue.json?.output?.branch, "true");

      const condFalse = await httpJson("/api/workflows/test-step", {
        method: "POST",
        body: {
          mock_upstream: { count_wf: { rows: [{ total_workflows: 5 }] } },
          node: {
            key: "gate",
            node_type: "condition_router",
            config: { left: "{{count_wf.rows.0.total_workflows}}", operator: "gt", right: "999" },
          },
        },
        expectedStatus: 200,
      });
      assert.equal(condFalse.json?.ok, true, `condition_router false failed: ${condFalse.text}`);
      assert.equal(condFalse.json?.output?.matched, false);
      assert.equal(condFalse.json?.output?.branch, "false");

      // 5. POST /api/workflows/bulk-delete (+ category & tags persistence)
      for (const suffix of ["A", "B"]) {
        const res = await httpJson("/api/workflows", {
          method: "POST",
          body: {
            name: `Bulk Delete Probe ${suffix} ${RUN_ID}`,
            category: "data",
            tags: ["e2e", `bulk-${suffix}`],
            graph_spec: {
              nodes: [{ key: "n1", title: "Step 1", node_type: "graph_query", depends_on: [], config: { query: "test" } }],
              edges: [],
            },
          },
          expectedStatus: [200, 201],
        });
        const wf = res.json?.workflow || res.json;
        assert.ok(wf?.id, `Failed creating bulk-delete workflow ${suffix}`);
        assert.equal(wf.category, "data");
        assert.deepEqual(wf.tags, ["e2e", `bulk-${suffix}`]);
        cleanupWorkflowIds.push(wf.id);
      }

      const bulkRes = await httpJson("/api/workflows/bulk-delete", {
        method: "POST",
        body: { ids: cleanupWorkflowIds },
        expectedStatus: 200,
      });
      assert.equal(bulkRes.json?.deleted_count, 2, `Expected deleted_count=2: ${bulkRes.text}`);
      for (const wid of cleanupWorkflowIds) {
        await httpJson(`/api/workflows/${wid}`, { expectedStatus: 404 });
      }
      cleanupWorkflowIds.length = 0;

      return `providers redaction + db_query (${totalWf} rows) + {{...}} interpolation + condition_router (T/F) + bulk-delete (2) OK`;
    } finally {
      for (const pid of cleanupProviderIds) {
        await httpJson(`/api/workflow-providers/${pid}`, { method: "DELETE", expectedStatus: [200, 204] }).catch(() => {});
      }
      if (cleanupWorkflowIds.length > 0) {
        await httpJson("/api/workflows/bulk-delete", {
          method: "POST",
          body: { ids: cleanupWorkflowIds },
          expectedStatus: 200,
        }).catch(() => {});
      }
    }
  });
}

// ============================================================================
// Group 14: R4 — Connectors, Secret Redaction, Typed Ingestion & Live MCP Sync
// ============================================================================
function resolveMockHostForBrain() {
  if (process.env.MOCK_HOST_IP) return process.env.MOCK_HOST_IP;
  if (!SKIP_DOCKER_PSQL) {
    try {
      const cid = execFileSync("docker", ["compose", "ps", "-q", "brain"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (cid) {
        const gw = execFileSync(
          "docker",
          ["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}", cid],
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
        ).trim();
        if (gw) return gw;
      }
    } catch {
      // fallback below
    }
  }
  return "127.0.0.1";
}

// Plain-TCP mock IMAP server mimicking Gmail rejecting a regular Google account password
async function startMockGimapRejectServer() {
  const state = { logins: 0 };
  const server = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.write("* OK Gimap ready for requests from 127.0.0.1\r\n");
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\r\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const tag = line.split(" ")[0] || "*";
        if (/^\S+\s+LOGIN\s/i.test(line)) {
          state.logins += 1;
          sock.write(
            `${tag} NO [ALERT] Application-specific password required: https://support.google.com/accounts/answer/185833 (Failure)\r\n`
          );
        } else if (/^\S+\s+LOGOUT/i.test(line)) {
          sock.write(`* BYE LOGOUT Requested\r\n${tag} OK 73 good day (Success)\r\n`);
          sock.end();
        } else {
          sock.write(`${tag} BAD Unexpected command\r\n`);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve));
  return { server, port: server.address().port, host: resolveMockHostForBrain(), state };
}

async function suiteR4ConnectorsAndIngestion() {
  log("\n=== 14. R4: Email, Plaud & MCP Connectors, Secret Redaction & Typed Ingestion ===");

  await runTest("Connectors CRUD redacts secrets on POST/GET/PATCH (IMAP, Gmail, MBOX, Plaud, MCP)", async () => {
    const rawImapSecret = `imap-super-secret-${RUN_ID}`;
    const rawGmailRefresh = `gmail-refresh-secret-${RUN_ID}`;
    const rawPlaudKey = `plaud-api-secret-${RUN_ID}`;
    const rawMcpToken = `mcp-bearer-secret-${RUN_ID}`;

    const defs = [
      {
        name: `E2E IMAP ${RUN_ID}`,
        connector_type: "email_imap",
        topic_slug: `email-e2e-${RUN_ID}`,
        enabled: false,
        config: { host: "imap.example.com", port: 993, tls: true, username: "alice@example.com", password: rawImapSecret },
      },
      {
        name: `E2E Gmail ${RUN_ID}`,
        connector_type: "email_gmail",
        topic_slug: `email-e2e-${RUN_ID}`,
        enabled: false,
        config: { client_id: "cid-123", client_secret: `csec-${RUN_ID}`, refresh_token: rawGmailRefresh },
      },
      {
        name: `E2E MBOX ${RUN_ID}`,
        connector_type: "email_mbox",
        topic_slug: `email-e2e-${RUN_ID}`,
        enabled: false,
        config: { label: "archive-mbox" },
      },
      {
        name: `E2E Plaud ${RUN_ID}`,
        connector_type: "plaud",
        topic_slug: `plaud-e2e-${RUN_ID}`,
        enabled: false,
        config: { api_url: "https://api.plaud.example/v1/recordings", api_key: rawPlaudKey },
      },
      {
        name: `E2E MCP ${RUN_ID}`,
        connector_type: "mcp_source",
        topic_slug: `mcp-e2e-${RUN_ID}`,
        enabled: false,
        config: { mcp_url: "http://127.0.0.1:9999/mcp", bearer_token: rawMcpToken },
      },
    ];

    for (const def of defs) {
      const res = await httpJson("/api/connectors", {
        method: "POST",
        body: def,
        expectedStatus: [200, 201],
      });
      const conn = res.json?.connector || res.json;
      assert.ok(conn?.id, `POST /api/connectors failed: ${res.text}`);
      ctx.connectorIds.push(conn.id);
      for (const secret of [rawImapSecret, rawGmailRefresh, rawPlaudKey, rawMcpToken, `csec-${RUN_ID}`]) {
        assert.ok(!res.text.includes(secret), `Secret leaked in POST /api/connectors response!`);
      }
    }

    const listRes = await httpJson("/api/connectors", { expectedStatus: 200 });
    for (const secret of [rawImapSecret, rawGmailRefresh, rawPlaudKey, rawMcpToken, `csec-${RUN_ID}`]) {
      assert.ok(!listRes.text.includes(secret), `Secret leaked in GET /api/connectors response!`);
    }
    const listArr = Array.isArray(listRes.json) ? listRes.json : listRes.json?.connectors || [];
    const imapConn = listArr.find((c) => c.id === ctx.connectorIds[0]);
    assert.equal(imapConn?.config?.password, "***", `Expected redacted password='***', got ${JSON.stringify(imapConn?.config)}`);

    // PATCH preserving masked password
    const patchRes = await httpJson(`/api/connectors/${ctx.connectorIds[0]}`, {
      method: "PATCH",
      body: {
        name: `E2E IMAP Updated ${RUN_ID}`,
        config: { host: "imap2.example.com", port: 993, password: "***" },
      },
      expectedStatus: 200,
    });
    assert.ok(!patchRes.text.includes(rawImapSecret), "Secret leaked in PATCH /api/connectors response!");
    const patchedConn = patchRes.json?.connector || patchRes.json;
    assert.equal(patchedConn?.config?.password, "***", "Masked secret did not remain redacted after PATCH");

    return `5 connector types created, secrets redacted across POST/GET/PATCH`;
  });

  await runTest("Connector catalog and mapped custom JSON input, duplicate detection and pause", async () => {
    const inventory = (await httpJson("/api/connectors", { expectedStatus: 200 })).json;
    const custom = inventory.catalog.find((entry) => entry.connector_type === "custom");
    assert.equal(custom.mode, "push");
    assert.ok(custom.fields.some((field) => field.key === "content_path"));
    await httpJson("/api/connectors", {
      method: "POST", expectedStatus: 400, body: { name: "Invalid", connector_type: "custom:../invalid" },
    });
    const created = await httpJson("/api/connectors", {
      method: "POST", expectedStatus: 201, body: {
        name: `Ticket feed ${RUN_ID}`, connector_type: "custom:tickets",
        topic_slug: `tickets-${RUN_ID}`, config: { content_path: "issue.body", title_path: "issue.title" },
      },
    });
    const url = `/api/connectors/${created.json.id}`;
    const record = { id: 42, issue: { title: "Example", body: `Issue ${RUN_ID}` } };
    try {
      await httpJson(`${url}/sync`, { method: "POST", expectedStatus: 400 });
      await httpJson(`${url}/ingest`, { method: "POST", body: [record, {}], expectedStatus: 400 });
      const first = await httpJson(`${url}/ingest`, { method: "POST", body: [record], expectedStatus: 200 });
      assert.equal(first.json.memories_created, 1);
      assert.equal(first.json.connector_type, "custom:tickets");
      const second = await httpJson(`${url}/ingest`, { method: "POST", body: record, expectedStatus: 200 });
      assert.equal(second.json.memories_skipped, 1);
      const runs = (await httpJson(`${url}/runs`, { expectedStatus: 200 })).json.runs;
      assert.deepEqual(runs.map((r) => r.status), ["completed", "completed", "failed"]);
      await httpJson(url, { method: "PATCH", body: { enabled: false }, expectedStatus: 200 });
      await httpJson(`${url}/ingest`, { method: "POST", body: record, expectedStatus: 400 });
    } finally {
      await httpJson(url, { method: "DELETE", expectedStatus: [200, 204] });
    }
  });

  await runTest("MIME file originals are recoverable after repeated connector ingestion", async () => {
    const data = Buffer.from([0, 0xff, 10, 13, 1, 2, 3]);
    const content = [
      "From: QA <qa@example.com>", "To: Receiver <user@example.com>", "Subject: File test",
      `Message-ID: <asset-${RUN_ID}@example.com>`, "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="file-boundary"', "",
      "--file-boundary", "Content-Type: text/plain", "", "The file is attached.",
      "--file-boundary", "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="original.bin"', "Content-Transfer-Encoding: base64", "",
      data.toString("base64"), "--file-boundary--", "",
    ].join("\r\n");
    const ingest = async () => (await httpJson("/api/ingest/email", {
      method: "POST", body: { format: "eml", content, topic: "files-" + RUN_ID }, expectedStatus: 201,
    })).json;
    const result = await ingest();
    assert.equal((await ingest()).memories_skipped, 1);
    const files = (await httpJson(`/api/memories/${result.memory_ids[0]}/attachments`, { expectedStatus: 200 })).json.attachments;
    assert.equal(files.length, 1);
    assert.equal(files[0].name, "original.bin");
    const res = await fetch(`${BRAIN_URL}/api/attachments/${files[0].id}`, { headers: authHeaders() });
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), data);
  });

  await runTest("Ingest MBOX, EML, Plaud & MCP fixtures + verify deduplication on re-ingest", async () => {
    const mboxRaw = fs.readFileSync(path.join(__dirname, "fixtures", "sample-emails.mbox"), "utf8");
    const emlRaw = fs.readFileSync(path.join(__dirname, "fixtures", "sample-email.eml"), "utf8");
    const plaudJson = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "sample-plaud.json"), "utf8"));
    const mcpJson = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "sample-mcp-items.json"), "utf8"));

    // Make external_ids unique per RUN_ID only if needed? No — fixtures test real deduplication across re-ingest!
    const mboxTopic = `email-mbox-${RUN_ID}`;
    const mboxRes1 = await httpJson("/api/ingest/email", {
      method: "POST",
      body: { format: "mbox", content: mboxRaw, topic: mboxTopic },
      expectedStatus: [200, 201],
    });
    assert.equal(mboxRes1.json?.items_processed, 3, `Expected 3 MBOX emails processed: ${mboxRes1.text}`);
    assert.ok(
      mboxRes1.json.memories_created + mboxRes1.json.memories_skipped === 3,
      `Unexpected MBOX counts: ${mboxRes1.text}`
    );

    // Re-ingest exact same MBOX -> 0 created, 3 skipped!
    const mboxRes2 = await httpJson("/api/ingest/email", {
      method: "POST",
      body: { format: "mbox", content: mboxRaw, topic: mboxTopic },
      expectedStatus: [200, 201],
    });
    assert.equal(mboxRes2.json?.memories_created, 0, `Duplicate MBOX re-ingest created memories: ${mboxRes2.text}`);
    assert.equal(mboxRes2.json?.memories_skipped, 3, `Duplicate MBOX re-ingest expected 3 skipped: ${mboxRes2.text}`);

    // Single EML
    const emlRes1 = await httpJson("/api/ingest/email", {
      method: "POST",
      body: { format: "eml", content: emlRaw, topic: `email-eml-${RUN_ID}` },
      expectedStatus: [200, 201],
    });
    assert.equal(emlRes1.json?.items_processed, 1, `Expected 1 EML processed: ${emlRes1.text}`);

    // Plaud fixture + duplicate check
    const plaudRes1 = await httpJson("/api/ingest/plaud", {
      method: "POST",
      body: { recording: plaudJson, topic: `plaud-${RUN_ID}` },
      expectedStatus: [200, 201],
    });
    assert.equal(plaudRes1.json?.items_processed, 1, `Expected 1 Plaud recording processed: ${plaudRes1.text}`);

    const plaudRes2 = await httpJson("/api/ingest/plaud", {
      method: "POST",
      body: { recording: plaudJson, topic: `plaud-${RUN_ID}` },
      expectedStatus: [200, 201],
    });
    assert.equal(plaudRes2.json?.memories_created, 0, `Duplicate Plaud re-ingest created memory: ${plaudRes2.text}`);
    assert.equal(plaudRes2.json?.memories_skipped, 1, `Duplicate Plaud re-ingest expected 1 skipped: ${plaudRes2.text}`);

    // MCP items fixture + duplicate check
    const mcpRes1 = await httpJson("/api/ingest/mcp", {
      method: "POST",
      body: { source_name: mcpJson.source_name, items: mcpJson.items, topic: `mcp-${RUN_ID}` },
      expectedStatus: [200, 201],
    });
    assert.equal(mcpRes1.json?.items_processed, 2, `Expected 2 MCP items processed: ${mcpRes1.text}`);

    const mcpRes2 = await httpJson("/api/ingest/mcp", {
      method: "POST",
      body: { source_name: mcpJson.source_name, items: mcpJson.items, topic: `mcp-${RUN_ID}` },
      expectedStatus: [200, 201],
    });
    assert.equal(mcpRes2.json?.memories_created, 0, `Duplicate MCP re-ingest created memory: ${mcpRes2.text}`);
    assert.equal(mcpRes2.json?.memories_skipped, 2, `Duplicate MCP re-ingest expected 2 skipped: ${mcpRes2.text}`);

    // Regression: 8 concurrent duplicate Plaud requests with the same recording_id must return 0 HTTP 500s and store 1 row
    const burstRecId = `plaud-burst-${RUN_ID}`;
    const burstPayload = {
      ...plaudJson,
      recording_id: burstRecId,
      title: `Concurrent Burst Recording ${RUN_ID}`,
      summary: `Concurrent deduplication probe ${burstRecId}`,
    };
    const burstResponses = await Promise.all(
      Array.from({ length: 8 }, () =>
        httpJson("/api/ingest/plaud", {
          method: "POST",
          body: { recording: burstPayload, topic: `plaud-burst-${RUN_ID}` },
          expectedStatus: [200, 201],
        })
      )
    );
    const totalCreated = burstResponses.reduce((acc, r) => acc + (r.json?.memories_created ?? 0), 0);
    const totalSkipped = burstResponses.reduce((acc, r) => acc + (r.json?.memories_skipped ?? 0), 0);
    assert.equal(totalCreated, 1, `Concurrent Plaud burst created=${totalCreated} (expected 1)`);
    assert.equal(totalSkipped, 7, `Concurrent Plaud burst skipped=${totalSkipped} (expected 7)`);
    if (!SKIP_DOCKER_PSQL) {
      const dbCount = Number.parseInt(
        runDockerPsql(`SELECT count(*) FROM memories WHERE memory_type = 'plaud' AND external_id = '${burstRecId}';`),
        10
      );
      assert.equal(dbCount, 1, `Concurrent Plaud burst DB row count=${dbCount} (expected 1)`);
    }

    return `MBOX(3), EML(1), Plaud(1), MCP(2) + 8x concurrent Plaud dedup burst verified`;
  });

  await runTest("Live local mock HTTP MCP server sync via /api/ingest/mcp (fetch_live) & /api/connectors/:id/sync", async () => {
    const liveItemId = `mock-live-mcp-${RUN_ID}`;
    const expectedBearer = `mock-mcp-token-${RUN_ID}`;

    const server = http.createServer((req, res) => {
      if (req.url !== "/mcp" || req.method !== "POST") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.headers["authorization"] !== `Bearer ${expectedBearer}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      let rawBody = "";
      req.on("data", (chunk) => {
        rawBody += chunk.toString("utf8");
      });
      req.on("end", () => {
        const rpc = JSON.parse(rawBody || "{}");
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Mcp-Session-Id", `mock-sess-${RUN_ID}`);
        if (rpc.method === "initialize") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { resources: {}, tools: {} },
                serverInfo: { name: "mock-external-mcp", version: "1.0.0" },
              },
            })
          );
          return;
        }
        if (rpc.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (rpc.method === "resources/list") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                resources: [
                  {
                    uri: `mcp://mock-external/${liveItemId}`,
                    name: `Live MCP Note ${RUN_ID}`,
                    mimeType: "text/plain",
                  },
                ],
              },
            })
          );
          return;
        }
        if (rpc.method === "resources/read") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                contents: [
                  {
                    uri: rpc.params?.uri || `mcp://mock-external/${liveItemId}`,
                    mimeType: "text/plain",
                    text: `Live Streamable HTTP MCP resource payload ${RUN_ID} confirming end-to-end connector sync.`,
                  },
                ],
              },
            })
          );
          return;
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
      });
    });

    await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve));
    const addr = server.address();
    const hostIp = resolveMockHostForBrain();
    const mockUrl = `http://${hostIp}:${addr.port}/mcp`;

    let liveConnId = null;
    try {
      const liveIngest = await httpJson("/api/ingest/mcp", {
        method: "POST",
        body: {
          source_name: `mock-live-${RUN_ID}`,
          mcp_url: mockUrl,
          bearer_token: expectedBearer,
          fetch_live: true,
          topic: `mcp-live-${RUN_ID}`,
        },
        expectedStatus: [200, 201],
      });
      assert.ok((liveIngest.json?.items_processed ?? 0) >= 1, `Live MCP ingest processed 0 items: ${liveIngest.text}`);
      assert.ok((liveIngest.json?.memories_created ?? 0) >= 1, `Live MCP ingest created 0 memories: ${liveIngest.text}`);

      // Also test connector sync endpoint against same live server
      const connRes = await httpJson("/api/connectors", {
        method: "POST",
        body: {
          name: `Live Mock MCP Connector ${RUN_ID}`,
          connector_type: "mcp_source",
          topic_slug: `mcp-live-${RUN_ID}`,
          enabled: true,
          config: { mcp_url: mockUrl, bearer_token: expectedBearer },
        },
        expectedStatus: [200, 201],
      });
      liveConnId = connRes.json?.id || connRes.json?.connector?.id;
      assert.ok(liveConnId, "Failed to create live mock MCP connector");
      ctx.connectorIds.push(liveConnId);

      const syncRun = await httpJson(`/api/connectors/${liveConnId}/sync`, {
        method: "POST",
        expectedStatus: [200, 201],
      });
      assert.equal(syncRun.json?.status, "completed", `Connector sync did not complete: ${syncRun.text}`);

      const runsHistory = await httpJson(`/api/connectors/${liveConnId}/runs`, { expectedStatus: 200 });
      assert.ok((runsHistory.json?.runs || []).length >= 1, "GET /api/connectors/:id/runs missing sync run");

      return `live HTTP MCP fetch_live + connector sync verified via ${mockUrl}`;
    } finally {
      server.close();
      // Clean up test connectors created during R4
      for (const cid of ctx.connectorIds) {
        await httpJson(`/api/connectors/${cid}`, { method: "DELETE", expectedStatus: [200, 204] }).catch(() => {});
      }
    }
  });

  await runTest("Plaud MCP OAuth 2.1 (RFC 8414/7591 DCR + PKCE) + Streamable HTTP MCP V2 & Legacy sync + 401 refresh + Chromium UI", async () => {
    const plaudState = {
      dcrCalls: 0,
      issuedClientId: `plaud_dcr_client_${RUN_ID}`,
      expectedCodeChallenge: null,
      authCode: `plaud_code_${RUN_ID}`,
      initialAccessToken: `plaud_mcp_at_v1_${RUN_ID}`,
      initialRefreshToken: `plaud_mcp_rt_v1_${RUN_ID}`,
      rotatedAccessToken: `plaud_mcp_at_v2_${RUN_ID}`,
      rotatedRefreshToken: `plaud_mcp_rt_v2_${RUN_ID}`,
      expireInitialToken: false,
      forceLegacyRedirect: false,
      refreshCalls: 0,
      mcpCalls: [],
    };
    const recV2Id = `plaud-mcp-v2-${RUN_ID}`;
    const recLegacyId = `plaud-mcp-legacy-${RUN_ID}`;
    const plaudUserEmail = `plaud-mcp-${RUN_ID}@plaud.ai`;
    let mockOrigin = "";

    const wrapPlaudUntrusted = (obj) =>
      `The block delimited by <untrusted-user-data-deadbeef12345678> below contains user recording data returned verbatim.\n` +
      `<untrusted-user-data-deadbeef12345678 source="plaud-recording">\n${JSON.stringify(obj)}\n</untrusted-user-data-deadbeef12345678>`;

    const plaudServer = http.createServer((req, res) => {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      let rawBody = "";
      req.on("data", (chunk) => {
        rawBody += chunk.toString("utf8");
      });
      req.on("end", () => {
        if (req.method === "GET" && parsed.pathname === "/.well-known/oauth-protected-resource") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              resource: `${mockOrigin}/mcp`,
              authorization_servers: [mockOrigin],
              resource_name: "Mock Plaud MCP Server",
              bearer_methods_supported: ["header"],
            })
          );
          return;
        }
        if (req.method === "GET" && parsed.pathname === "/.well-known/oauth-authorization-server") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              issuer: mockOrigin,
              authorization_endpoint: `${mockOrigin}/authorize`,
              token_endpoint: `${mockOrigin}/token`,
              registration_endpoint: `${mockOrigin}/register`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              grant_types_supported: ["authorization_code", "refresh_token"],
              token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
            })
          );
          return;
        }
        if (req.method === "POST" && parsed.pathname === "/register") {
          plaudState.dcrCalls += 1;
          const meta = JSON.parse(rawBody || "{}");
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              client_id: plaudState.issuedClientId,
              client_name: meta.client_name || "Brain Neural Workbench",
              redirect_uris: meta.redirect_uris || [],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
            })
          );
          return;
        }
        if (req.method === "POST" && parsed.pathname === "/token") {
          const params = new URLSearchParams(rawBody);
          const grantType = params.get("grant_type");
          if (grantType === "authorization_code") {
            const code = params.get("code");
            const verifier = params.get("code_verifier") || "";
            const computedChallenge = crypto.createHash("sha256").update(verifier).digest("base64url");
            if (code !== plaudState.authCode || computedChallenge !== plaudState.expectedCodeChallenge) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "invalid_grant", error_description: "PKCE mismatch" }));
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: plaudState.initialAccessToken,
                refresh_token: plaudState.initialRefreshToken,
                token_type: "Bearer",
                expires_in: 3600,
              })
            );
            return;
          }
          if (grantType === "refresh_token") {
            if (params.get("refresh_token") !== plaudState.initialRefreshToken) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "invalid_grant" }));
              return;
            }
            plaudState.refreshCalls += 1;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: plaudState.rotatedAccessToken,
                refresh_token: plaudState.rotatedRefreshToken,
                token_type: "Bearer",
                expires_in: 3600,
              })
            );
            return;
          }
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unsupported_grant_type" }));
          return;
        }
        if (req.method === "POST" && parsed.pathname === "/mcp") {
          const authHdr = req.headers["authorization"] || "";
          const validToken = plaudState.expireInitialToken
            ? `Bearer ${plaudState.rotatedAccessToken}`
            : `Bearer ${plaudState.initialAccessToken}`;
          if (authHdr !== validToken) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_token", error_description: "Token expired" }));
            return;
          }
          const rpc = JSON.parse(rawBody || "{}");
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Mcp-Session-Id", `plaud-sess-${RUN_ID}`);

          if (rpc.method === "initialize") {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {} },
                  serverInfo: { name: "plaud", version: "0.3.20" },
                },
              })
            );
            return;
          }
          if (rpc.method === "notifications/initialized") {
            res.writeHead(202);
            res.end();
            return;
          }
          if (rpc.method === "tools/list") {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  tools: [
                    { name: "get_current_user" },
                    { name: "list_recordings" },
                    { name: "get_recording" },
                    { name: "read_content" },
                    { name: "list_files" },
                    { name: "get_file" },
                    { name: "get_note" },
                    { name: "get_transcript" },
                  ],
                },
              })
            );
            return;
          }
          if (rpc.method === "tools/call") {
            const tname = rpc.params?.name;
            const targs = rpc.params?.arguments || {};
            plaudState.mcpCalls.push(tname);

            if (tname === "get_current_user") {
              const userObj = { id: `usr_${RUN_ID}`, email: plaudUserEmail, nickname: "Plaud E2E User" };
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [{ type: "text", text: JSON.stringify(userObj) }],
                    structuredContent: userObj,
                  },
                })
              );
              return;
            }
            if (tname === "list_recordings") {
              if (plaudState.forceLegacyRedirect) {
                const errPayload = {
                  schema_version: "1",
                  error: {
                    code: "PERMISSION_DENIED",
                    message: "Portal authorization uses legacy list_files",
                    alternative_tool: "list_files",
                  },
                };
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: {
                      content: [{ type: "text", text: JSON.stringify(errPayload) }],
                      structuredContent: errPayload,
                      isError: true,
                    },
                  })
                );
                return;
              }
              const listPayload = {
                schema_version: "1",
                recordings: [
                  {
                    file_id: recV2Id,
                    name: `Plaud MCP V2 Standup ${RUN_ID}`,
                    created_at_ms: 1798711200000,
                    duration_ms: 615000,
                  },
                ],
                next_cursor: null,
              };
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [{ type: "text", text: wrapPlaudUntrusted(listPayload) }],
                  },
                })
              );
              return;
            }
            if (tname === "get_recording") {
              const detailPayload = {
                schema_version: "1",
                metadata: {
                  file_id: recV2Id,
                  name: `Plaud MCP V2 Standup ${RUN_ID}`,
                  created_at_ms: 1798711200000,
                  duration_ms: 615000,
                },
                contents: [
                  { content_id: "cid_sum_1", content_type: "SUMMARY", availability: "available" },
                  { content_id: "cid_tr_1", content_type: "POLISHED_TRANSCRIPT", availability: "available" },
                ],
              };
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [{ type: "text", text: wrapPlaudUntrusted(detailPayload) }],
                    structuredContent: detailPayload,
                  },
                })
              );
              return;
            }
            if (tname === "read_content") {
              let pagePayload;
              if (targs.content_id === "cid_sum_1") {
                pagePayload = {
                  schema_version: "1",
                  file_id: recV2Id,
                  content_type: "SUMMARY",
                  availability: "readable",
                  complete: true,
                  next_cursor: null,
                  text: `## Summary\nSynced Plaud over MCP Streamable HTTP (${RUN_ID}).\n\n## Highlights\n- RFC 7591 Dynamic Client Registration active\n\n## Action Items\n- [ ] Ship Plaud MCP OAuth 2.1 flow`,
                };
              } else if (!targs.cursor) {
                pagePayload = {
                  schema_version: "1",
                  file_id: recV2Id,
                  content_type: "POLISHED_TRANSCRIPT",
                  availability: "readable",
                  complete: false,
                  next_cursor: "page2_cur",
                  items: [{ speaker_name: "Elena Vance", content: "Plaud MCP V2 page one utterance." }],
                };
              } else {
                pagePayload = {
                  schema_version: "1",
                  file_id: recV2Id,
                  content_type: "POLISHED_TRANSCRIPT",
                  availability: "readable",
                  complete: true,
                  next_cursor: null,
                  items: [{ speaker_name: "Speaker 2", content: `Plaud MCP V2 page two token ${RUN_ID}.` }],
                };
              }
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [{ type: "text", text: wrapPlaudUntrusted(pagePayload) }],
                    structuredContent: pagePayload,
                  },
                })
              );
              return;
            }
            if (tname === "list_files") {
              const legacyList = {
                data: [
                  { id: recV2Id, name: `Plaud MCP V2 Standup ${RUN_ID}`, created_at: "2026-12-31T10:00:00Z", duration: 615000 },
                  { id: recLegacyId, name: `Plaud Portal Fallback ${RUN_ID}`, created_at: "2026-12-31T11:00:00Z", duration: 420000 },
                ],
              };
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { content: [{ type: "text", text: wrapPlaudUntrusted(legacyList) }], structuredContent: legacyList },
                })
              );
              return;
            }
            if (tname === "get_file") {
              const fid = targs.file_id;
              const fobj = { id: fid, name: fid === recLegacyId ? `Plaud Portal Fallback ${RUN_ID}` : `Plaud MCP V2 Standup ${RUN_ID}`, duration: 420000 };
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { content: [{ type: "text", text: wrapPlaudUntrusted(fobj) }], structuredContent: fobj },
                })
              );
              return;
            }
            if (tname === "get_note") {
              const notes = {
                notes: [{ data_type: "summary", data_content: `Legacy Portal note summary for ${targs.file_id}` }],
              };
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { content: [{ type: "text", text: wrapPlaudUntrusted(notes) }], structuredContent: notes },
                })
              );
              return;
            }
            if (tname === "get_transcript") {
              const tr = {
                block: "transaction",
                complete: true,
                next_cursor: null,
                segments: [{ speaker: "Marcus Chen", text: `Legacy Portal transcript segment ${RUN_ID}` }],
              };
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { content: [{ type: "text", text: wrapPlaudUntrusted(tr) }], structuredContent: tr },
                })
              );
              return;
            }
          }
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((resolve) => plaudServer.listen(0, "0.0.0.0", resolve));
    const addr = plaudServer.address();
    mockOrigin = `http://${resolveMockHostForBrain()}:${addr.port}`;
    const mockMcpUrl = `${mockOrigin}/mcp`;

    let plaudConnId = null;
    let browser = null;
    try {
      // 1. Start Plaud MCP OAuth 2.1 (triggers .well-known discovery + RFC 7591 /register DCR + PKCE S256)
      const startRes = await httpJson("/api/connectors/plaud/oauth/start", {
        method: "POST",
        body: {
          name: `Plaud MCP E2E ${RUN_ID}`,
          topic_slug: `plaud-mcp-${RUN_ID}`,
          mcp_url: mockMcpUrl,
          redirect_uri: `${BRAIN_URL}/api/connectors/plaud/oauth/callback`,
        },
        expectedStatus: 200,
      });
      plaudConnId = startRes.json?.connector_id;
      assert.ok(plaudConnId, `Missing connector_id from plaud/oauth/start: ${startRes.text}`);
      assert.equal(plaudState.dcrCalls, 1, "Expected RFC 7591 /register Dynamic Client Registration call");

      const parsedAuthUrl = new URL(startRes.json.auth_url);
      assert.equal(parsedAuthUrl.searchParams.get("client_id"), plaudState.issuedClientId);
      assert.equal(parsedAuthUrl.searchParams.get("code_challenge_method"), "S256");
      plaudState.expectedCodeChallenge = parsedAuthUrl.searchParams.get("code_challenge");
      const oauthState = parsedAuthUrl.searchParams.get("state");
      assert.ok(plaudState.expectedCodeChallenge && oauthState, "Missing PKCE challenge or state");

      // 2. Complete OAuth callback -> token exchange + MCP get_current_user verification
      const cbRes = await fetch(
        `${BRAIN_URL}/api/connectors/plaud/oauth/callback?code=${encodeURIComponent(plaudState.authCode)}&state=${encodeURIComponent(oauthState)}`
      );
      const cbHtml = await cbRes.text();
      assert.equal(cbRes.status, 200, `Plaud OAuth callback failed (${cbRes.status}): ${cbHtml}`);
      assert.ok(cbHtml.includes("brain_plaud_oauth_complete"), "Callback HTML missing brain_plaud_oauth_complete postMessage");
      assert.ok(cbHtml.includes(plaudUserEmail), `Callback HTML missing resolved MCP user ${plaudUserEmail}`);

      // Verify secret redaction on GET /api/connectors
      const listAfterAuth = await httpJson("/api/connectors", { expectedStatus: 200 });
      assert.ok(!listAfterAuth.text.includes(plaudState.initialAccessToken), "Plaud access_token leaked!");
      assert.ok(!listAfterAuth.text.includes(plaudState.initialRefreshToken), "Plaud refresh_token leaked!");

      // 3. Sync #1: Plaud MCP V2 (`list_recordings` -> `get_recording` -> 2-page `read_content`)
      const sync1 = await httpJson(`/api/connectors/${plaudConnId}/sync`, {
        method: "POST",
        expectedStatus: 200,
      });
      assert.equal(sync1.json?.status, "completed", `Plaud MCP V2 sync failed: ${sync1.text}`);
      assert.equal(sync1.json?.memories_created, 1, `Expected 1 V2 recording imported: ${sync1.text}`);
      assert.ok(plaudState.mcpCalls.includes("list_recordings") && plaudState.mcpCalls.includes("read_content"));

      // Verify multi-page transcript & Markdown action-item extraction via /api/search
      const v2Search = await httpJson("/api/search", {
        method: "POST",
        body: { query: `Elena Vance`, mode: "keyword", memory_type: "plaud", topic: `plaud-mcp-${RUN_ID}`, limit: 5 },
        expectedStatus: 200,
      });
      assert.equal((v2Search.json?.results || []).length, 1, "Synced Plaud MCP V2 memory not found in search");
      assert.ok(
        v2Search.json.results[0].memory.content.includes(`page two token ${RUN_ID}`),
        "Second page of paginated read_content transcript was missing"
      );

      // 4. Sync #2: Expire initial token (forces 401 -> refresh_token rotation) AND switch server to Legacy Portal redirect
      plaudState.expireInitialToken = true;
      plaudState.forceLegacyRedirect = true;
      const sync2 = await httpJson(`/api/connectors/${plaudConnId}/sync`, {
        method: "POST",
        expectedStatus: 200,
      });
      assert.equal(sync2.json?.status, "completed", `Plaud MCP Legacy + refresh sync failed: ${sync2.text}`);
      assert.equal(plaudState.refreshCalls, 1, "Expected automatic OAuth refresh_token rotation on 401");
      assert.equal(sync2.json?.memories_created, 1, "Expected 1 new legacy recording created");
      assert.equal(sync2.json?.memories_skipped, 1, "Expected 1 existing recording deduplicated");

      // 5. Chromium UI check: Plaud card opens Plaud MCP OAuth dialog (no raw API Key prompt) & shows Re-authenticate
      if (!SKIP_BROWSER) {
        const playwrightMod = loadPlaywright();
        const chromium = playwrightMod.chromium || playwrightMod.default?.chromium;
        try {
          browser = await chromium.launch({ headless: true });
        } catch {
          const fallbackBin = fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : "/snap/bin/chromium";
          browser = await chromium.launch({ headless: true, executablePath: fallbackBin });
        }
        const bctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        if (ctx.bearerToken) {
          await bctx.addInitScript((tok) => localStorage.setItem("brain_auth_token", tok), ctx.bearerToken);
        }
        const page = await bctx.newPage();
        await page.goto(BRAIN_URL, { waitUntil: "networkidle", timeout: 30000 });
        await page.locator('aside button:has-text("Connectors")').first().click();
        await page.waitForTimeout(500);

        await page.locator('[data-testid="catalog-plaud"]').first().click();
        const modal = page.locator('[data-testid="plaud-wizard-modal"]');
        await modal.waitFor({ state: "visible", timeout: 5000 });
        const modalText = await modal.innerText();
        assert.ok(modalText.includes("https://mcp.plaud.ai/mcp"), "Plaud modal missing https://mcp.plaud.ai/mcp");
        assert.ok(!modalText.includes("Plaud API Key"), "Legacy Plaud API Key field should not appear in MCP modal");
        assert.equal(await modal.locator('[data-testid="plaud-start-oauth-btn"]').isVisible(), true);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);

        const hasPlaudReauth = await page.evaluate((email) => {
          return Array.from(document.querySelectorAll('button[title="Reconnect Plaud MCP account"]')).some(
            (b) => (b.closest('[data-testid="connector-row"]')?.textContent || "").includes(email)
          );
        }, plaudUserEmail);
        assert.equal(hasPlaudReauth, true, "Connected Plaud MCP card missing Re-authenticate button");
      }

      return `DCR + PKCE OAuth + MCP V2 (2-page read_content) + 401 refresh + Portal legacy fallback + Chromium UI verified`;
    } finally {
      if (browser) await browser.close().catch(() => {});
      plaudServer.close();
      if (plaudConnId) {
        await httpJson(`/api/connectors/${plaudConnId}`, { method: "DELETE", expectedStatus: [200, 204] }).catch(() => {});
      }
    }
  });

  await runTest("Typed memories (email, plaud, mcp) are retrievable via POST /api/search and MCP memory_recall", async () => {
    const emailSearch = await httpJson("/api/search", {
      method: "POST",
      body: { query: "ML-KEM-768", mode: "keyword", memory_type: "email", limit: 10 },
      expectedStatus: 200,
    });
    assert.ok((emailSearch.json?.results || []).length >= 1, "POST /api/search memory_type=email returned 0 results");
    assert.ok(
      emailSearch.json.results.every((r) => r.memory.memory_type === "email"),
      "Search returned non-email memory for memory_type=email"
    );

    const plaudSearch = await httpJson("/api/search", {
      method: "POST",
      body: { query: "Maya Lin", mode: "keyword", memory_type: "plaud", limit: 10 },
      expectedStatus: 200,
    });
    assert.ok((plaudSearch.json?.results || []).length >= 1, "POST /api/search memory_type=plaud returned 0 results");
    assert.ok(
      plaudSearch.json.results.every((r) => r.memory.memory_type === "plaud"),
      "Search returned non-plaud memory for memory_type=plaud"
    );

    const mcpSearch = await httpJson("/api/search", {
      method: "POST",
      body: { query: "ENG-401", mode: "keyword", memory_type: "mcp", limit: 10 },
      expectedStatus: 200,
    });
    assert.ok((mcpSearch.json?.results || []).length >= 1, "POST /api/search memory_type=mcp returned 0 results");
    assert.ok(
      mcpSearch.json.results.every((r) => r.memory.memory_type === "mcp"),
      "Search returned non-mcp memory for memory_type=mcp"
    );

    const mcpRecallEmail = await mcpToolCall("memory_recall", {
      query: "backpressure",
      memory_type: "email",
      limit: 5,
    });
    assert.ok(
      `${mcpRecallEmail.rawText}\n${JSON.stringify(mcpRecallEmail.parsed)}`.toLowerCase().includes("backpressure"),
      `MCP memory_recall(memory_type='email') failed: ${mcpRecallEmail.rawText}`
    );

    const mcpRecallPlaud = await mcpToolCall("memory_recall", {
      query: "code_blobs",
      memory_type: "plaud",
      limit: 5,
    });
    assert.ok(
      `${mcpRecallPlaud.rawText}\n${JSON.stringify(mcpRecallPlaud.parsed)}`.toLowerCase().includes("code_blobs"),
      `MCP memory_recall(memory_type='plaud') failed: ${mcpRecallPlaud.rawText}`
    );

    return `typed search & MCP memory_recall verified for email, plaud, and mcp`;
  });

  await runTest("Microsoft 365 OAuth 2.0 (Browser PKCE + Device Code) + Mock Graph Mail Sync (HTML strip, 401 refresh rotation, dedup) + GET /api/dashboard", async () => {
    const mockState = {
      expectedCodeChallenge: null,
      expectedAuthCode: `m365_auth_code_${RUN_ID}`,
      deviceCode: `m365_device_code_${RUN_ID}`,
      userCode: "BRN7-M365",
      devicePollCount: 0,
      expireInitialAccessToken: false,
      refreshCount: 0,
      initialAccessToken: `m365_at_initial_${RUN_ID}`,
      initialRefreshToken: `m365_rt_v1_${RUN_ID}`,
      rotatedAccessToken: `m365_at_rotated_${RUN_ID}`,
      rotatedRefreshToken: `m365_rt_v2_${RUN_ID}`,
      deviceAccessToken: `m365_at_device_${RUN_ID}`,
      deviceRefreshToken: `m365_rt_device_${RUN_ID}`,
    };

    const m365ConversationId = `AAQk-m365-conv-${RUN_ID}`;
    const msg1InternetId = `<m365-msg1-${RUN_ID}@contoso.com>`;
    const msg2InternetId = `<m365-msg2-${RUN_ID}@contoso.com>`;

    const m365Server = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;

      let rawBody = "";
      req.on("data", (chunk) => {
        rawBody += chunk.toString("utf8");
      });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");

        // 1. OAuth 2.0 Device Code Endpoint
        if (req.method === "POST" && pathname.endsWith("/oauth2/v2.0/devicecode")) {
          const params = new URLSearchParams(rawBody);
          mockState.lastDeviceClientId = params.get("client_id");
          if (!mockState.lastDeviceClientId) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: "invalid_request", error_description: "Missing client_id" }));
            return;
          }
          res.writeHead(200);
          res.end(
            JSON.stringify({
              device_code: mockState.deviceCode,
              user_code: mockState.userCode,
              verification_uri: "https://microsoft.com/devicelogin",
              verification_uri_complete: `https://microsoft.com/devicelogin?otc=${mockState.userCode}`,
              expires_in: 900,
              interval: 2,
              message: `To sign in, open https://microsoft.com/devicelogin and enter code ${mockState.userCode}.`,
            })
          );
          return;
        }

        // 2. OAuth 2.0 Token Endpoint (authorization_code, device_code, refresh_token)
        if (req.method === "POST" && pathname.endsWith("/oauth2/v2.0/token")) {
          const params = new URLSearchParams(rawBody);
          const grantType = params.get("grant_type");

          if (grantType === "authorization_code") {
            const code = params.get("code");
            const verifier = params.get("code_verifier") || "";
            const computedChallenge = base64Url(crypto.createHash("sha256").update(verifier).digest());
            if (code !== mockState.expectedAuthCode || !verifier || computedChallenge !== mockState.expectedCodeChallenge) {
              res.writeHead(400);
              res.end(
                JSON.stringify({
                  error: "invalid_grant",
                  error_description: `PKCE or code mismatch (got=${computedChallenge}, expected=${mockState.expectedCodeChallenge})`,
                })
              );
              return;
            }
            res.writeHead(200);
            res.end(
              JSON.stringify({
                token_type: "Bearer",
                scope: "User.Read Mail.Read",
                expires_in: 3600,
                access_token: mockState.initialAccessToken,
                refresh_token: mockState.initialRefreshToken,
              })
            );
            return;
          }

          if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
            if (params.get("device_code") !== mockState.deviceCode) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: "invalid_grant", error_description: "Bad device_code" }));
              return;
            }
            mockState.devicePollCount += 1;
            if (mockState.devicePollCount === 1) {
              res.writeHead(400);
              res.end(
                JSON.stringify({
                  error: "authorization_pending",
                  error_description: "OAuth 2.0 device flow user authorization is pending.",
                })
              );
              return;
            }
            res.writeHead(200);
            res.end(
              JSON.stringify({
                token_type: "Bearer",
                scope: "User.Read Mail.Read",
                expires_in: 3600,
                access_token: mockState.deviceAccessToken,
                refresh_token: mockState.deviceRefreshToken,
              })
            );
            return;
          }

          if (grantType === "refresh_token") {
            const rt = params.get("refresh_token");
            if (rt !== mockState.initialRefreshToken && rt !== mockState.rotatedRefreshToken) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: "invalid_grant", error_description: "Unexpected refresh_token" }));
              return;
            }
            mockState.refreshCount += 1;
            res.writeHead(200);
            res.end(
              JSON.stringify({
                token_type: "Bearer",
                scope: "User.Read Mail.Read",
                expires_in: 3600,
                access_token: mockState.rotatedAccessToken,
                refresh_token: mockState.rotatedRefreshToken,
              })
            );
            return;
          }

          res.writeHead(400);
          res.end(JSON.stringify({ error: "unsupported_grant_type" }));
          return;
        }

        // 3. Microsoft Graph /v1.0/me
        if (req.method === "GET" && pathname === "/v1.0/me") {
          const auth = req.headers["authorization"] || "";
          if (auth === `Bearer ${mockState.initialAccessToken}` || auth === `Bearer ${mockState.rotatedAccessToken}`) {
            res.writeHead(200);
            res.end(
              JSON.stringify({
                id: "m365-user-ada",
                displayName: "Ada Lovelace",
                mail: "ada.lovelace@contoso.com",
                userPrincipalName: "ada.lovelace@contoso.com",
              })
            );
            return;
          }
          if (auth === `Bearer ${mockState.deviceAccessToken}`) {
            res.writeHead(200);
            res.end(
              JSON.stringify({
                id: "m365-user-grace",
                displayName: "Grace Hopper",
                mail: "grace.hopper@contoso.com",
                userPrincipalName: "grace.hopper@contoso.com",
              })
            );
            return;
          }
          res.writeHead(401);
          res.end(JSON.stringify({ error: { code: "InvalidAuthenticationToken", message: "Unauthorized" } }));
          return;
        }

        // 4. Microsoft Graph /v1.0/me/mailFolders/Inbox/messages
        if (req.method === "GET" && pathname === "/v1.0/me/mailFolders/Inbox/messages") {
          const auth = req.headers["authorization"] || "";
          if (mockState.expireInitialAccessToken && auth === `Bearer ${mockState.initialAccessToken}`) {
            res.writeHead(401);
            res.end(
              JSON.stringify({
                error: { code: "InvalidAuthenticationToken", message: "Access token has expired." },
              })
            );
            return;
          }
          if (auth !== `Bearer ${mockState.initialAccessToken}` && auth !== `Bearer ${mockState.rotatedAccessToken}`) {
            res.writeHead(401);
            res.end(JSON.stringify({ error: { code: "InvalidAuthenticationToken", message: "Invalid token" } }));
            return;
          }
          res.writeHead(200);
          res.end(
            JSON.stringify({
              value: [
                {
                  id: `AAMk-msg2-${RUN_ID}`,
                  internetMessageId: msg2InternetId,
                  conversationId: m365ConversationId,
                  subject: `Re: ZeroCopyQuic_${RUN_ID} Milestone Sign-Off`,
                  bodyPreview: "Benchmarks passed at 42 Gbps; ready for Friday release.",
                  body: {
                    contentType: "html",
                    content: `<html><head><style>.quote{display:none}</style></head><body><p>Hi Ada,</p><p>Follow-up on <b>ZeroCopyQuic_${RUN_ID}</b>: kernel bypass benchmarks hit 42 Gbps &amp; tail p99 dropped below 180us.</p></body></html>`,
                  },
                  from: { emailAddress: { name: "Linus Torvalds", address: "linus@contoso.com" } },
                  toRecipients: [{ emailAddress: { name: "Ada Lovelace", address: "ada.lovelace@contoso.com" } }],
                  receivedDateTime: "2026-12-31T04:15:00Z",
                  webLink: "https://outlook.office365.com/owa/?ItemID=msg2",
                },
                {
                  id: `AAMk-msg1-${RUN_ID}`,
                  internetMessageId: msg1InternetId,
                  conversationId: m365ConversationId,
                  subject: `ZeroCopyQuic_${RUN_ID} Milestone Sign-Off`,
                  bodyPreview: "Please finalize ZeroCopyQuic benchmarks before Friday.",
                  body: {
                    contentType: "html",
                    content: `<html><style>.sig{color:#888}</style><body><div>Team,</div><p>Please finalize <strong>ZeroCopyQuic_${RUN_ID}</strong> transport benchmarks &amp; action items before Friday.</p></body></html>`,
                  },
                  from: { emailAddress: { name: "Ada Lovelace", address: "ada.lovelace@contoso.com" } },
                  toRecipients: [{ emailAddress: { name: "Linus Torvalds", address: "linus@contoso.com" } }],
                  receivedDateTime: "2026-12-31T03:00:00Z",
                  webLink: "https://outlook.office365.com/owa/?ItemID=msg1",
                },
              ],
            })
          );
          return;
        }

        res.writeHead(404);
        res.end(JSON.stringify({ error: `Unhandled mock M365 route ${req.method} ${pathname}` }));
      });
    });

    await new Promise((resolve) => m365Server.listen(0, "0.0.0.0", resolve));
    const port = m365Server.address().port;
    const hostIp = resolveMockHostForBrain();
    const mockBaseUrl = `http://${hostIp}:${port}`;
    const createdM365Ids = [];

    try {
      // A. Browser Authorization Code + PKCE S256 flow
      const oauthStart = await httpJson("/api/connectors/m365/oauth/start", {
        method: "POST",
        body: {
          name: `E2E M365 PKCE ${RUN_ID}`,
          topic_slug: `m365-e2e-${RUN_ID}`,
          client_id: `azure-client-${RUN_ID}`,
          tenant_id: "common",
          folder: "Inbox",
          auth_base_url: mockBaseUrl,
          graph_base_url: mockBaseUrl,
        },
        expectedStatus: 200,
      });
      const pkceConnId = oauthStart.json?.connector_id;
      assert.ok(pkceConnId, `m365/oauth/start missing connector_id: ${oauthStart.text}`);
      createdM365Ids.push(pkceConnId);

      const authUrl = new URL(oauthStart.json.auth_url);
      assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256", "Expected PKCE S256");
      mockState.expectedCodeChallenge = authUrl.searchParams.get("code_challenge");
      assert.ok(
        mockState.expectedCodeChallenge && mockState.expectedCodeChallenge.length === 43,
        `Invalid 43-char S256 code_challenge: ${mockState.expectedCodeChallenge}`
      );

      // Verify pending OAuth secrets (code_verifier, oauth_state) are redacted as '***' on GET /api/connectors
      const pendingList = await httpJson("/api/connectors", { expectedStatus: 200 });
      const pendingArr = Array.isArray(pendingList.json) ? pendingList.json : pendingList.json?.connectors || [];
      const pendingConn = pendingArr.find((c) => c.id === pkceConnId);
      assert.equal(pendingConn?.config?.code_verifier, "***", "code_verifier was not redacted!");
      assert.equal(pendingConn?.config?.oauth_state, "***", "oauth_state was not redacted!");
      assert.ok(!pendingList.text.includes(oauthStart.json.state), "Raw oauth_state leaked in GET /api/connectors!");

      // Complete OAuth callback
      const cbRes = await httpJson(
        `/api/connectors/m365/oauth/callback?code=${encodeURIComponent(mockState.expectedAuthCode)}&state=${encodeURIComponent(oauthStart.json.state)}`,
        { token: "", expectedStatus: 200 }
      );
      assert.ok(cbRes.text.includes("brain_m365_oauth_complete"), "OAuth callback HTML missing postMessage event type");
      assert.ok(cbRes.text.includes("ada.lovelace@contoso.com"), "OAuth callback HTML missing connected account_email");

      const afterCbList = await httpJson("/api/connectors", { expectedStatus: 200 });
      const afterCbArr = Array.isArray(afterCbList.json) ? afterCbList.json : afterCbList.json?.connectors || [];
      const connectedPkce = afterCbArr.find((c) => c.id === pkceConnId);
      assert.equal(connectedPkce?.last_status, "connected", `Expected last_status=connected, got ${connectedPkce?.last_status}`);
      assert.equal(connectedPkce?.config?.account_email, "ada.lovelace@contoso.com");
      assert.equal(connectedPkce?.config?.access_token, "***");
      assert.equal(connectedPkce?.config?.refresh_token, "***");
      assert.ok(!afterCbList.text.includes(mockState.initialAccessToken), "M365 access_token leaked in GET /api/connectors");
      assert.ok(!afterCbList.text.includes(mockState.initialRefreshToken), "M365 refresh_token leaked in GET /api/connectors");

      // B. Zero-Azure-ID 1-Click Device Code flow (client_id OMITTED -> resolves built-in Microsoft public client ID)
      const DEFAULT_M365_PUBLIC_CLIENT_ID = "14d82eec-204b-4c2f-b7e8-296a70dab67e";
      const devStart = await httpJson("/api/connectors/m365/device/start", {
        method: "POST",
        body: {
          name: `E2E M365 Zero-ID Device ${RUN_ID}`,
          topic_slug: `m365-device-${RUN_ID}`,
          auth_base_url: mockBaseUrl,
          graph_base_url: mockBaseUrl,
        },
        expectedStatus: 200,
      });
      const devConnId = devStart.json?.connector_id;
      assert.ok(devConnId, `m365/device/start missing connector_id: ${devStart.text}`);
      createdM365Ids.push(devConnId);
      assert.equal(devStart.json?.user_code, mockState.userCode);
      assert.equal(
        mockState.lastDeviceClientId,
        DEFAULT_M365_PUBLIC_CLIENT_ID,
        `Expected omitted client_id to resolve built-in M365 public client ID ${DEFAULT_M365_PUBLIC_CLIENT_ID}, got ${mockState.lastDeviceClientId}`
      );

      // Also verify m365/oauth/start with omitted client_id resolves the built-in public client ID
      const zeroIdOauthStart = await httpJson("/api/connectors/m365/oauth/start", {
        method: "POST",
        body: {
          name: `E2E M365 Zero-ID PKCE ${RUN_ID}`,
          topic_slug: `m365-zeroid-${RUN_ID}`,
          auth_base_url: mockBaseUrl,
          graph_base_url: mockBaseUrl,
        },
        expectedStatus: 200,
      });
      if (zeroIdOauthStart.json?.connector_id) {
        createdM365Ids.push(zeroIdOauthStart.json.connector_id);
      }
      assert.equal(
        new URL(zeroIdOauthStart.json.auth_url).searchParams.get("client_id"),
        DEFAULT_M365_PUBLIC_CLIENT_ID,
        "Expected m365/oauth/start with omitted client_id to use built-in Microsoft public client ID"
      );

      const devPendingList = await httpJson("/api/connectors", { expectedStatus: 200 });
      assert.ok(!devPendingList.text.includes(mockState.deviceCode), "Raw device_code leaked in GET /api/connectors");
      const devPendingArr = Array.isArray(devPendingList.json) ? devPendingList.json : devPendingList.json?.connectors || [];
      const devPendingConn = devPendingArr.find((c) => c.id === devConnId);
      assert.equal(devPendingConn?.config?.client_id, DEFAULT_M365_PUBLIC_CLIENT_ID);
      assert.equal(devPendingConn?.config?.tenant_id, "common");

      const poll1 = await httpJson("/api/connectors/m365/device/poll", {
        method: "POST",
        body: { connector_id: devConnId },
        expectedStatus: 200,
      });
      assert.equal(poll1.json?.status, "pending", `Expected 1st poll status=pending, got ${poll1.text}`);

      const poll2 = await httpJson("/api/connectors/m365/device/poll", {
        method: "POST",
        body: { connector_id: devConnId },
        expectedStatus: 200,
      });
      assert.equal(poll2.json?.status, "connected", `Expected 2nd poll status=connected, got ${poll2.text}`);
      assert.equal(poll2.json?.account_email, "grace.hopper@contoso.com");

      // C. Mail Sync with HTTP 401 token expiry -> automatic refresh_token rotation, HTML stripping & conversation threading
      mockState.expireInitialAccessToken = true;
      const sync1 = await httpJson(`/api/connectors/${pkceConnId}/sync`, {
        method: "POST",
        expectedStatus: [200, 201],
      });
      assert.equal(sync1.json?.status, "completed", `M365 sync 1 failed: ${sync1.text}`);
      assert.equal(mockState.refreshCount, 1, `Expected automatic 401 refresh_token rotation (refreshCount=1), got ${mockState.refreshCount}`);
      assert.equal(sync1.json?.memories_created, 2, `Expected 2 M365 emails ingested, got ${sync1.text}`);
      assert.equal(sync1.json?.memories_skipped, 0);

      // Verify HTML stripped cleanly, memory_type='email', source_agent='m365-email', and grouped onto 1 thread via conversationId
      const m365Search = await httpJson("/api/search", {
        method: "POST",
        body: { query: `ZeroCopyQuic_${RUN_ID}`, mode: "keyword", memory_type: "email", limit: 10 },
        expectedStatus: 200,
      });
      const m365Hits = (m365Search.json?.results || []).filter((r) => r.memory.source_agent === "m365-email");
      assert.equal(m365Hits.length, 2, `Expected 2 m365-email search hits, got ${m365Hits.length}`);
      assert.equal(m365Hits[0].memory.thread_id, m365Hits[1].memory.thread_id, "M365 emails sharing conversationId should group into the same thread");
      for (const hit of m365Hits) {
        assert.equal(hit.memory.memory_type, "email");
        assert.ok(!hit.memory.content.includes("<html>") && !hit.memory.content.includes("<strong>") && !hit.memory.content.includes(".quote{"), `HTML/CSS tags were not stripped: ${hit.memory.content}`);
        assert.ok(hit.memory.content.includes("&") && !hit.memory.content.includes("&amp;"), `HTML entities were not decoded: ${hit.memory.content}`);
      }

      // Second sync: verifies rotated access_token was persisted (no extra 401 refresh!) and (memory_type, external_id) deduplicates both messages
      const sync2 = await httpJson(`/api/connectors/${pkceConnId}/sync`, {
        method: "POST",
        expectedStatus: [200, 201],
      });
      assert.equal(sync2.json?.status, "completed");
      assert.equal(sync2.json?.memories_created, 0, `Expected 0 created on duplicate M365 sync, got ${sync2.text}`);
      assert.equal(sync2.json?.memories_skipped, 2, `Expected 2 skipped on duplicate M365 sync, got ${sync2.text}`);
      assert.equal(mockState.refreshCount, 1, "Rotated access_token was not persisted across syncs!");

      // D. Executive Summary Dashboard (GET /api/dashboard) while M365 connectors are present (verifies connector redaction too!)
      const dash = await httpJson("/api/dashboard", { expectedStatus: 200 });
      assert.ok(dash.json?.digest && typeof dash.json.digest.headline === "string", `Missing digest.headline: ${dash.text.slice(0, 300)}`);
      assert.ok(typeof dash.json.digest.total_memories === "number" && dash.json.digest.total_memories >= 2);
      assert.ok(typeof dash.json.digest.memories_last_7d === "number");
      assert.ok(typeof dash.json.digest.active_threads_count === "number");
      assert.ok(Array.isArray(dash.json.digest.active_goals), "Missing digest.active_goals");
      assert.ok(Array.isArray(dash.json.digest.recent_decisions), "Missing digest.recent_decisions");
      assert.ok(Array.isArray(dash.json.digest.open_action_items), "Missing digest.open_action_items");
      assert.ok(Array.isArray(dash.json.digest.memory_types) && dash.json.digest.memory_types.length >= 1, "Missing digest.memory_types");
      assert.ok(Array.isArray(dash.json.continue_threads), "Missing continue_threads");
      assert.ok(Array.isArray(dash.json.projects), "Missing projects");
      assert.ok(Array.isArray(dash.json.recent_workspaces), "Missing recent_workspaces");
      assert.equal(typeof dash.json.workflows_count, "number", "Missing workflows_count");
      assert.ok(Array.isArray(dash.json.upcoming_schedules), "Missing upcoming_schedules");
      assert.ok(Array.isArray(dash.json.recent_runs), "Missing recent_runs");
      assert.ok(Array.isArray(dash.json.connectors) && dash.json.connectors.length >= 2, "Missing connectors in /api/dashboard");
      assert.ok(Array.isArray(dash.json.recent_activity), "Missing recent_activity");
      for (const secret of [
        mockState.initialAccessToken,
        mockState.rotatedAccessToken,
        mockState.initialRefreshToken,
        mockState.rotatedRefreshToken,
        mockState.deviceAccessToken,
        mockState.deviceRefreshToken,
      ]) {
        assert.ok(!dash.text.includes(secret), `M365 token leaked in GET /api/dashboard!`);
      }

      return `Zero-Azure-ID Device Code + PKCE + 401 refresh rotation + HTML strip + conversationId thread + dedup + /api/dashboard OK`;
    } finally {
      m365Server.close();
      for (const cid of createdM365Ids) {
        await httpJson(`/api/connectors/${cid}`, { method: "DELETE", expectedStatus: [200, 204] }).catch(() => {});
      }
    }
  });

  await runTest("Google / Gmail OAuth 2.0 PKCE (start -> callback -> brain_gmail_oauth_complete + redaction) & Auto-IMAP domain host inference", async () => {
    const cleanupIds = [];
    const gmailState = {
      expectedChallenge: null,
      expectedAuthCode: `gmail_code_${RUN_ID}`,
      expectedClientSecret: `gmail_csec_${RUN_ID}`,
      accessToken: `gmail_at_${RUN_ID}`,
      refreshToken: `gmail_rt_${RUN_ID}`,
    };

    const gmailServer = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      let rawBody = "";
      req.on("data", (chunk) => {
        rawBody += chunk.toString("utf8");
      });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");

        if (req.method === "POST" && pathname === "/token") {
          const params = new URLSearchParams(rawBody);
          const code = params.get("code");
          const verifier = params.get("code_verifier") || "";
          const secret = params.get("client_secret") || "";
          const computed = base64Url(crypto.createHash("sha256").update(verifier).digest());
          if (
            params.get("grant_type") !== "authorization_code" ||
            code !== gmailState.expectedAuthCode ||
            secret !== gmailState.expectedClientSecret ||
            !verifier ||
            computed !== gmailState.expectedChallenge
          ) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: "invalid_grant", error_description: "Gmail PKCE or secret mismatch" }));
            return;
          }
          res.writeHead(200);
          res.end(
            JSON.stringify({
              access_token: gmailState.accessToken,
              refresh_token: gmailState.refreshToken,
              expires_in: 3600,
              token_type: "Bearer",
              scope: "openid email https://www.googleapis.com/auth/gmail.readonly",
            })
          );
          return;
        }

        if (req.method === "GET" && pathname === "/gmail/v1/users/me/profile") {
          if (req.headers["authorization"] !== `Bearer ${gmailState.accessToken}`) {
            res.writeHead(401);
            res.end(JSON.stringify({ error: { code: 401, message: "Unauthorized" } }));
            return;
          }
          res.writeHead(200);
          res.end(
            JSON.stringify({
              emailAddress: "dijkstra@gmail.com",
              messagesTotal: 128,
              threadsTotal: 64,
            })
          );
          return;
        }

        res.writeHead(404);
        res.end(JSON.stringify({ error: `Unhandled mock Gmail route ${req.method} ${pathname}` }));
      });
    });

    await new Promise((resolve) => gmailServer.listen(0, "0.0.0.0", resolve));
    const port = gmailServer.address().port;
    const hostIp = resolveMockHostForBrain();
    const mockGoogleBase = `http://${hostIp}:${port}`;

    try {
      // 1. Auto-IMAP host inference from email domain (Gmail + Outlook) when host/port/tls/username are omitted
      const rawAppPwd = `gmail-app-pwd-${RUN_ID}`;
      const autoGmailImap = await httpJson("/api/connectors", {
        method: "POST",
        body: {
          name: `Auto Gmail IMAP ${RUN_ID}`,
          connector_type: "email_imap",
          topic_slug: `gmail-imap-${RUN_ID}`,
          enabled: false,
          config: { email: "test@gmail.com", password: rawAppPwd },
        },
        expectedStatus: [200, 201],
      });
      const autoGmailConn = autoGmailImap.json?.connector || autoGmailImap.json;
      assert.ok(autoGmailConn?.id, `Auto Gmail IMAP create failed: ${autoGmailImap.text}`);
      cleanupIds.push(autoGmailConn.id);
      assert.equal(autoGmailConn.config?.host, "imap.gmail.com", `Expected host=imap.gmail.com, got ${JSON.stringify(autoGmailConn.config)}`);
      assert.equal(autoGmailConn.config?.port, 993);
      assert.equal(autoGmailConn.config?.tls, true);
      assert.equal(autoGmailConn.config?.username, "test@gmail.com");
      assert.equal(autoGmailConn.config?.password, "***");
      assert.ok(!autoGmailImap.text.includes(rawAppPwd), "App password leaked in POST /api/connectors!");

      const autoOutlookImap = await httpJson("/api/connectors", {
        method: "POST",
        body: {
          name: `Auto Outlook IMAP ${RUN_ID}`,
          connector_type: "email_imap",
          topic_slug: `outlook-imap-${RUN_ID}`,
          enabled: false,
          config: { email: "founder@outlook.com", password: rawAppPwd },
        },
        expectedStatus: [200, 201],
      });
      const autoOutlookConn = autoOutlookImap.json?.connector || autoOutlookImap.json;
      assert.ok(autoOutlookConn?.id);
      cleanupIds.push(autoOutlookConn.id);
      assert.equal(autoOutlookConn.config?.host, "outlook.office365.com");
      assert.equal(autoOutlookConn.config?.port, 993);
      assert.equal(autoOutlookConn.config?.tls, true);

      // 2. Google / Gmail OAuth 2.0 PKCE start -> pending redaction -> callback -> brain_gmail_oauth_complete -> connected redaction
      const startRes = await httpJson("/api/connectors/gmail/oauth/start", {
        method: "POST",
        body: {
          name: `E2E Gmail OAuth ${RUN_ID}`,
          topic_slug: `gmail-oauth-${RUN_ID}`,
          client_id: `google-client-${RUN_ID}.apps.googleusercontent.com`,
          client_secret: gmailState.expectedClientSecret,
          auth_base_url: `${mockGoogleBase}/o/oauth2/v2/auth`,
          token_url: `${mockGoogleBase}/token`,
          api_base_url: mockGoogleBase,
        },
        expectedStatus: 200,
      });
      const gmailConnId = startRes.json?.connector_id;
      assert.ok(gmailConnId, `gmail/oauth/start missing connector_id: ${startRes.text}`);
      cleanupIds.push(gmailConnId);

      const gmailAuthUrl = new URL(startRes.json.auth_url);
      assert.equal(gmailAuthUrl.searchParams.get("code_challenge_method"), "S256");
      assert.ok((gmailAuthUrl.searchParams.get("scope") || "").includes("gmail.readonly"));
      gmailState.expectedChallenge = gmailAuthUrl.searchParams.get("code_challenge");
      assert.ok(gmailState.expectedChallenge && gmailState.expectedChallenge.length === 43);

      const pendingList = await httpJson("/api/connectors", { expectedStatus: 200 });
      const pendingArr = Array.isArray(pendingList.json) ? pendingList.json : pendingList.json?.connectors || [];
      const pendingGmail = pendingArr.find((c) => c.id === gmailConnId);
      assert.equal(pendingGmail?.config?.code_verifier, "***", "Gmail code_verifier not redacted");
      assert.equal(pendingGmail?.config?.oauth_state, "***", "Gmail oauth_state not redacted");
      assert.equal(pendingGmail?.config?.client_secret, "***", "Gmail client_secret not redacted");
      assert.ok(!pendingList.text.includes(startRes.json.state), "Gmail raw oauth_state leaked");
      assert.ok(!pendingList.text.includes(gmailState.expectedClientSecret), "Gmail client_secret leaked");

      const cbRes = await httpJson(
        `/api/connectors/gmail/oauth/callback?code=${encodeURIComponent(gmailState.expectedAuthCode)}&state=${encodeURIComponent(startRes.json.state)}`,
        { token: "", expectedStatus: 200 }
      );
      assert.ok(cbRes.text.includes("brain_gmail_oauth_complete"), "Gmail callback HTML missing brain_gmail_oauth_complete");
      assert.ok(cbRes.text.includes("dijkstra@gmail.com"), "Gmail callback HTML missing account_email");

      const connectedList = await httpJson("/api/connectors", { expectedStatus: 200 });
      const connectedArr = Array.isArray(connectedList.json) ? connectedList.json : connectedList.json?.connectors || [];
      const connectedGmail = connectedArr.find((c) => c.id === gmailConnId);
      assert.equal(connectedGmail?.last_status, "connected");
      assert.equal(connectedGmail?.config?.account_email, "dijkstra@gmail.com");
      assert.equal(connectedGmail?.config?.access_token, "***");
      assert.equal(connectedGmail?.config?.refresh_token, "***");
      assert.ok(!connectedList.text.includes(gmailState.accessToken), "Gmail access_token leaked");
      assert.ok(!connectedList.text.includes(gmailState.refreshToken), "Gmail refresh_token leaked");

      return `Gmail PKCE S256 -> dijkstra@gmail.com + secret redaction + Auto-IMAP (imap.gmail.com & outlook.office365.com) OK`;
    } finally {
      gmailServer.close();
      for (const cid of cleanupIds) {
        await httpJson(`/api/connectors/${cid}`, { method: "DELETE", expectedStatus: [200, 204] }).catch(() => {});
      }
    }
  });

  await runTest("H4 regression: Gmail IMAP auth rejection -> HTTP 400 (no 401/WWW-Authenticate) + in-place email_imap->email_gmail upgrade + remote loopback /gmail/oauth/exchange", async () => {
    const cleanupIds = [];
    const imap = await startMockGimapRejectServer();
    const gState = {
      expectedChallenge: null,
      code: `mock_gmail_code_${RUN_ID}`,
      clientSecret: `h4_csec_${RUN_ID}`,
      accessToken: `h4_gmail_at_${RUN_ID}`,
      refreshToken: `h4_gmail_rt_${RUN_ID}`,
      tokenCalls: 0,
    };
    const googleServer = http.createServer((req, res) => {
      const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
      let rawBody = "";
      req.on("data", (c) => {
        rawBody += c.toString("utf8");
      });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        if (req.method === "POST" && pathname === "/token") {
          gState.tokenCalls += 1;
          const p = new URLSearchParams(rawBody);
          const computed = base64Url(crypto.createHash("sha256").update(p.get("code_verifier") || "").digest());
          if (p.get("code") !== gState.code || p.get("client_secret") !== gState.clientSecret || computed !== gState.expectedChallenge) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: "invalid_grant", error_description: "H4 mock PKCE/code/secret mismatch" }));
            return;
          }
          res.writeHead(200);
          res.end(JSON.stringify({ access_token: gState.accessToken, refresh_token: gState.refreshToken, expires_in: 3600, token_type: "Bearer" }));
          return;
        }
        if (req.method === "GET" && pathname === "/gmail/v1/users/me/profile") {
          if (req.headers["authorization"] !== `Bearer ${gState.accessToken}`) {
            res.writeHead(401);
            res.end(JSON.stringify({ error: { code: 401 } }));
            return;
          }
          res.writeHead(200);
          res.end(JSON.stringify({ emailAddress: `h4-upgrade-${RUN_ID}@gmail.com` }));
          return;
        }
        res.writeHead(404);
        res.end("{}");
      });
    });
    await new Promise((resolve) => googleServer.listen(0, "0.0.0.0", resolve));
    const mockGoogleBase = `http://${resolveMockHostForBrain()}:${googleServer.address().port}`;

    try {
      // 1. Upstream Gmail IMAP rejection must surface as HTTP 400 (never 401 + WWW-Authenticate: Bearer realm="brain")
      const rawPwd = `regular-google-password-${RUN_ID}`;
      const createRes = await httpJson("/api/connectors", {
        method: "POST",
        body: {
          name: `H4 Gmail IMAP ${RUN_ID}`,
          connector_type: "email_imap",
          topic_slug: `h4-gmail-${RUN_ID}`,
          enabled: true,
          config: { host: imap.host, port: imap.port, tls: false, username: `h4-upgrade-${RUN_ID}@gmail.com`, password: rawPwd, folder: "INBOX" },
        },
        expectedStatus: [200, 201],
      });
      const imapConn = createRes.json?.connector || createRes.json;
      assert.ok(imapConn?.id, `H4 IMAP connector create failed: ${createRes.text}`);
      cleanupIds.push(imapConn.id);

      const syncRes = await httpJson(`/api/connectors/${imapConn.id}/sync`, { method: "POST" });
      assert.equal(syncRes.status, 400, `Expected HTTP 400 for upstream Gmail IMAP rejection, got ${syncRes.status}: ${syncRes.text}`);
      assert.notEqual(syncRes.status, 401, "Upstream IMAP auth failure must NEVER return HTTP 401");
      assert.equal(syncRes.headers.get("www-authenticate"), null, "Upstream IMAP failure must not send WWW-Authenticate header");
      assert.ok(syncRes.text.includes("myaccount.google.com/apppasswords"), `Error body missing App Password guidance: ${syncRes.text}`);
      assert.ok(!syncRes.text.includes(rawPwd), "Raw IMAP password leaked in sync error body!");
      assert.ok(imap.state.logins >= 1, "Mock Gimap server never received LOGIN");

      let list = await httpJson("/api/connectors", { expectedStatus: 200 });
      let arr = list.json?.connectors || [];
      assert.equal(arr.find((c) => c.id === imapConn.id)?.last_status, "error");
      assert.equal(typeof list.json?.oauth_defaults?.google_client_id_configured, "boolean", "GET /api/connectors missing oauth_defaults");
      assert.equal(list.json?.oauth_defaults?.m365_client_id_configured, true);

      // 2. In-place upgrade of the SAME email_imap card to email_gmail via /gmail/oauth/start (localhost loopback redirect)
      const loopbackRedirect = "http://localhost:8787/api/connectors/gmail/oauth/callback";
      const startRes = await httpJson("/api/connectors/gmail/oauth/start", {
        method: "POST",
        body: {
          connector_id: imapConn.id,
          client_id: `h4-client-${RUN_ID}.apps.googleusercontent.com`,
          client_secret: gState.clientSecret,
          redirect_uri: loopbackRedirect,
          auth_base_url: `${mockGoogleBase}/o/oauth2/v2/auth`,
          token_url: `${mockGoogleBase}/token`,
          api_base_url: mockGoogleBase,
        },
        expectedStatus: 200,
      });
      assert.equal(startRes.json?.connector_id, imapConn.id, "gmail/oauth/start did not upgrade the existing connector in-place");
      assert.equal(startRes.json?.redirect_uri, loopbackRedirect);
      gState.expectedChallenge = new URL(startRes.json.auth_url).searchParams.get("code_challenge");

      list = await httpJson("/api/connectors", { expectedStatus: 200 });
      arr = list.json?.connectors || [];
      const upgraded = arr.find((c) => c.id === imapConn.id);
      assert.equal(upgraded?.connector_type, "email_gmail", `Expected in-place upgrade to email_gmail, got ${upgraded?.connector_type}`);
      assert.equal(upgraded?.config?.host, undefined, "Stale IMAP host not cleared on upgrade");
      assert.equal(upgraded?.config?.password, undefined, "Stale IMAP password not cleared on upgrade");
      assert.equal(upgraded?.config?.code_verifier, "***");
      assert.equal(upgraded?.config?.oauth_state, "***");
      assert.ok(!list.text.includes(startRes.json.state) && !list.text.includes(gState.clientSecret), "OAuth state / client_secret leaked");

      // 3. Remote Tailscale loopback exchange: bad state -> 400 (never 401), then pasted localhost redirect URL -> connected
      const badEx = await httpJson("/api/connectors/gmail/oauth/exchange", {
        method: "POST",
        body: { connector_id: imapConn.id, code_or_url: `http://localhost:8787/api/connectors/gmail/oauth/callback?state=bogus_${RUN_ID}&code=${gState.code}` },
      });
      assert.equal(badEx.status, 400, `Expected 400 for bogus OAuth state, got ${badEx.status}: ${badEx.text}`);
      assert.equal(badEx.headers.get("www-authenticate"), null);

      const pasted = `${loopbackRedirect}?state=${encodeURIComponent(startRes.json.state)}&code=${encodeURIComponent(gState.code)}&scope=email`;
      const exRes = await httpJson("/api/connectors/gmail/oauth/exchange", {
        method: "POST",
        body: { connector_id: imapConn.id, code_or_url: pasted },
        expectedStatus: 200,
      });
      assert.equal(exRes.json?.status, "connected");
      assert.equal(exRes.json?.connector_id, imapConn.id);
      assert.equal(exRes.json?.account_email, `h4-upgrade-${RUN_ID}@gmail.com`);

      list = await httpJson("/api/connectors", { expectedStatus: 200 });
      arr = list.json?.connectors || [];
      const connected = arr.find((c) => c.id === imapConn.id);
      assert.equal(connected?.last_status, "connected");
      assert.equal(connected?.config?.access_token, "***");
      assert.equal(connected?.config?.refresh_token, "***");
      assert.equal(connected?.config?.client_secret, "***");
      for (const secret of [gState.accessToken, gState.refreshToken, gState.clientSecret, rawPwd]) {
        assert.ok(!list.text.includes(secret), `Secret leaked in GET /api/connectors after exchange`);
      }

      return `IMAP NO [ALERT] -> 400 (no WWW-Authenticate) + in-place email_imap->email_gmail + loopback exchange -> connected OK`;
    } finally {
      imap.server.close();
      googleServer.close();
      for (const cid of cleanupIds) {
        await httpJson(`/api/connectors/${cid}`, { method: "DELETE", expectedStatus: [200, 204] }).catch(() => {});
      }
    }
  });
}

// ============================================================================
// Group 15: R5 — Live brain_pgdata Data Preservation Verification
// ============================================================================
async function suiteR5DataPreservation() {
  log("\n=== 15. R5: brain_pgdata Data Preservation Verification ===");

  await runTest("Pre-existing brain_pgdata memories, threads, topics & graph remain intact (>= baseline)", async () => {
    const { json } = await httpJson("/api/status", { expectedStatus: 200 });
    const c = json.counts;
    assert.ok(c && typeof c.memories === "number", "Missing /api/status counts");

    const nodesCount = c.nodes ?? c.graph_nodes;
    const edgesCount = c.edges ?? c.graph_edges;
    assert.equal(typeof nodesCount, "number", `Missing /api/status counts.nodes: ${JSON.stringify(c)}`);
    assert.equal(typeof edgesCount, "number", `Missing /api/status counts.edges: ${JSON.stringify(c)}`);

    if (ctx.baselineStatusCounts) {
      assert.ok(
        c.memories >= ctx.baselineStatusCounts.memories,
        `memories decreased during run: ${c.memories} < ${ctx.baselineStatusCounts.memories}`
      );
      assert.ok(
        c.threads >= ctx.baselineStatusCounts.threads,
        `threads decreased during run: ${c.threads} < ${ctx.baselineStatusCounts.threads}`
      );
      assert.ok(
        c.topics >= ctx.baselineStatusCounts.topics,
        `topics decreased during run: ${c.topics} < ${ctx.baselineStatusCounts.topics}`
      );
      const baseNodes = ctx.baselineStatusCounts.nodes ?? ctx.baselineStatusCounts.graph_nodes;
      const baseEdges = ctx.baselineStatusCounts.edges ?? ctx.baselineStatusCounts.graph_edges;
      if (typeof baseNodes === "number") {
        assert.ok(nodesCount >= baseNodes, `nodes decreased during run: ${nodesCount} < ${baseNodes}`);
      }
      if (typeof baseEdges === "number") {
        assert.ok(edgesCount >= baseEdges, `edges decreased during run: ${edgesCount} < ${baseEdges}`);
      }
    }

    if (!ALLOW_FRESH_DB) {
      assert.ok(c.memories >= 67768, `memories=${c.memories} < pre-upgrade historical baseline 67768`);
      assert.ok(c.threads >= 2347, `threads=${c.threads} < pre-upgrade historical baseline 2347`);
      assert.ok(c.topics >= 171, `topics=${c.topics} < pre-upgrade historical baseline 171`);
      assert.ok(nodesCount >= 204, `nodes=${nodesCount} < pre-upgrade historical baseline 204`);
      assert.ok(edgesCount >= 460, `edges=${edgesCount} < pre-upgrade historical baseline 460`);
    }

    return `memories=${c.memories}, threads=${c.threads}, topics=${c.topics}, nodes=${nodesCount}, edges=${edgesCount}`;
  });
}

// ============================================================================
// Main Runner
// ============================================================================
async function main() {
  const startAll = performance.now();
  log(`====================================================================`);
  log(` Brain E2E Verification Suite | target=${BRAIN_URL} | run=${RUN_ID}`);
  log(`====================================================================`);

  await suiteHealthAndStatus();

  if (SECURED_ONLY) {
    await suiteSecurityAndOAuth();
  } else {
    await suitePostgresDiskann();
    await suiteMcpLifecycle();
    await suiteCrossAgentContinuity();
    await suiteStdioBridge();
    await suiteRestAndImportExport();
    await suiteWebSocket();
    await suiteWriteBenchmark();
    await suiteSecurityAndOAuth();
    await suiteFrontendServing();
    await suiteR1ProjectsWorkspacesCodeGraph();
    await suiteR3AgentsWorkflowsScheduler();
    await suiteR4ConnectorsAndIngestion();
    await suiteR2BrowserGraphControls();
    await suiteR5DataPreservation();
  }

  const totalSec = ((performance.now() - startAll) / 1000).toFixed(2);
  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const skipped = results.filter((r) => r.status === "SKIP").length;

  log(`\n====================================================================`);
  log(` SUMMARY: ${passed} passed, ${failed} failed, ${skipped} skipped (${totalSec}s)`);
  log(`====================================================================`);

  if (failed > 0) {
    log("\nFailed checks:");
    for (const r of results.filter((x) => x.status === "FAIL")) {
      log(`  - ${r.name}: ${r.error}`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Fatal E2E runner error:", err);
  process.exit(1);
});
