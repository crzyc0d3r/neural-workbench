#!/usr/bin/env node
// Brain Cross-Platform Local Conversation Harvester
//
// Scans local disk for AI coding/chat agent histories on Linux, macOS, and Windows
// (plus default WSL distro when run on Windows):
//   - Antigravity (~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl)
//   - Claude Code (~/.claude/projects/<project>/<session>.jsonl)
//   - Claude Desktop Local-Agent / Cowork (Claude/local-agent-mode-sessions/.../.claude/projects/.../*.jsonl)
//   - OpenAI Codex CLI & Desktop (~/.codex/sessions, ~/.codex/archived_sessions, state_*.sqlite + thread_history_*.sqlite)
//   - Cursor IDE (~/.cursor/projects/<proj>/agent-transcripts/.../*.jsonl + Cursor/User/globalStorage/state.vscdb)
//   - Grok CLI (~/.grok/sessions/.../chat_history.jsonl + summary.json)
//   - Gemini CLI (~/.gemini/tmp/<hash>/chats/*.json)
//   - Optional ChatGPT / Claude / Grok export JSON files (--exports-dir)
//
// Uploads idempotently to Brain via POST /api/restore in bounded batches using
// deterministic UUIDs derived from (host, agent, sessionId, turnIndex), so
// re-running never creates duplicate threads or memories.
//
// Zero external npm dependencies (Node 22+ built-ins including node:sqlite).
// Safe to execute via stdin over SSH or HTTP:
//   curl -fsSL http://<brain>:8787/harvest.mjs | node --input-type=module - --url http://<brain>:8787

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAX_CONTENT_CHARS = 16000;
const BATCH_THREADS = 25;

const TOPIC_COLORS = [
  '#6366f1', '#06b6d4', '#10b981', '#f59e0b', '#ec4899',
  '#8b5cf6', '#14b8a6', '#f97316', '#3b82f6', '#84cc16',
];

let cachedDatabaseSync = undefined;
async function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const mod = await import('node:sqlite');
    cachedDatabaseSync = mod?.DatabaseSync || null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

function loadConfigDefaults(argv) {
  let configPath = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) configPath = argv[++i];
    else if (a.startsWith('--config=')) configPath = a.slice('--config='.length);
  }
  if (!configPath || !fs.existsSync(configPath)) return { configPath, data: {} };
  try {
    const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return { configPath, data: parsed && typeof parsed === 'object' ? parsed : {} };
  } catch (err) {
    throw new Error(`Invalid --config JSON (${configPath}): ${err.message}`);
  }
}

function parseIntervalMinutes(raw) {
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || String(n) !== String(raw).trim() || n < 1 || n > 1439) {
    throw new Error(`Invalid --interval-minutes "${raw}". Expected an integer between 1 and 1439.`);
  }
  return n;
}

function parseArgs(argv) {
  const { configPath, data: cfg } = loadConfigDefaults(argv);
  const cfgAgents = Array.isArray(cfg.agents) && cfg.agents.length > 0
    ? new Set(cfg.agents.map((s) => String(s).trim().toLowerCase()).filter(Boolean))
    : null;

  const opts = {
    url: process.env.BRAIN_URL || cfg.url || 'http://127.0.0.1:8787',
    apiKey: process.env.BRAIN_API_KEY || cfg.apiKey || '',
    host: cfg.host || os.hostname().replace(/\.local$/i, ''),
    exportsDir: cfg.exportsDir || '',
    stateFile: cfg.stateFile || '',
    configFile: configPath,
    full: false,
    dryRun: false,
    includeSubagents: Boolean(cfg.includeSubagents),
    noWsl: Boolean(cfg.noWsl),
    agents: cfgAgents, // null = all
    installScheduler: false,
    uninstallScheduler: false,
    schedulerStatus: false,
    intervalMinutes:
      typeof cfg.intervalMinutes === 'number' && cfg.intervalMinutes >= 1 && cfg.intervalMinutes <= 1439
        ? Math.trunc(cfg.intervalMinutes)
        : 5,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a.startsWith('--url=')) opts.url = a.slice('--url='.length);
    else if (a === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (a.startsWith('--api-key=')) opts.apiKey = a.slice('--api-key='.length);
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (a.startsWith('--host=')) opts.host = a.slice('--host='.length);
    else if (a === '--exports-dir' && argv[i + 1]) opts.exportsDir = argv[++i];
    else if (a.startsWith('--exports-dir=')) opts.exportsDir = a.slice('--exports-dir='.length);
    else if (a === '--state-file' && argv[i + 1]) opts.stateFile = argv[++i];
    else if (a.startsWith('--state-file=')) opts.stateFile = a.slice('--state-file='.length);
    else if (a === '--config' && argv[i + 1]) opts.configFile = argv[++i];
    else if (a.startsWith('--config=')) opts.configFile = a.slice('--config='.length);
    else if (a === '--agents' && argv[i + 1]) {
      opts.agents = new Set(argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    } else if (a.startsWith('--agents=')) {
      opts.agents = new Set(a.slice('--agents='.length).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    } else if (a === '--full') opts.full = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--include-subagents') opts.includeSubagents = true;
    else if (a === '--no-wsl') opts.noWsl = true;
    else if (a === '--install-scheduler') opts.installScheduler = true;
    else if (a === '--uninstall-scheduler') opts.uninstallScheduler = true;
    else if (a === '--scheduler-status') opts.schedulerStatus = true;
    else if (a === '--interval-minutes' && argv[i + 1]) {
      opts.intervalMinutes = parseIntervalMinutes(argv[++i]);
    } else if (a.startsWith('--interval-minutes=')) {
      opts.intervalMinutes = parseIntervalMinutes(a.slice('--interval-minutes='.length));
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  const schedActions = [opts.installScheduler, opts.uninstallScheduler, opts.schedulerStatus].filter(Boolean).length;
  if (schedActions > 1) {
    throw new Error('Specify at most one of --install-scheduler, --uninstall-scheduler, or --scheduler-status.');
  }

  opts.url = opts.url.trim().replace(/\/+$/, '');
  let parsedUrl;
  try {
    parsedUrl = new URL(opts.url);
  } catch {
    throw new Error(`Invalid --url "${opts.url}". Expected http:// or https:// URL.`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsedUrl.protocol}". Expected http: or https:.`);
  }
  return opts;
}

function printHelp() {
  console.log(`Brain Cross-Platform Local Conversation Harvester

Usage:
  node scripts/harvest-local.mjs [options]

Harvest Options:
  --url <url>                Brain server base URL (default: $BRAIN_URL or http://127.0.0.1:8787)
  --api-key <key>            Optional admin Bearer API key (default: $BRAIN_API_KEY)
  --host <name>              Stable machine label for deterministic thread IDs (default: hostname)
  --agents <a,b,...>         Comma-separated subset (antigravity,claude-code,claude-desktop,codex,cursor,opencode,grok,gemini-cli,copilot)
  --include-subagents        Include supported subagent histories
  --no-wsl                   Skip nested WSL distribution scan when running on Windows
  --exports-dir <dir>        Also import ChatGPT / Claude / Grok export JSON archives from <dir>
  --state-file <path>        Override watermark cache path (~/.cache/brain-harvest/watermark-*.json)
  --config <path>            Load JSON defaults (used by background scheduler)
  --full                     Ignore session watermarks and re-upload all sessions
  --dry-run                  Report counts or preview scheduler actions without modifying state

Background Scheduler Options (Windows Task Scheduler, macOS LaunchAgent, Linux systemd/cron):
  --install-scheduler        Install or update a silent periodic background harvest job
  --uninstall-scheduler      Remove the background harvest job and local launcher files
  --scheduler-status         Print JSON status of the background harvest job
  --interval-minutes <n>     Schedule interval in minutes, 1..1439 (default: 5)
  -h, --help                 Show this help message
`);
}

function resolveStateFilePath(opts) {
  if (opts.stateFile) return opts.stateFile;
  const urlKey = crypto.createHash('sha256').update(`${opts.url}|${opts.host}`).digest('hex').slice(0, 16);
  return path.join(os.homedir(), '.cache', 'brain-harvest', `watermark-${urlKey}.json`);
}

function loadWatermarkState(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { version: 1, sessions: {} };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed.sessions === 'object' && parsed.sessions) {
      return { version: 1, sessions: { ...parsed.sessions } };
    }
  } catch {
    // ignore corrupted cache and start clean
  }
  return { version: 1, sessions: {} };
}

function saveWatermarkState(filePath, state) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: 1, updated_at: new Date().toISOString(), sessions: state.sessions }),
      'utf8',
    );
    fs.renameSync(tmp, filePath);
  } catch {
    // non-fatal if cache directory is read-only
  }
}

function sessionFingerprint(session, defaultHost) {
  const host = session.host || defaultHost;
  const msgs = session.messages || [];
  const first = msgs[0];
  const last = msgs[msgs.length - 1];
  const payload = JSON.stringify([
    host,
    session.agent,
    session.sessionId,
    session.topicName,
    session.title,
    session.recap || '',
    msgs.length,
    first?.created_at || '',
    last?.created_at || '',
    last?.role || '',
    last?.content || '',
  ]);
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

async function checkServerThreadCount(opts) {
  try {
    const headers = {};
    if (opts.apiKey) headers['Authorization'] = `Bearer ${opts.apiKey}`;
    const res = await fetch(`${opts.url}/api/status`, {
      headers,
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const count = data?.counts?.threads;
    return typeof count === 'number' ? count : null;
  } catch {
    return null;
  }
}

function detUuid(key) {
  const hash = crypto.createHash('sha256').update(`brain-harvest-v1:${key}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function sanitizePgStr(val) {
  if (!val) return '';
  // PostgreSQL TEXT & JSONB reject embedded NUL (\x00) and lone UTF-16 surrogates
  const noNul = String(val).replace(/\x00/g, '');
  return typeof noNul.toWellFormed === 'function' ? noNul.toWellFormed() : noNul;
}

function sanitizeObj(obj) {
  if (typeof obj === 'string') return sanitizePgStr(obj);
  if (Array.isArray(obj)) return obj.map(sanitizeObj);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[sanitizePgStr(k)] = sanitizeObj(v);
    }
    return out;
  }
  return obj;
}

function slugify(str) {
  const s = sanitizePgStr(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return s || 'general';
}

function pickColor(slug) {
  let h = 0;
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return TOPIC_COLORS[h % TOPIC_COLORS.length];
}

function safeIso(raw, fallbackDate) {
  if (raw !== undefined && raw !== null && raw !== '') {
    let d;
    if (typeof raw === 'number') {
      d = new Date(raw > 1e11 ? raw : raw * 1000);
    } else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const n = Number(raw.trim());
      d = new Date(n > 1e11 ? n : n * 1000);
    } else {
      d = new Date(raw);
    }
    if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 2020 && d.getUTCFullYear() <= 2035) {
      return d.toISOString();
    }
  }
  const fb = fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime()) ? fallbackDate : new Date();
  if (fb.getUTCFullYear() >= 2020 && fb.getUTCFullYear() <= 2035) {
    return fb.toISOString();
  }
  return new Date().toISOString();
}

function toDateBucket(iso) {
  return iso.slice(0, 10);
}

function cleanText(text) {
  if (!text) return '';
  let s = sanitizePgStr(text).replace(/\r\n/g, '\n').trim();
  const userReqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (userReqMatch) {
    s = userReqMatch[1].trim();
  }
  const uqMatch = s.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (uqMatch) {
    s = uqMatch[1].trim();
  }
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  s = s.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '').trim();
  s = s.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '').trim();
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
  if (s.length > MAX_CONTENT_CHARS) {
    s = s.slice(0, MAX_CONTENT_CHARS) + '\n\n[...truncated during harvest...]';
  }
  return s;
}

function deriveTitle(messages, fallback) {
  const firstUser = messages.find((m) => m.role === 'user' && m.content.trim().length > 0);
  const base = (firstUser?.content || messages[0]?.content || fallback || 'Imported Conversation')
    .replace(/\s+/g, ' ')
    .replace(/^(\/[a-z0-9_-]+\s+)+/i, '')
    .trim();
  if (!base) return fallback || 'Imported Conversation';
  return base.length > 105 ? base.slice(0, 102) + '...' : base;
}

function deriveSummary(text) {
  const flat = sanitizePgStr(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > 220 ? flat.slice(0, 217) + '...' : flat;
}

function topicFromCwd(cwd, fallback) {
  if (!cwd || typeof cwd !== 'string') return fallback;
  const cleaned = cwd.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter((p) => p && !/^[A-Za-z]:$/.test(p));
  const last = parts[parts.length - 1];
  if (
    !last ||
    ['home', 'users', 'shlbnd', 'marc', 'bittr', 'root', 'code', 'projects', 'dev', 'mnt', 'c', 'd', 'e'].includes(
      last.toLowerCase(),
    )
  ) {
    return fallback;
  }
  return last;
}

function decodeProjectSlugDir(dirName, fallback = 'claude-code') {
  const parts = dirName.replace(/^-+/, '').split(/[-_]+/).filter(Boolean);
  const lower = parts.map((p) => p.toLowerCase());
  const codeIdx = lower.lastIndexOf('code');
  if (codeIdx >= 0 && codeIdx + 1 < parts.length) {
    return parts.slice(codeIdx + 1).join('-');
  }
  const last = parts[parts.length - 1];
  if (!last || ['shlbnd', 'home', 'users', 'marc', 'bittr', 'c', 'd', 'e'].includes(last.toLowerCase())) {
    return fallback;
  }
  return last;
}

function getAppConfigRoot(homeDir) {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support');
  }
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  }
  return path.join(homeDir, '.config');
}

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (e.isFile() && predicate(full, e.name)) {
      results.push(full);
    }
  }
  return results;
}

function extractBlocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      parts.push(block);
    } else if (
      block.type === 'text' ||
      block.type === 'input_text' ||
      block.type === 'output_text' ||
      block.type === 'markdown' ||
      (!block.type && typeof block.text === 'string')
    ) {
      if (typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text);
      }
    }
  }
  return parts.join('\n\n');
}

function isCodexPreamble(rawText) {
  return (
    rawText.startsWith('# AGENTS.md instructions') ||
    rawText.startsWith('<environment_context>') ||
    rawText.startsWith('<INSTRUCTIONS>') ||
    rawText.startsWith('<permissions instructions>')
  );
}

// ---------------------------------------------------------------------------
// 1. Antigravity Harvester
// ---------------------------------------------------------------------------
function harvestAntigravity(homeDir, opts) {
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(brainDir)) return [];

  const sessions = [];
  let dirs;
  try {
    dirs = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const convId = d.name;
    const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(transcriptPath)) continue;

    let raw;
    let stat;
    try {
      raw = fs.readFileSync(transcriptPath, 'utf8');
      stat = fs.statSync(transcriptPath);
    } catch {
      continue;
    }

    const messages = [];
    let hasExplicitUser = false;
    let detectedWorkspace = '';

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (obj.type === 'USER_INPUT') {
        const isExplicit = !obj.source || obj.source === 'USER_EXPLICIT';
        if (isExplicit) hasExplicitUser = true;
        if (!isExplicit && !opts.includeSubagents) continue;
        const text = cleanText(obj.content);
        if (!text) continue;
        if (
          !opts.includeSubagents &&
          (text.startsWith('<swarm_worker>') ||
            text.startsWith('You own ') ||
            text.startsWith('You are this swarm'))
        ) {
          continue;
        }
        messages.push({
          role: 'user',
          content: text,
          model: '',
          created_at: safeIso(obj.created_at, stat.mtime),
        });
      } else if (obj.type === 'PLANNER_RESPONSE') {
        const text = cleanText(obj.content);
        if (!text) continue;
        messages.push({
          role: 'assistant',
          content: text,
          model: typeof obj.model === 'string' ? obj.model : '',
          created_at: safeIso(obj.created_at, stat.mtime),
        });
      } else if (!detectedWorkspace && typeof obj.content === 'string') {
        const posixMatch = obj.content.match(/\/(?:home|Users)\/[^/\s]+\/code\/([A-Za-z0-9._-]+)/);
        const winMatch = obj.content.match(/[A-Za-z]:[\\/](?:Users[\\/][^\\/\s]+[\\/])?code[\\/]([A-Za-z0-9._-]+)/i);
        if (posixMatch) detectedWorkspace = posixMatch[1];
        else if (winMatch) detectedWorkspace = winMatch[1];
      }
    }

    if (messages.length === 0) continue;
    if (!hasExplicitUser && !opts.includeSubagents) continue;

    const topicName = detectedWorkspace || 'antigravity';
    sessions.push({
      sessionId: convId,
      agent: 'antigravity',
      topicName,
      title: deriveTitle(messages, `Antigravity Session ${convId.slice(0, 8)}`),
      messages,
      metadata: { host: opts.host, source_path: transcriptPath, original_session_id: convId },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// 2. Claude Code Harvester
// ---------------------------------------------------------------------------
function harvestClaudeCode(homeDir, opts) {
  const projectsDir = path.join(homeDir, '.claude', 'projects');
  if (!fs.existsSync(projectsDir)) return [];

  const files = walkFiles(projectsDir, (_full, name) => name.endsWith('.jsonl'));
  const sessions = [];

  for (const file of files) {
    if (!opts.includeSubagents && file.includes(`${path.sep}subagents${path.sep}`)) continue;

    let raw;
    let stat;
    try {
      raw = fs.readFileSync(file, 'utf8');
      stat = fs.statSync(file);
    } catch {
      continue;
    }

    const sessionId = path.basename(file, '.jsonl');
    const relDir = path.basename(path.dirname(file));
    let cwd = '';
    const messages = [];

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (!cwd && typeof obj.cwd === 'string') cwd = obj.cwd;
      if (obj.isMeta) continue;
      if (obj.isSidechain && !opts.includeSubagents) continue;

      if (obj.type === 'user' && obj.message) {
        const text = cleanText(extractBlocksText(obj.message.content));
        if (!text) continue;
        if (text.startsWith('<local-command-caveat>') || text.startsWith('<command-name>')) continue;
        messages.push({
          role: 'user',
          content: text,
          model: '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      } else if (obj.type === 'assistant' && obj.message) {
        const text = cleanText(extractBlocksText(obj.message.content));
        if (!text) continue;
        messages.push({
          role: 'assistant',
          content: text,
          model: typeof obj.message.model === 'string' ? obj.message.model : '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      }
    }

    if (messages.length === 0) continue;

    const topicName = topicFromCwd(cwd, decodeProjectSlugDir(relDir, 'claude-code'));
    sessions.push({
      sessionId,
      agent: 'claude-code',
      topicName,
      title: deriveTitle(messages, `Claude Code ${sessionId.slice(0, 8)}`),
      messages,
      metadata: { host: opts.host, cwd, source_path: file, original_session_id: sessionId },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// 3. Claude Desktop Local-Agent / Cowork Sessions Harvester
// ---------------------------------------------------------------------------
function harvestClaudeDesktop(homeDir, opts) {
  const baseDir = path.join(getAppConfigRoot(homeDir), 'Claude', 'local-agent-mode-sessions');
  if (!fs.existsSync(baseDir)) return [];

  const metaByCliId = new Map();
  const metaByShortPrefix = new Map();
  const metaFiles = walkFiles(baseDir, (_full, name) => /^local_.*\.json$/i.test(name));
  for (const lfile of metaFiles) {
    try {
      const d = JSON.parse(fs.readFileSync(lfile, 'utf8'));
      const cliId = String(d?.cliSessionId || '');
      const sessId = String(d?.sessionId || path.basename(lfile, '.json'));
      const short = sessId.replace(/^local_/, '').slice(0, 8);
      const folders = Array.isArray(d?.userSelectedFolders) ? d.userSelectedFolders : [];
      const folder = typeof folders[0] === 'string' ? folders[0] : '';
      const info = {
        sessionId: sessId,
        title: typeof d?.title === 'string' ? d.title.trim() : '',
        folder,
        model: typeof d?.model === 'string' ? d.model : '',
      };
      if (cliId) metaByCliId.set(cliId, info);
      if (short) metaByShortPrefix.set(short, info);
    } catch {
      // ignore unreadable metadata file
    }
  }

  const jsonlFiles = walkFiles(
    baseDir,
    (full, name) =>
      name.endsWith('.jsonl') &&
      name !== 'audit.jsonl' &&
      full.includes(`${path.sep}.claude${path.sep}`),
  );

  const sessions = [];
  for (const jfile of jsonlFiles) {
    if (!opts.includeSubagents && jfile.includes(`${path.sep}subagents${path.sep}`)) continue;

    let raw;
    let stat;
    try {
      raw = fs.readFileSync(jfile, 'utf8');
      stat = fs.statSync(jfile);
    } catch {
      continue;
    }

    const cliId = path.basename(jfile, '.jsonl');
    let info = metaByCliId.get(cliId);
    if (!info) {
      for (const part of jfile.split(path.sep)) {
        if (part.length === 8 && metaByShortPrefix.has(part)) {
          info = metaByShortPrefix.get(part);
          break;
        }
      }
    }
    info = info || {};

    let cwd = info.folder || '';
    const messages = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.isMeta) continue;
      if (obj.isSidechain && !opts.includeSubagents) continue;
      if (!cwd && typeof obj.cwd === 'string' && !obj.cwd.includes('local-agent-mode-sessions')) {
        cwd = obj.cwd;
      }
      if (obj.type === 'user' && obj.message) {
        const txt = cleanText(extractBlocksText(obj.message.content));
        if (!txt || txt.startsWith('<local-command-caveat>') || txt.startsWith('<command-name>')) {
          continue;
        }
        messages.push({
          role: 'user',
          content: txt,
          model: '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      } else if (obj.type === 'assistant' && obj.message) {
        const txt = cleanText(extractBlocksText(obj.message.content));
        if (!txt) continue;
        messages.push({
          role: 'assistant',
          content: txt,
          model: typeof obj.message.model === 'string' ? obj.message.model : info.model || '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      }
    }

    if (messages.length === 0) continue;

    const topicName = topicFromCwd(cwd, 'claude-desktop');
    const rawTitle = info.title || '';
    let title =
      rawTitle && rawTitle.length >= 4
        ? rawTitle
        : deriveTitle(messages, `Claude Desktop ${cliId.slice(0, 8)}`);
    if (title.length > 105) title = title.slice(0, 102) + '...';
    const baseSessId = info.sessionId || cliId;
    sessions.push({
      sessionId: `${baseSessId}:${cliId}`,
      agent: 'claude-desktop',
      topicName,
      title,
      messages,
      metadata: {
        host: opts.host,
        cwd,
        source_path: jfile,
        original_session_id: baseSessId,
      },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// 4. Codex CLI & Desktop Harvester (active JSONL + archived JSONL + SQLite)
// ---------------------------------------------------------------------------
function harvestCodexJsonlDir(dirPath, opts, seenIds) {
  if (!fs.existsSync(dirPath)) return [];
  const files = walkFiles(dirPath, (_full, name) => name.endsWith('.jsonl'));
  const sessions = [];

  for (const file of files) {
    let raw;
    let stat;
    try {
      raw = fs.readFileSync(file, 'utf8');
      stat = fs.statSync(file);
    } catch {
      continue;
    }

    let sessionId = path.basename(file, '.jsonl');
    let cwd = '';
    let lastModel = '';
    let isSubagent = false;
    const messages = [];

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (obj.type === 'session_meta' && obj.payload) {
        if (obj.payload.id) sessionId = String(obj.payload.id);
        if (obj.payload.cwd) cwd = String(obj.payload.cwd);
        if (obj.payload.parent_thread_id || obj.payload.forked_from_id) isSubagent = true;
      } else if (obj.type === 'turn_context' && obj.payload) {
        if (obj.payload.cwd && !cwd) cwd = String(obj.payload.cwd);
        if (obj.payload.model) lastModel = String(obj.payload.model);
      } else if (obj.type === 'response_item' && obj.payload && obj.payload.type === 'message') {
        const role = obj.payload.role;
        if (role !== 'user' && role !== 'assistant') continue;
        const rawText = extractBlocksText(obj.payload.content);
        if (!rawText) continue;
        if (role === 'user' && isCodexPreamble(rawText)) continue;
        const text = cleanText(rawText);
        if (!text) continue;
        messages.push({
          role,
          content: text,
          model: role === 'assistant' ? lastModel : '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      }
    }

    if (messages.length === 0) continue;
    if (isSubagent && !opts.includeSubagents) continue;
    if (seenIds.has(sessionId)) continue;
    seenIds.add(sessionId);

    const topicName = topicFromCwd(cwd, 'codex');
    sessions.push({
      sessionId,
      agent: 'codex',
      topicName,
      title: deriveTitle(messages, `Codex Session ${sessionId.slice(0, 8)}`),
      messages,
      metadata: { host: opts.host, cwd, source_path: file, original_session_id: sessionId },
    });
  }
  return sessions;
}

async function harvestCodexSqlitePair(stateDbPath, historyDbPath, opts, seenIds) {
  if (!fs.existsSync(stateDbPath) || !fs.existsSync(historyDbPath)) return [];
  const DatabaseSync = await getDatabaseSync();
  if (!DatabaseSync) return [];

  let sdb;
  let hdb;
  try {
    sdb = new DatabaseSync(stateDbPath, { readOnly: true });
    hdb = new DatabaseSync(historyDbPath, { readOnly: true });
  } catch {
    try { sdb?.close(); } catch {}
    try { hdb?.close(); } catch {}
    return [];
  }

  const sessions = [];
  try {
    const subagentIds = new Set();
    if (!opts.includeSubagents) {
      try {
        const cols = sdb.prepare('PRAGMA table_info(thread_spawn_edges)').all();
        const childCol = cols.find((c) => /child|target|spawn/i.test(String(c.name || '')))?.name;
        if (childCol) {
          for (const r of sdb.prepare(`SELECT "${childCol}" AS cid FROM thread_spawn_edges`).all()) {
            if (r?.cid) subagentIds.add(String(r.cid));
          }
        }
      } catch {
        // optional table
      }
    }

    const threadsMeta = new Map();
    try {
      for (const r of sdb
        .prepare('SELECT id, cwd, title, created_at, updated_at, source FROM threads')
        .all()) {
        threadsMeta.set(String(r.id), {
          cwd: String(r.cwd || ''),
          title: String(r.title || '').trim(),
          source: String(r.source || 'codex-sqlite'),
        });
      }
    } catch {
      // optional metadata
    }

    const byThread = new Map();
    const stmt = hdb.prepare(
      `SELECT thread_id, turn_id, rollout_ordinal, created_at_ms, item_type, item_json
       FROM thread_items
       WHERE item_type IN ('userMessage', 'agentMessage')
       ORDER BY thread_id, rollout_ordinal ASC`,
    );

    for (const row of stmt.all()) {
      const tid = String(row.thread_id || '');
      if (!tid || subagentIds.has(tid) || seenIds.has(tid)) continue;
      let obj;
      try {
        obj = JSON.parse(String(row.item_json || '{}'));
      } catch {
        continue;
      }

      if (row.item_type === 'userMessage') {
        const rawText = extractBlocksText(obj.content);
        if (!rawText || isCodexPreamble(rawText)) continue;
        const text = cleanText(rawText);
        if (!text) continue;
        if (!byThread.has(tid)) byThread.set(tid, []);
        byThread.get(tid).push({
          role: 'user',
          content: text,
          model: '',
          turn_id: row.turn_id,
          phase: 'user',
          created_at: safeIso(row.created_at_ms),
        });
      } else if (row.item_type === 'agentMessage') {
        const rawText =
          typeof obj.text === 'string' ? obj.text : extractBlocksText(obj.content);
        const text = cleanText(rawText);
        if (!text) continue;
        const phase = String(obj.phase || '');
        if (!byThread.has(tid)) byThread.set(tid, []);
        const msgs = byThread.get(tid);
        const prev = msgs[msgs.length - 1];
        if (prev && prev.role === 'assistant' && prev.turn_id === row.turn_id) {
          if (phase === 'final_answer' && prev.phase !== 'final_answer') {
            prev.content = text;
            prev.phase = phase;
            prev.created_at = safeIso(row.created_at_ms);
          } else {
            prev.content = cleanText(`${prev.content}\n\n${text}`);
            prev.created_at = safeIso(row.created_at_ms);
          }
        } else {
          msgs.push({
            role: 'assistant',
            content: text,
            model: '',
            turn_id: row.turn_id,
            phase,
            created_at: safeIso(row.created_at_ms),
          });
        }
      }
    }

    for (const [tid, msgs] of byThread.entries()) {
      if (!msgs.some((m) => m.role === 'user')) continue;
      for (const m of msgs) {
        delete m.turn_id;
        delete m.phase;
      }
      const meta = threadsMeta.get(tid) || {};
      const cwd = (meta.cwd || '').replace(/^\\\\\?\\/, '');
      const topicName = topicFromCwd(cwd, 'codex');
      let title =
        meta.title && meta.title.length >= 4
          ? meta.title
          : deriveTitle(msgs, `Codex Session ${tid.slice(0, 8)}`);
      if (title.length > 105) title = title.slice(0, 102) + '...';
      seenIds.add(tid);
      sessions.push({
        sessionId: tid,
        agent: 'codex',
        topicName,
        title,
        messages: msgs,
        metadata: {
          host: opts.host,
          cwd,
          source: meta.source || 'codex-sqlite',
          source_path: historyDbPath,
          original_session_id: tid,
        },
      });
    }
  } finally {
    try { sdb.close(); } catch {}
    try { hdb.close(); } catch {}
  }

  return sessions;
}

async function harvestCodex(homeDir, opts) {
  const codexRoot = path.join(homeDir, '.codex');
  if (!fs.existsSync(codexRoot)) return [];

  const seenIds = new Set();
  const sessions = [
    ...harvestCodexJsonlDir(path.join(codexRoot, 'sessions'), opts, seenIds),
    ...harvestCodexJsonlDir(path.join(codexRoot, 'archived_sessions'), opts, seenIds),
  ];

  const sqliteDirs = [codexRoot, path.join(codexRoot, 'sqlite')];
  for (const dir of sqliteDirs) {
    if (!fs.existsSync(dir)) continue;
    const stateDb = path.join(dir, 'state_5.sqlite');
    const histDb = path.join(dir, 'thread_history_1.sqlite');
    if (fs.existsSync(stateDb) && fs.existsSync(histDb)) {
      const sqlSessions = await harvestCodexSqlitePair(stateDb, histDb, opts, seenIds);
      sessions.push(...sqlSessions);
    }
  }

  return sessions;
}

// ---------------------------------------------------------------------------
// 5. Cursor IDE Harvester (agent-transcripts JSONL + globalStorage/state.vscdb)
// ---------------------------------------------------------------------------
async function harvestCursor(homeDir, opts) {
  const sessions = [];
  const seenIds = new Set();

  // 5A. ~/.cursor/projects/*/agent-transcripts/**/*.jsonl
  const projectsDir = path.join(homeDir, '.cursor', 'projects');
  if (fs.existsSync(projectsDir)) {
    const files = walkFiles(
      projectsDir,
      (full, name) =>
        name.endsWith('.jsonl') && full.includes(`${path.sep}agent-transcripts${path.sep}`),
    );

    for (const file of files) {
      if (!opts.includeSubagents && file.includes(`${path.sep}subagents${path.sep}`)) continue;
      let raw;
      let stat;
      try {
        raw = fs.readFileSync(file, 'utf8');
        stat = fs.statSync(file);
      } catch {
        continue;
      }

      const sessionId = path.basename(file, '.jsonl');
      const parts = file.split(path.sep);
      const projIdx = parts.lastIndexOf('projects') + 1;
      const projFolder = projIdx > 0 && projIdx < parts.length ? parts[projIdx] : 'cursor';
      let topicName = 'cursor';
      if (!/^\d+$/.test(projFolder) && !projFolder.includes('Temp')) {
        topicName = decodeProjectSlugDir(projFolder, 'cursor');
      }

      const messages = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const role = obj.role;
        if (role !== 'user' && role !== 'assistant') continue;
        const msg = obj.message || {};
        const text = cleanText(extractBlocksText(msg.content || obj.content || ''));
        if (!text) continue;
        messages.push({
          role,
          content: text,
          model: typeof msg.model === 'string' ? msg.model : '',
          created_at: safeIso(obj.timestamp, stat.mtime),
        });
      }

      if (messages.length === 0 || !messages.some((m) => m.role === 'user')) continue;
      seenIds.add(sessionId);
      sessions.push({
        sessionId,
        agent: 'cursor',
        topicName,
        title: deriveTitle(messages, `Cursor Session ${sessionId.slice(0, 8)}`),
        messages,
        metadata: { host: opts.host, source_path: file, original_session_id: sessionId },
      });
    }
  }

  // 5B. Cursor/User/globalStorage/state.vscdb (composerData + bubbleId)
  const vscdbPath = path.join(getAppConfigRoot(homeDir), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  const DatabaseSync = await getDatabaseSync();
  if (fs.existsSync(vscdbPath) && DatabaseSync) {
    let db;
    try {
      db = new DatabaseSync(vscdbPath, { readOnly: true });
      const bubblesByComp = new Map();
      const bubbleStmt = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'");
      for (const row of bubbleStmt.all()) {
        if (!row?.value) continue;
        const kparts = String(row.key).split(':');
        if (kparts.length < 3) continue;
        const cid = kparts[1];
        const bid = kparts[2];
        if (seenIds.has(cid)) continue;
        let b;
        try {
          b = JSON.parse(String(row.value));
        } catch {
          continue;
        }
        const role = b.type === 1 ? 'user' : b.type === 2 ? 'assistant' : null;
        if (!role) continue;
        const txt = cleanText(b.text || b.rawText || '');
        if (!txt) continue;
        if (!bubblesByComp.has(cid)) bubblesByComp.set(cid, new Map());
        bubblesByComp.get(cid).set(bid, {
          role,
          content: txt,
          model: typeof b?.modelInfo?.modelName === 'string' ? b.modelInfo.modelName : '',
          createdRaw: b.createdAt || b?.timingInfo?.clientStartTime,
        });
      }

      const compStmt = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'");
      for (const row of compStmt.all()) {
        if (!row?.value) continue;
        const cid = String(row.key).slice('composerData:'.length);
        if (!cid || seenIds.has(cid)) continue;
        let cd;
        try {
          cd = JSON.parse(String(row.value));
        } catch {
          continue;
        }
        const compCreated = cd.createdAt;
        const compUpdated = cd.lastUpdatedAt || compCreated;
        const fallbackDate =
          typeof compCreated === 'number'
            ? new Date(compCreated > 1e11 ? compCreated : compCreated * 1000)
            : new Date();
        const headers = Array.isArray(cd.fullConversationHeadersOnly)
          ? cd.fullConversationHeadersOnly
          : [];
        const compBubbles = bubblesByComp.get(cid);
        const rawMessages = [];

        if (headers.length > 0 && compBubbles) {
          for (const h of headers) {
            const b = h?.bubbleId ? compBubbles.get(h.bubbleId) : null;
            if (b) {
              rawMessages.push({
                role: b.role,
                content: b.content,
                model: b.model,
                created_at: safeIso(b.createdRaw || compUpdated, fallbackDate),
              });
            }
          }
        } else if (Array.isArray(cd.conversation) && cd.conversation.length > 0) {
          for (const b of cd.conversation) {
            const role = b?.type === 1 ? 'user' : b?.type === 2 ? 'assistant' : null;
            if (!role) continue;
            const txt = cleanText(b.text || b.rawText || '');
            if (!txt) continue;
            rawMessages.push({
              role,
              content: txt,
              model: typeof b?.modelInfo?.modelName === 'string' ? b.modelInfo.modelName : '',
              created_at: safeIso(b.createdAt || compUpdated, fallbackDate),
            });
          }
        } else if (compBubbles) {
          for (const b of compBubbles.values()) {
            rawMessages.push({
              role: b.role,
              content: b.content,
              model: b.model,
              created_at: safeIso(b.createdRaw || compUpdated, fallbackDate),
            });
          }
        }

        if (rawMessages.length === 0 || !rawMessages.some((m) => m.role === 'user')) continue;

        const mergedMessages = [];
        for (const m of rawMessages) {
          const prev = mergedMessages[mergedMessages.length - 1];
          if (prev && prev.role === 'assistant' && m.role === 'assistant') {
            prev.content = cleanText(`${prev.content}\n\n${m.content}`);
            if (m.model && !prev.model) prev.model = m.model;
          } else {
            mergedMessages.push(m);
          }
        }

        const rawName = typeof cd.name === 'string' ? cd.name.trim() : '';
        let title =
          rawName && rawName.length >= 4
            ? rawName
            : deriveTitle(mergedMessages, `Cursor Composer ${cid.slice(0, 8)}`);
        if (title.length > 105) title = title.slice(0, 102) + '...';
        seenIds.add(cid);
        sessions.push({
          sessionId: cid,
          agent: 'cursor',
          topicName: 'cursor',
          title,
          messages: mergedMessages,
          metadata: { host: opts.host, source_path: vscdbPath, original_session_id: cid },
        });
      }
    } catch {
      // skip if state.vscdb is locked or unreadable
    } finally {
      try { db?.close(); } catch {}
    }
  }

  return sessions;
}

// ---------------------------------------------------------------------------
// 6. Grok CLI Harvester (~/.grok/sessions/**/chat_history.jsonl)
// ---------------------------------------------------------------------------
function harvestGrokCli(homeDir, opts) {
  const sessionsDir = path.join(homeDir, '.grok', 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];

  const chatFiles = walkFiles(sessionsDir, (_full, name) => name === 'chat_history.jsonl');
  const sessions = [];

  for (const chatFile of chatFiles) {
    const sdir = path.dirname(chatFile);
    const summaryFile = path.join(sdir, 'summary.json');
    let summary = {};
    if (fs.existsSync(summaryFile)) {
      try {
        summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
      } catch {
        summary = {};
      }
    }

    let raw;
    let stat;
    try {
      raw = fs.readFileSync(chatFile, 'utf8');
      stat = fs.statSync(chatFile);
    } catch {
      continue;
    }

    const sessionId = String(summary?.info?.id || path.basename(sdir));
    const cwd = String(summary?.info?.cwd || '');
    const defaultModel = String(summary?.current_model_id || '');
    const createdTs = safeIso(summary?.created_at, stat.mtime);
    const updatedTs = safeIso(summary?.updated_at || summary?.last_active_at, stat.mtime);

    const messages = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.synthetic_reason) continue;
      const mtype = obj.type || obj.role;
      if (mtype === 'user') {
        const rawTxt = extractBlocksText(obj.content);
        if (!rawTxt) continue;
        if (
          (rawTxt.includes('<user_info>') || rawTxt.includes('<system-reminder>')) &&
          !rawTxt.includes('<user_query>')
        ) {
          continue;
        }
        const txt = cleanText(rawTxt);
        if (!txt) continue;
        messages.push({
          role: 'user',
          content: txt,
          model: '',
          created_at: obj.timestamp ? safeIso(obj.timestamp, stat.mtime) : createdTs,
        });
      } else if (mtype === 'assistant') {
        const rawTxt =
          typeof obj.content === 'string' ? obj.content : extractBlocksText(obj.content);
        const txt = cleanText(rawTxt);
        if (!txt) continue;
        messages.push({
          role: 'assistant',
          content: txt,
          model: typeof obj.model === 'string' ? obj.model : defaultModel,
          created_at: obj.timestamp ? safeIso(obj.timestamp, stat.mtime) : updatedTs,
        });
      }
    }

    if (messages.length === 0 || !messages.some((m) => m.role === 'user')) continue;
    messages[messages.length - 1].created_at = updatedTs;

    const topicName = topicFromCwd(cwd, 'grok');
    const rawTitle = String(summary?.generated_title || summary?.session_summary || '').trim();
    let title =
      rawTitle && rawTitle.length >= 4
        ? rawTitle
        : deriveTitle(messages, `Grok Session ${sessionId.slice(0, 8)}`);
    if (title.length > 105) title = title.slice(0, 102) + '...';
    sessions.push({
      sessionId,
      agent: 'grok',
      topicName,
      title,
      recap: String(summary?.last_recap || summary?.last_turn_summary || '').trim(),
      messages,
      metadata: { host: opts.host, cwd, source_path: chatFile, original_session_id: sessionId },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// 7. Gemini CLI Harvester
// ---------------------------------------------------------------------------
function harvestGeminiCli(homeDir, opts) {
  const tmpDir = path.join(homeDir, '.gemini', 'tmp');
  if (!fs.existsSync(tmpDir)) return [];

  const files = walkFiles(
    tmpDir,
    (full, name) => name.endsWith('.json') && full.includes(`${path.sep}chats${path.sep}`),
  );
  const sessions = [];

  for (const file of files) {
    let data;
    let stat;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    const rawMsgs = Array.isArray(data?.messages) ? data.messages : [];
    const messages = [];
    for (const m of rawMsgs) {
      const role =
        m.type === 'user' || m.role === 'user'
          ? 'user'
          : m.type === 'gemini' || m.role === 'assistant'
            ? 'assistant'
            : null;
      if (!role) continue;
      const text = cleanText(extractBlocksText(m.content || m.text || ''));
      if (!text) continue;
      messages.push({
        role,
        content: text,
        model: typeof m.model === 'string' ? m.model : '',
        created_at: safeIso(m.timestamp, stat.mtime),
      });
    }
    if (messages.length === 0) continue;
    const sessionId = String(data?.sessionId || path.basename(file, '.json'));
    sessions.push({
      sessionId,
      agent: 'gemini-cli',
      topicName: 'gemini-cli',
      title: deriveTitle(messages, `Gemini CLI ${sessionId.slice(0, 8)}`),
      messages,
      metadata: { host: opts.host, source_path: file, original_session_id: sessionId },
    });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// 8. OpenCode CLI Harvester (SQLite opencode.db + legacy JSON storage)
// ---------------------------------------------------------------------------
async function harvestOpenCode(homeDir, opts) {
  const sessions = [];
  const seenSessions = new Set();
  const dbCandidates = [
    path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db'),
  ];
  if (os.platform() === 'win32' && process.env.LOCALAPPDATA) {
    dbCandidates.push(path.join(process.env.LOCALAPPDATA, 'opencode', 'opencode.db'));
  }

  const DatabaseSync = await getDatabaseSync();
  if (DatabaseSync) {
    for (const dbPath of [...new Set(dbCandidates)]) {
      if (!fs.existsSync(dbPath)) continue;
      let db;
      try {
        db = new DatabaseSync(dbPath, { open: true, readOnly: true });
        const tables = new Set(
          db
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .all()
            .map((r) => r.name),
        );
        if (!tables.has('session_v2') || !tables.has('session_message')) continue;

        const hasPart = tables.has('session_part');
        const rows = db
          .prepare(
            'SELECT id, parent_id, directory, title, model, time_created, time_updated FROM session_v2 ORDER BY time_updated ASC',
          )
          .all();
        const msgStmt = db.prepare(
          'SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC',
        );
        const partStmt = hasPart
          ? db.prepare(
              'SELECT ordinal, type, data FROM session_part WHERE message_id = ? ORDER BY ordinal ASC',
            )
          : null;

        for (const sRow of rows) {
          const sessionId = String(sRow.id || '').trim();
          if (!sessionId || seenSessions.has(sessionId)) continue;
          if (sRow.parent_id && !opts.includeSubagents) continue;

          const msgRows = msgStmt.all(sessionId);
          const messages = [];
          for (const m of msgRows) {
            let mData = {};
            try {
              mData = JSON.parse(m.data || '{}');
            } catch {
              mData = {};
            }
            const rawRole = String(mData.role || m.type || '').toLowerCase();
            const role =
              rawRole === 'user'
                ? 'user'
                : rawRole === 'assistant' || rawRole === 'model'
                  ? 'assistant'
                  : null;
            if (!role) continue;

            const textParts = [];
            if (partStmt) {
              const parts = partStmt.all(m.id);
              for (const p of parts) {
                let pData = {};
                try {
                  pData = JSON.parse(p.data || '{}');
                } catch {
                  pData = {};
                }
                const pType = String(p.type || pData.type || '').toLowerCase();
                if (pType === 'text' || !pType) {
                  const t = pData.text || pData.content || '';
                  if (typeof t === 'string' && t.trim()) textParts.push(t.trim());
                }
              }
            }
            if (textParts.length === 0) {
              const fallbackTxt = extractBlocksText(mData.content || mData.text || mData.parts || '');
              if (fallbackTxt) textParts.push(fallbackTxt);
            }

            const cleaned = cleanText(textParts.join('\n\n'));
            if (!cleaned) continue;
            messages.push({
              role,
              content: cleaned,
              model: String(mData.modelID || mData.model || sRow.model || ''),
              created_at: safeIso(m.time_created || mData?.time?.created, new Date()),
            });
          }

          if (messages.length === 0 || !messages.some((x) => x.role === 'user')) continue;
          seenSessions.add(sessionId);
          const cwd = String(sRow.directory || '');
          sessions.push({
            sessionId,
            agent: 'opencode',
            topicName: topicFromCwd(cwd, 'opencode'),
            title:
              String(sRow.title || '').trim() ||
              deriveTitle(messages, `OpenCode ${sessionId.slice(0, 8)}`),
            messages,
            metadata: {
              host: opts.host,
              cwd,
              source_path: dbPath,
              original_session_id: sessionId,
            },
          });
        }
      } catch {
        // ignore locked/corrupt DB and continue
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }
  }

  // Legacy OpenCode v1 JSON storage (~/.local/share/opencode/storage/session/<proj>/<ses>.json)
  const v1Root = path.join(homeDir, '.local', 'share', 'opencode', 'storage');
  const v1SessionDir = path.join(v1Root, 'session');
  if (fs.existsSync(v1SessionDir)) {
    const sFiles = walkFiles(v1SessionDir, (_full, name) => name.endsWith('.json'));
    for (const sf of sFiles) {
      let sObj;
      let stat;
      try {
        sObj = JSON.parse(fs.readFileSync(sf, 'utf8'));
        stat = fs.statSync(sf);
      } catch {
        continue;
      }
      const sessionId = String(sObj?.id || path.basename(sf, '.json')).trim();
      if (!sessionId || seenSessions.has(sessionId)) continue;
      if (sObj?.parentID && !opts.includeSubagents) continue;

      const msgDir = path.join(v1Root, 'message', sessionId);
      if (!fs.existsSync(msgDir)) continue;
      const mFiles = walkFiles(msgDir, (_full, name) => name.endsWith('.json')).sort();
      const messages = [];
      for (const mf of mFiles) {
        let mObj;
        try {
          mObj = JSON.parse(fs.readFileSync(mf, 'utf8'));
        } catch {
          continue;
        }
        const role =
          mObj?.role === 'user' ? 'user' : mObj?.role === 'assistant' ? 'assistant' : null;
        if (!role) continue;
        const partDir = path.join(v1Root, 'part', String(mObj.id || path.basename(mf, '.json')));
        const textChunks = [];
        if (fs.existsSync(partDir)) {
          for (const pf of walkFiles(partDir, (_f, n) => n.endsWith('.json')).sort()) {
            try {
              const pObj = JSON.parse(fs.readFileSync(pf, 'utf8'));
              if ((!pObj.type || pObj.type === 'text') && typeof pObj.text === 'string') {
                textChunks.push(pObj.text);
              }
            } catch {
              // ignore
            }
          }
        }
        const txt = cleanText(textChunks.join('\n\n') || extractBlocksText(mObj.content || ''));
        if (!txt) continue;
        messages.push({
          role,
          content: txt,
          model: String(mObj?.modelID || ''),
          created_at: safeIso(mObj?.time?.created, stat.mtime),
        });
      }
      if (messages.length === 0 || !messages.some((x) => x.role === 'user')) continue;
      seenSessions.add(sessionId);
      const cwd = String(sObj?.directory || '');
      sessions.push({
        sessionId,
        agent: 'opencode',
        topicName: topicFromCwd(cwd, 'opencode'),
        title: String(sObj?.title || '').trim() || deriveTitle(messages, `OpenCode ${sessionId.slice(0, 8)}`),
        messages,
        metadata: { host: opts.host, cwd, source_path: sf, original_session_id: sessionId },
      });
    }
  }

  return sessions;
}

// ---------------------------------------------------------------------------
// 9. GitHub Copilot CLI Harvester (~/.copilot/session-state)
// ---------------------------------------------------------------------------
function harvestCopilotCli(homeDir, opts) {
  const copilotHome = process.env.COPILOT_HOME || path.join(homeDir, '.copilot');
  const stateDir = path.join(copilotHome, 'session-state');
  if (!fs.existsSync(stateDir)) return [];

  const files = walkFiles(
    stateDir,
    (_full, name) => name.endsWith('.jsonl') || name.endsWith('.json'),
  );
  const sessions = [];
  const seenSessions = new Set();

  for (const file of files) {
    let raw;
    let stat;
    try {
      raw = fs.readFileSync(file, 'utf8');
      stat = fs.statSync(file);
    } catch {
      continue;
    }

    const baseName = path.basename(file);
    const parentName = path.basename(path.dirname(file));
    const defaultId =
      baseName === 'events.jsonl' || baseName === 'transcript.jsonl' || baseName === 'session.json'
        ? parentName
        : baseName.replace(/\.(jsonl|json)$/i, '');

    const messages = [];
    let sessionId = defaultId;
    let cwd = '';
    let titleHint = '';

    if (file.endsWith('.jsonl')) {
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (!cwd && typeof obj?.data?.cwd === 'string') cwd = obj.data.cwd;
        if (!cwd && typeof obj?.cwd === 'string') cwd = obj.cwd;
        if (typeof obj?.sessionId === 'string' && obj.sessionId) sessionId = obj.sessionId;
        if (typeof obj?.data?.sessionId === 'string' && obj.data.sessionId) {
          sessionId = obj.data.sessionId;
        }

        const evType = String(obj.type || obj.role || '').toLowerCase();
        let role = null;
        if (evType === 'user' || evType === 'user.message' || evType === 'user_message') {
          role = 'user';
        } else if (
          evType === 'assistant' ||
          evType === 'assistant.message' ||
          evType === 'assistant_message'
        ) {
          role = 'assistant';
        }
        if (!role) continue;

        const payload = obj.data && typeof obj.data === 'object' ? obj.data : obj;
        const txt = cleanText(
          extractBlocksText(payload.content || payload.message || payload.text || ''),
        );
        if (!txt) continue;
        messages.push({
          role,
          content: txt,
          model: String(payload.model || obj.model || ''),
          created_at: safeIso(obj.timestamp || payload.timestamp, stat.mtime),
        });
      }
    } else {
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        continue;
      }
      if (typeof data?.sessionId === 'string' && data.sessionId) sessionId = data.sessionId;
      if (typeof data?.id === 'string' && data.id) sessionId = data.id;
      if (typeof data?.cwd === 'string') cwd = data.cwd;
      if (typeof data?.summary === 'string') titleHint = data.summary;
      const arr = Array.isArray(data?.messages)
        ? data.messages
        : Array.isArray(data?.history)
          ? data.history
          : [];
      for (const m of arr) {
        const r = String(m?.role || m?.type || '').toLowerCase();
        const role = r === 'user' ? 'user' : r === 'assistant' ? 'assistant' : null;
        if (!role) continue;
        const txt = cleanText(extractBlocksText(m.content || m.text || m.message || ''));
        if (!txt) continue;
        messages.push({
          role,
          content: txt,
          model: String(m.model || ''),
          created_at: safeIso(m.timestamp || m.createdAt, stat.mtime),
        });
      }
    }

    if (messages.length === 0 || !messages.some((m) => m.role === 'user')) continue;
    if (seenSessions.has(sessionId)) continue;
    seenSessions.add(sessionId);

    sessions.push({
      sessionId,
      agent: 'copilot',
      topicName: topicFromCwd(cwd, 'copilot'),
      title: titleHint.trim() || deriveTitle(messages, `Copilot CLI ${sessionId.slice(0, 8)}`),
      messages,
      metadata: { host: opts.host, cwd, source_path: file, original_session_id: sessionId },
    });
  }

  return sessions;
}

// ---------------------------------------------------------------------------
// Build BrainSnapshot batch from normalized sessions
// ---------------------------------------------------------------------------
function buildSnapshot(sessions, defaultHost) {
  const topicsMap = new Map();
  const nodesMap = new Map();
  const edgesMap = new Map();
  const threads = [];
  const memories = [];
  const memoryEntities = [];

  const nowIso = new Date().toISOString();

  function ensureTopic(name) {
    const slug = slugify(name);
    if (!topicsMap.has(slug)) {
      const id = detUuid(`topic:${slug}`);
      topicsMap.set(slug, {
        id,
        slug,
        name: sanitizePgStr(name).trim().slice(0, 80) || slug,
        description: `Imported conversations for ${sanitizePgStr(name)}`,
        color: pickColor(slug),
        created_at: nowIso,
        updated_at: nowIso,
      });
    }
    return topicsMap.get(slug);
  }

  function ensureNode(name, nodeType, description, properties = {}) {
    const cleanName = sanitizePgStr(name).trim();
    const canonical = cleanName.toLowerCase();
    const key = `${nodeType}:${canonical}`;
    if (!nodesMap.has(key)) {
      nodesMap.set(key, {
        id: detUuid(`node:${key}`),
        name: cleanName,
        canonical_name: canonical,
        node_type: nodeType,
        description: sanitizePgStr(description || ''),
        properties,
        mention_count: 1,
        first_seen: nowIso,
        last_seen: nowIso,
      });
    } else {
      nodesMap.get(key).mention_count += 1;
    }
    return nodesMap.get(key);
  }

  function ensureEdge(sourceId, targetId, relation, evidenceMemoryId) {
    const key = `${sourceId}:${targetId}:${relation}`;
    if (!edgesMap.has(key)) {
      edgesMap.set(key, {
        id: detUuid(`edge:${key}`),
        source_id: sourceId,
        target_id: targetId,
        relation,
        weight: 1.0,
        evidence_memory_id: evidenceMemoryId || null,
        properties: {},
        created_at: nowIso,
      });
    } else {
      edgesMap.get(key).weight += 0.25;
    }
  }

  for (const s of sessions) {
    const host = s.host || defaultHost;
    const hostNode = ensureNode(host, 'entity', `Tailscale host ${host}`, { kind: 'host' });
    const topic = ensureTopic(s.topicName);
    const threadId = detUuid(`thread:${host}:${s.agent}:${s.sessionId}`);
    const firstTs = s.messages[0].created_at;
    const lastTs = s.messages[s.messages.length - 1].created_at;
    const dateBucket = toDateBucket(lastTs);

    const firstUser = s.messages.find((m) => m.role === 'user');
    const lastAssistant = [...s.messages].reverse().find((m) => m.role === 'assistant');
    const summaryBasis =
      s.recap || lastAssistant?.content || firstUser?.content || s.title;

    threads.push({
      id: threadId,
      topic_id: topic.id,
      title: s.title,
      date_bucket: dateBucket,
      summary: deriveSummary(summaryBasis),
      current_goal: deriveSummary(firstUser?.content || s.title),
      key_decisions: [],
      open_next_steps: [],
      active_agents: [s.agent],
      last_agent: s.agent,
      is_private: false,
      metadata: s.metadata,
      created_at: firstTs,
      updated_at: lastTs,
    });

    const agentNode = ensureNode(s.agent, 'agent', `AI agent ${s.agent}`);
    const topicNode = ensureNode(topic.name, 'topic', `Topic ${topic.name}`, { slug: topic.slug });
    let firstMemId = null;

    s.messages.forEach((m, idx) => {
      const memId = detUuid(`memory:${threadId}:${idx}`);
      if (!firstMemId) firstMemId = memId;
      memories.push({
        id: memId,
        thread_id: threadId,
        topic_id: topic.id,
        date_bucket: toDateBucket(m.created_at),
        role: m.role,
        content: m.content,
        summary: idx === 0 ? deriveSummary(m.content) : '',
        source_agent: s.agent,
        model: m.model || '',
        turn_index: idx,
        token_count: Math.max(1, Math.ceil(m.content.length / 4)),
        pinned: false,
        is_private: false,
        tags: [`host:${host}`, `agent:${s.agent}`, `topic:${topic.slug}`],
        metadata: { host, harvested: true, original_session_id: s.sessionId },
        created_at: m.created_at,
        updated_at: m.created_at,
      });

      if (idx === 0) {
        memoryEntities.push({ memory_id: memId, node_id: agentNode.id });
        memoryEntities.push({ memory_id: memId, node_id: topicNode.id });
        memoryEntities.push({ memory_id: memId, node_id: hostNode.id });
      }
    });

    ensureEdge(agentNode.id, topicNode.id, 'contributed_to', firstMemId);
    ensureEdge(agentNode.id, hostNode.id, 'ran_on', firstMemId);
    ensureEdge(topicNode.id, hostNode.id, 'hosted_on', firstMemId);
  }

  return sanitizeObj({
    version: '1.0',
    format: 'brain_json',
    exported_at: new Date().toISOString(),
    topics: [...topicsMap.values()],
    threads,
    memories,
    graph_nodes: [...nodesMap.values()],
    graph_edges: [...edgesMap.values()],
    memory_entities: memoryEntities,
  });
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableRestoreError(status, bodyText) {
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  if (status === 500 && /deadlock detected|could not serialize|timed out|connection/i.test(bodyText || '')) {
    return true;
  }
  return false;
}

async function uploadBatch(opts, snapshot) {
  const headers = { 'Content-Type': 'application/json' };
  if (opts.apiKey) headers['Authorization'] = `Bearer ${opts.apiKey}`;
  const body = JSON.stringify(snapshot);
  const maxAttempts = 4;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(`${opts.url}/api/restore`, {
        method: 'POST',
        headers,
        body,
      });
      const text = await res.text();
      if (res.ok) {
        return JSON.parse(text);
      }
      if (attempt + 1 < maxAttempts && isRetryableRestoreError(res.status, text)) {
        await sleepMs(400 * (2 ** attempt) + Math.floor(Math.random() * 250));
        continue;
      }
      throw new Error(`HTTP ${res.status} from ${opts.url}/api/restore: ${text.slice(0, 300)}`);
    } catch (err) {
      const isHttpFatal = /^HTTP \d+ from /.test(err.message || '');
      if (isHttpFatal || attempt + 1 >= maxAttempts) {
        throw err;
      }
      await sleepMs(400 * (2 ** attempt) + Math.floor(Math.random() * 250));
    }
  }
}

async function uploadExportFiles(opts, dir) {
  if (!dir || !fs.existsSync(dir)) return { files: 0, threads: 0, memories: 0 };
  const files = walkFiles(dir, (_full, name) =>
    /conversations\.json$|grok.*\.json$|claude.*export.*\.json$/i.test(name),
  );
  let threads = 0;
  let memories = 0;
  for (const f of files) {
    const lower = path.basename(f).toLowerCase();
    const format = lower.includes('grok') ? 'grok' : lower.includes('claude') ? 'claude' : 'chatgpt';
    const raw = sanitizePgStr(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    if (opts.dryRun) {
      console.error(`[dry-run] Would import export file (${format}): ${f}`);
      continue;
    }
    const headers = { 'Content-Type': 'application/json' };
    if (opts.apiKey) headers['Authorization'] = `Bearer ${opts.apiKey}`;
    const res = await fetch(`${opts.url}/api/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ format, data: JSON.parse(raw), default_topic: `${format}-export` }),
    });
    if (res.ok) {
      const r = await res.json();
      threads += r.threads_created || 0;
      memories += r.memories_created || 0;
    }
  }
  return { files: files.length, threads, memories };
}

function tryHarvestWindowsWsl(opts) {
  if (os.platform() !== 'win32' || opts.noWsl) return null;
  let selfSource = '';
  try {
    const selfPath = fileURLToPath(import.meta.url);
    if (fs.existsSync(selfPath)) {
      selfSource = fs.readFileSync(selfPath, 'utf8');
    }
  } catch {
    // Running from stdin (`node --input-type=module -`); skip nested WSL stream
    return null;
  }
  if (!selfSource) return null;

  const wslHost = `${opts.host}-WSL`;
  const flags = ['--url', opts.url, '--host', wslHost, '--no-wsl'];
  if (opts.full) flags.push('--full');
  if (opts.dryRun) flags.push('--dry-run');
  if (opts.includeSubagents) flags.push('--include-subagents');
  if (opts.agents) flags.push('--agents', [...opts.agents].join(','));

  const childEnv = { ...process.env };
  if (opts.apiKey) {
    childEnv.BRAIN_API_KEY = opts.apiKey;
    const existingWslEnv = childEnv.WSLENV ? `${childEnv.WSLENV}:` : '';
    if (!existingWslEnv.split(':').includes('BRAIN_API_KEY')) {
      childEnv.WSLENV = `${existingWslEnv}BRAIN_API_KEY`;
    }
  }

  const quoted = flags.map((f) => `'${String(f).replace(/'/g, `'\\''`)}'`).join(' ');
  const res = spawnSync(
    'wsl',
    ['--', 'bash', '-lc', `command -v node >/dev/null 2>&1 && node --input-type=module - ${quoted}`],
    {
      input: selfSource,
      env: childEnv,
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 50 * 1024 * 1024,
    },
  );
  if (res.status === 0 && res.stdout && res.stdout.trim()) {
    try {
      return JSON.parse(res.stdout.trim());
    } catch {
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Single-instance process lock & Cross-Platform Background Scheduler
// ---------------------------------------------------------------------------
const WIN_TASK_NAME = 'BrainHarvestSync';
const MAC_PLIST_LABEL = 'com.neuralworkbench.brain-harvest';
const LINUX_UNIT_NAME = 'brain-harvest';
const CRON_MARKER = '# brain-harvest-scheduler';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquireProcessLock(opts) {
  const lockDir = path.join(os.homedir(), '.cache', 'brain-harvest');
  const lockPath = path.join(
    lockDir,
    `harvest-${slugify(`${os.platform()}-${opts.host}`)}.process.lock`,
  );
  try {
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }

  const payload = JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      fs.closeSync(fd);
      return lockPath;
    } catch (err) {
      if (err?.code !== 'EEXIST') return null;
      try {
        const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (existing?.pid && isPidAlive(existing.pid)) {
          return { locked: true, holderPid: existing.pid, lockPath };
        }
        fs.unlinkSync(lockPath);
      } catch {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function releaseProcessLock(lockToken) {
  if (typeof lockToken === 'string' && lockToken) {
    try {
      fs.unlinkSync(lockToken);
    } catch {
      // ignore cleanup race
    }
  }
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeVbsString(str) {
  return String(str).replace(/"/g, '""');
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

async function resolveHarvesterScriptPath(opts, cacheDir) {
  try {
    if (import.meta.url && import.meta.url.startsWith('file:')) {
      const selfPath = fileURLToPath(import.meta.url);
      if (fs.existsSync(selfPath)) {
        return { scriptPath: selfPath, downloaded: false };
      }
    }
  } catch {
    // fall through to download into cacheDir
  }

  const cachedScriptPath = path.join(cacheDir, 'harvest-local.mjs');
  if (opts.dryRun) {
    return { scriptPath: cachedScriptPath, downloaded: true };
  }

  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const headers = {};
  if (opts.apiKey) headers['Authorization'] = `Bearer ${opts.apiKey}`;
  const res = await fetch(`${opts.url}/harvest.mjs`, { headers });
  if (!res.ok) {
    throw new Error(`Unable to download ${opts.url}/harvest.mjs (HTTP ${res.status}) for standalone scheduler setup.`);
  }
  const src = await res.text();
  if (!src.includes('Brain Cross-Platform Local Conversation Harvester')) {
    throw new Error(`Unexpected response body from ${opts.url}/harvest.mjs`);
  }
  fs.writeFileSync(cachedScriptPath, src, { encoding: 'utf8', mode: 0o700 });
  return { scriptPath: cachedScriptPath, downloaded: true };
}

function writeRestrictedConfig(configPath, opts) {
  const payload = {
    url: opts.url,
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    host: opts.host,
    includeSubagents: opts.includeSubagents,
    noWsl: opts.noWsl,
    agents: opts.agents ? [...opts.agents] : null,
    intervalMinutes: opts.intervalMinutes,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  if (os.platform() === 'win32' && opts.apiKey) {
    const username = process.env.USERNAME || os.userInfo().username;
    if (username) {
      spawnSync(
        'icacls',
        [configPath, '/inheritance:r', '/grant:r', `${username}:F`],
        { encoding: 'utf8' },
      );
    }
  }
}

function readRedactedSchedulerConfig(configPath) {
  if (!fs.existsSync(configPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return {
      url: raw.url || null,
      api_key_configured: Boolean(raw.apiKey),
      host: raw.host || null,
      interval_minutes: raw.intervalMinutes || null,
      include_subagents: Boolean(raw.includeSubagents),
      no_wsl: Boolean(raw.noWsl),
      agents: Array.isArray(raw.agents) ? raw.agents : null,
      updated_at: raw.updatedAt || null,
    };
  } catch {
    return null;
  }
}

function hasSystemdUser() {
  const res = spawnSync('systemctl', ['--user', 'show-environment'], { encoding: 'utf8' });
  return res.status === 0;
}

function isSystemdTimerActive(unitName) {
  const res = spawnSync('systemctl', ['--user', 'is-active', unitName], { encoding: 'utf8' });
  return res.status === 0 && (res.stdout || '').trim() === 'active';
}

function removeFileIfExists(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

async function manageScheduler(opts) {
  const platform = os.platform();
  const homeDir = os.homedir();
  const cacheDir = path.join(homeDir, '.cache', 'brain-harvest');
  const configPath = path.join(cacheDir, 'scheduler-config.json');

  // 1. STATUS
  if (opts.schedulerStatus) {
    const savedConfig = readRedactedSchedulerConfig(configPath);
    if (platform === 'win32') {
      const q = spawnSync(
        'schtasks',
        ['/Query', '/TN', WIN_TASK_NAME, '/V', '/FO', 'CSV'],
        { encoding: 'utf8' },
      );
      if (q.status !== 0) {
        return {
          platform,
          backend: 'schtasks',
          task_name: WIN_TASK_NAME,
          installed: false,
          active: false,
          config: savedConfig,
        };
      }
      const lines = (q.stdout || '').trim().split(/\r?\n/).filter(Boolean);
      const headers = lines.length >= 2 ? parseCsvLine(lines[0]) : [];
      const values = lines.length >= 2 ? parseCsvLine(lines[1]) : [];
      const row = {};
      headers.forEach((h, idx) => {
        row[h.trim()] = (values[idx] || '').trim();
      });
      const status = row['Status'] || 'Ready';
      return {
        platform,
        backend: 'schtasks',
        task_name: WIN_TASK_NAME,
        installed: true,
        active: status !== 'Disabled',
        status,
        next_run_time: row['Next Run Time'] || null,
        last_run_time: row['Last Run Time'] || null,
        last_result: row['Last Result'] || null,
        command: row['Task To Run'] || null,
        repeat_every: row['Repeat: Every'] || null,
        config: savedConfig,
      };
    }

    if (platform === 'darwin') {
      const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${MAC_PLIST_LABEL}.plist`);
      const installed = fs.existsSync(plistPath);
      const listRes = spawnSync('launchctl', ['list', MAC_PLIST_LABEL], { encoding: 'utf8' });
      return {
        platform,
        backend: 'launchd',
        label: MAC_PLIST_LABEL,
        plist_path: plistPath,
        installed,
        active: listRes.status === 0,
        config: savedConfig,
      };
    }

    const timerUnit = `${LINUX_UNIT_NAME}.timer`;
    const unitTimerPath = path.join(homeDir, '.config', 'systemd', 'user', timerUnit);
    const peerSyncActive = isSystemdTimerActive('brain-harvest-sync.timer');
    if (fs.existsSync(unitTimerPath) || isSystemdTimerActive(timerUnit)) {
      const active = isSystemdTimerActive(timerUnit);
      return {
        platform,
        backend: 'systemd-user',
        unit: timerUnit,
        unit_path: unitTimerPath,
        installed: fs.existsSync(unitTimerPath),
        active,
        peer_sync_timer_active: peerSyncActive,
        config: savedConfig,
      };
    }

    const cronRes = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
    const cronLines = cronRes.status === 0 ? (cronRes.stdout || '').split('\n') : [];
    const cronEntry = cronLines.find((l) => l.includes(CRON_MARKER)) || null;
    return {
      platform,
      backend: cronEntry ? 'crontab' : hasSystemdUser() ? 'systemd-user' : 'crontab',
      installed: Boolean(cronEntry),
      active: Boolean(cronEntry),
      cron_entry: cronEntry,
      peer_sync_timer_active: peerSyncActive,
      config: savedConfig,
    };
  }

  // 2. UNINSTALL
  if (opts.uninstallScheduler) {
    if (platform === 'win32') {
      const vbsPath = path.join(cacheDir, 'run-harvest.vbs');
      const lockPath = path.join(cacheDir, 'harvest.lock');
      if (opts.dryRun) {
        return {
          action: 'uninstall',
          dry_run: true,
          platform,
          backend: 'schtasks',
          task_name: WIN_TASK_NAME,
          commands: [`schtasks /Delete /TN ${WIN_TASK_NAME} /F`],
          files_to_remove: [vbsPath, configPath, lockPath],
        };
      }
      const del = spawnSync('schtasks', ['/Delete', '/TN', WIN_TASK_NAME, '/F'], { encoding: 'utf8' });
      const removedFiles = [vbsPath, configPath, lockPath].filter(removeFileIfExists);
      return {
        action: 'uninstall',
        dry_run: false,
        platform,
        backend: 'schtasks',
        task_name: WIN_TASK_NAME,
        task_removed: del.status === 0,
        removed_files: removedFiles,
      };
    }

    if (platform === 'darwin') {
      const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${MAC_PLIST_LABEL}.plist`);
      if (opts.dryRun) {
        return {
          action: 'uninstall',
          dry_run: true,
          platform,
          backend: 'launchd',
          label: MAC_PLIST_LABEL,
          commands: [`launchctl unload -w "${plistPath}"`],
          files_to_remove: [plistPath, configPath],
        };
      }
      if (fs.existsSync(plistPath)) {
        spawnSync('launchctl', ['unload', '-w', plistPath], { encoding: 'utf8' });
      }
      const removedFiles = [plistPath, configPath].filter(removeFileIfExists);
      return {
        action: 'uninstall',
        dry_run: false,
        platform,
        backend: 'launchd',
        label: MAC_PLIST_LABEL,
        removed_files: removedFiles,
      };
    }

    const userUnitDir = path.join(homeDir, '.config', 'systemd', 'user');
    const servicePath = path.join(userUnitDir, `${LINUX_UNIT_NAME}.service`);
    const timerPath = path.join(userUnitDir, `${LINUX_UNIT_NAME}.timer`);
    const shPath = path.join(cacheDir, 'run-harvest.sh');
    if (opts.dryRun) {
      return {
        action: 'uninstall',
        dry_run: true,
        platform,
        backend: hasSystemdUser() ? 'systemd-user' : 'crontab',
        commands: [
          `systemctl --user disable --now ${LINUX_UNIT_NAME}.timer`,
          `crontab -l (remove ${CRON_MARKER})`,
        ],
        files_to_remove: [timerPath, servicePath, shPath, configPath],
      };
    }
    if (hasSystemdUser()) {
      spawnSync('systemctl', ['--user', 'disable', '--now', `${LINUX_UNIT_NAME}.timer`], {
        encoding: 'utf8',
      });
    }
    const removedFiles = [timerPath, servicePath, shPath, configPath].filter(removeFileIfExists);
    if (hasSystemdUser()) {
      spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
    }
    const cronRes = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
    let cronRemoved = false;
    if (cronRes.status === 0 && (cronRes.stdout || '').includes(CRON_MARKER)) {
      const kept = (cronRes.stdout || '')
        .split('\n')
        .filter((l) => !l.includes(CRON_MARKER))
        .join('\n')
        .replace(/\n+$/, '\n');
      spawnSync('crontab', ['-'], { input: kept, encoding: 'utf8' });
      cronRemoved = true;
    }
    return {
      action: 'uninstall',
      dry_run: false,
      platform,
      removed_files: removedFiles,
      cron_removed: cronRemoved,
    };
  }

  // 3. INSTALL
  const { scriptPath, downloaded } = await resolveHarvesterScriptPath(opts, cacheDir);
  const nodeExec = process.execPath;

  if (platform === 'win32') {
    const vbsPath = path.join(cacheDir, 'run-harvest.vbs');
    const lockPath = path.join(cacheDir, 'harvest.lock');
    const vbsLines = [
      'Option Explicit',
      'Dim fso, sh, lockPath, lockFile, cmd',
      'Set fso = CreateObject("Scripting.FileSystemObject")',
      'Set sh = CreateObject("WScript.Shell")',
      `lockPath = "${escapeVbsString(lockPath)}"`,
      'On Error Resume Next',
      'Set lockFile = fso.OpenTextFile(lockPath, 2, True)',
      'If Err.Number <> 0 Then',
      '  WScript.Quit 0',
      'End If',
      'On Error GoTo 0',
      'lockFile.WriteLine Now',
      `cmd = """${escapeVbsString(nodeExec)}"" ""${escapeVbsString(scriptPath)}"" --config ""${escapeVbsString(configPath)}"""`,
      'sh.Run cmd, 0, True',
      'lockFile.Close',
      'On Error Resume Next',
      'fso.DeleteFile lockPath, True',
      '',
    ].join('\r\n');

    const taskRunCmd = vbsPath.includes(' ')
      ? `wscript.exe //B //NoLogo "${vbsPath}"`
      : `wscript.exe //B //NoLogo ${vbsPath}`;
    const schtasksArgs = [
      '/Create',
      '/SC',
      'MINUTE',
      '/MO',
      String(opts.intervalMinutes),
      '/TN',
      WIN_TASK_NAME,
      '/TR',
      taskRunCmd,
      '/F',
    ];

    if (opts.dryRun) {
      return {
        action: 'install',
        dry_run: true,
        platform,
        backend: 'schtasks',
        task_name: WIN_TASK_NAME,
        interval_minutes: opts.intervalMinutes,
        brain_url: opts.url,
        api_key_configured: Boolean(opts.apiKey),
        script_path: scriptPath,
        downloaded_standalone_script: downloaded,
        files_to_write: [configPath, vbsPath],
        command: `schtasks ${schtasksArgs.join(' ')}`,
      };
    }

    writeRestrictedConfig(configPath, opts);
    fs.writeFileSync(vbsPath, vbsLines, 'ascii');
    const createRes = spawnSync('schtasks', schtasksArgs, { encoding: 'utf8' });
    if (createRes.status !== 0) {
      throw new Error(
        `Failed to create Windows Scheduled Task "${WIN_TASK_NAME}": ${(createRes.stderr || createRes.stdout || '').trim()}`,
      );
    }
    return {
      action: 'install',
      dry_run: false,
      platform,
      backend: 'schtasks',
      task_name: WIN_TASK_NAME,
      interval_minutes: opts.intervalMinutes,
      brain_url: opts.url,
      api_key_configured: Boolean(opts.apiKey),
      script_path: scriptPath,
      launcher_path: vbsPath,
      config_path: configPath,
      command: taskRunCmd,
    };
  }

  if (platform === 'darwin') {
    const launchAgentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const plistPath = path.join(launchAgentsDir, `${MAC_PLIST_LABEL}.plist`);
    const logPath = path.join(cacheDir, 'scheduler.log');
    const plistXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      `  <string>${escapeXml(MAC_PLIST_LABEL)}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      `    <string>${escapeXml(nodeExec)}</string>`,
      `    <string>${escapeXml(scriptPath)}</string>`,
      '    <string>--config</string>',
      `    <string>${escapeXml(configPath)}</string>`,
      '  </array>',
      '  <key>StartInterval</key>',
      `  <integer>${opts.intervalMinutes * 60}</integer>`,
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '  <key>ProcessType</key>',
      '  <string>Background</string>',
      '  <key>StandardOutPath</key>',
      `  <string>${escapeXml(logPath)}</string>`,
      '  <key>StandardErrorPath</key>',
      `  <string>${escapeXml(logPath)}</string>`,
      '</dict>',
      '</plist>',
      '',
    ].join('\n');

    if (opts.dryRun) {
      return {
        action: 'install',
        dry_run: true,
        platform,
        backend: 'launchd',
        label: MAC_PLIST_LABEL,
        interval_minutes: opts.intervalMinutes,
        brain_url: opts.url,
        api_key_configured: Boolean(opts.apiKey),
        script_path: scriptPath,
        files_to_write: [configPath, plistPath],
        command: `launchctl load -w "${plistPath}"`,
      };
    }

    writeRestrictedConfig(configPath, opts);
    fs.mkdirSync(launchAgentsDir, { recursive: true });
    fs.writeFileSync(plistPath, plistXml, 'utf8');
    spawnSync('launchctl', ['unload', plistPath], { encoding: 'utf8' });
    const loadRes = spawnSync('launchctl', ['load', '-w', plistPath], { encoding: 'utf8' });
    if (loadRes.status !== 0) {
      throw new Error(
        `Failed to load LaunchAgent "${plistPath}": ${(loadRes.stderr || loadRes.stdout || '').trim()}`,
      );
    }
    return {
      action: 'install',
      dry_run: false,
      platform,
      backend: 'launchd',
      label: MAC_PLIST_LABEL,
      interval_minutes: opts.intervalMinutes,
      brain_url: opts.url,
      api_key_configured: Boolean(opts.apiKey),
      script_path: scriptPath,
      plist_path: plistPath,
      config_path: configPath,
    };
  }

  // Linux: prefer systemd --user timer, fall back to user crontab
  if (hasSystemdUser()) {
    const userUnitDir = path.join(homeDir, '.config', 'systemd', 'user');
    const servicePath = path.join(userUnitDir, `${LINUX_UNIT_NAME}.service`);
    const timerPath = path.join(userUnitDir, `${LINUX_UNIT_NAME}.timer`);
    const serviceUnit = [
      '[Unit]',
      'Description=Brain Incremental Local Conversation Harvester',
      'After=network-online.target',
      '',
      '[Service]',
      'Type=oneshot',
      `ExecStart="${nodeExec}" "${scriptPath}" --config "${configPath}"`,
      'Nice=10',
      '',
    ].join('\n');
    const timerUnit = [
      '[Unit]',
      `Description=Run Brain Incremental Local Conversation Harvester every ${opts.intervalMinutes} minutes`,
      '',
      '[Timer]',
      'OnBootSec=1min',
      `OnUnitActiveSec=${opts.intervalMinutes}min`,
      'Persistent=true',
      '',
      '[Install]',
      'WantedBy=timers.target',
      '',
    ].join('\n');

    if (opts.dryRun) {
      return {
        action: 'install',
        dry_run: true,
        platform,
        backend: 'systemd-user',
        unit: `${LINUX_UNIT_NAME}.timer`,
        interval_minutes: opts.intervalMinutes,
        brain_url: opts.url,
        api_key_configured: Boolean(opts.apiKey),
        script_path: scriptPath,
        peer_sync_timer_active: isSystemdTimerActive('brain-harvest-sync.timer'),
        files_to_write: [configPath, servicePath, timerPath],
        command: `systemctl --user daemon-reload && systemctl --user enable --now ${LINUX_UNIT_NAME}.timer`,
      };
    }

    writeRestrictedConfig(configPath, opts);
    fs.mkdirSync(userUnitDir, { recursive: true });
    fs.writeFileSync(servicePath, serviceUnit, 'utf8');
    fs.writeFileSync(timerPath, timerUnit, 'utf8');
    spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
    const enRes = spawnSync(
      'systemctl',
      ['--user', 'enable', '--now', `${LINUX_UNIT_NAME}.timer`],
      { encoding: 'utf8' },
    );
    if (enRes.status !== 0) {
      throw new Error(
        `Failed to enable systemd user timer "${LINUX_UNIT_NAME}.timer": ${(enRes.stderr || enRes.stdout || '').trim()}`,
      );
    }
    return {
      action: 'install',
      dry_run: false,
      platform,
      backend: 'systemd-user',
      unit: `${LINUX_UNIT_NAME}.timer`,
      interval_minutes: opts.intervalMinutes,
      brain_url: opts.url,
      api_key_configured: Boolean(opts.apiKey),
      script_path: scriptPath,
      service_path: servicePath,
      timer_path: timerPath,
      config_path: configPath,
      peer_sync_timer_active: isSystemdTimerActive('brain-harvest-sync.timer'),
    };
  }

  // Linux crontab fallback (WSL without systemd, headless containers)
  const shPath = path.join(cacheDir, 'run-harvest.sh');
  const logPath = path.join(cacheDir, 'scheduler.log');
  const shBody = [
    '#!/usr/bin/env sh',
    `exec "${nodeExec}" "${scriptPath}" --config "${configPath}" >> "${logPath}" 2>&1`,
    '',
  ].join('\n');
  const cronExpr = opts.intervalMinutes <= 59
    ? `*/${opts.intervalMinutes} * * * *`
    : `0 */${Math.max(1, Math.round(opts.intervalMinutes / 60))} * * *`;
  const cronLine = `${cronExpr} "${shPath}" ${CRON_MARKER}`;

  if (opts.dryRun) {
    return {
      action: 'install',
      dry_run: true,
      platform,
      backend: 'crontab',
      interval_minutes: opts.intervalMinutes,
      brain_url: opts.url,
      api_key_configured: Boolean(opts.apiKey),
      script_path: scriptPath,
      files_to_write: [configPath, shPath],
      cron_entry: cronLine,
    };
  }

  writeRestrictedConfig(configPath, opts);
  fs.writeFileSync(shPath, shBody, { encoding: 'utf8', mode: 0o700 });
  fs.chmodSync(shPath, 0o700);
  const existingCron = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  const priorLines = existingCron.status === 0
    ? (existingCron.stdout || '').split('\n').filter((l) => l.trim() && !l.includes(CRON_MARKER))
    : [];
  priorLines.push(cronLine);
  const setCron = spawnSync('crontab', ['-'], {
    input: `${priorLines.join('\n')}\n`,
    encoding: 'utf8',
  });
  if (setCron.status !== 0) {
    throw new Error(
      `Failed to install user crontab entry: ${(setCron.stderr || setCron.stdout || '').trim()}`,
    );
  }
  return {
    action: 'install',
    dry_run: false,
    platform,
    backend: 'crontab',
    interval_minutes: opts.intervalMinutes,
    brain_url: opts.url,
    api_key_configured: Boolean(opts.apiKey),
    script_path: scriptPath,
    launcher_path: shPath,
    config_path: configPath,
    cron_entry: cronLine,
  };
}

async function main() {
  const started = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.installScheduler || opts.uninstallScheduler || opts.schedulerStatus) {
    const result = await manageScheduler(opts);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const lockToken = opts.dryRun ? null : acquireProcessLock(opts);
  if (lockToken && typeof lockToken === 'object' && lockToken.locked) {
    console.log(
      JSON.stringify(
        {
          host: opts.host,
          platform: os.platform(),
          skipped_locked: true,
          holder_pid: lockToken.holderPid,
          lock_path: lockToken.lockPath,
        },
        null,
        2,
      ),
    );
    return;
  }

  try {
  const homeDir = os.homedir();

  const shouldRun = (a) => !opts.agents || opts.agents.has(a);
  const sessions = [];
  const countsByAgent = {};

  const collectors = [
    ['antigravity', async () => harvestAntigravity(homeDir, opts)],
    ['claude-code', async () => harvestClaudeCode(homeDir, opts)],
    ['claude-desktop', async () => harvestClaudeDesktop(homeDir, opts)],
    ['codex', async () => harvestCodex(homeDir, opts)],
    ['cursor', async () => harvestCursor(homeDir, opts)],
    ['opencode', async () => harvestOpenCode(homeDir, opts)],
    ['grok', async () => harvestGrokCli(homeDir, opts)],
    ['gemini-cli', async () => harvestGeminiCli(homeDir, opts)],
    ['copilot', async () => harvestCopilotCli(homeDir, opts)],
  ];

  for (const [name, fn] of collectors) {
    if (!shouldRun(name)) continue;
    const found = await fn();
    countsByAgent[name] = {
      sessions: found.length,
      messages: found.reduce((acc, s) => acc + s.messages.length, 0),
    };
    sessions.push(...found);
  }

  const statePath = resolveStateFilePath(opts);
  let watermark = opts.full ? { version: 1, sessions: {} } : loadWatermarkState(statePath);
  if (!opts.full && !opts.dryRun && Object.keys(watermark.sessions).length > 0) {
    const serverThreads = await checkServerThreadCount(opts);
    if (serverThreads === 0) {
      // Server database was reset; discard local watermark cache and re-upload all sessions
      watermark = { version: 1, sessions: {} };
    }
  }

  const changedSessions = [];
  let skippedUnchangedSessions = 0;
  let skippedUnchangedMessages = 0;
  for (const s of sessions) {
    const key = `${s.host || opts.host}:${s.agent}:${s.sessionId}`;
    const fp = sessionFingerprint(s, opts.host);
    s._wmKey = key;
    s._wmFp = fp;
    if (!opts.full && watermark.sessions[key] === fp) {
      skippedUnchangedSessions += 1;
      skippedUnchangedMessages += s.messages.length;
    } else {
      changedSessions.push(s);
    }
  }

  let uploadedThreads = 0;
  let uploadedMemories = 0;
  let uploadedNodes = 0;
  let uploadedEdges = 0;

  if (!opts.dryRun && changedSessions.length > 0) {
    for (let i = 0; i < changedSessions.length; i += BATCH_THREADS) {
      const slice = changedSessions.slice(i, i + BATCH_THREADS);
      const snapshot = buildSnapshot(slice, opts.host);
      const res = await uploadBatch(opts, snapshot);
      uploadedThreads += res.threads_created || 0;
      uploadedMemories += res.memories_created || 0;
      uploadedNodes += res.nodes_created || 0;
      uploadedEdges += res.edges_created || 0;
      for (const s of slice) {
        watermark.sessions[s._wmKey] = s._wmFp;
      }
      saveWatermarkState(statePath, watermark);
    }
  }

  const exportsSummary = opts.exportsDir ? await uploadExportFiles(opts, opts.exportsDir) : null;
  const wslSummary = tryHarvestWindowsWsl(opts);

  const changedMessages = changedSessions.reduce((acc, s) => acc + s.messages.length, 0);
  const summary = {
    host: opts.host,
    platform: os.platform(),
    brain_url: opts.url,
    dry_run: opts.dryRun,
    incremental: !opts.full,
    discovered_sessions: sessions.length + (wslSummary?.discovered_sessions || 0),
    discovered_messages:
      sessions.reduce((acc, s) => acc + s.messages.length, 0) +
      (wslSummary?.discovered_messages || 0),
    changed_sessions: changedSessions.length + (wslSummary?.changed_sessions || 0),
    changed_messages: changedMessages + (wslSummary?.changed_messages || 0),
    skipped_unchanged_sessions:
      skippedUnchangedSessions + (wslSummary?.skipped_unchanged_sessions || 0),
    skipped_unchanged_messages:
      skippedUnchangedMessages + (wslSummary?.skipped_unchanged_messages || 0),
    by_agent: countsByAgent,
    wsl: wslSummary,
    uploaded: opts.dryRun
      ? null
      : {
          threads: uploadedThreads + (wslSummary?.uploaded?.threads || 0),
          memories: uploadedMemories + (wslSummary?.uploaded?.memories || 0),
          nodes: uploadedNodes + (wslSummary?.uploaded?.nodes || 0),
          edges: uploadedEdges + (wslSummary?.uploaded?.edges || 0),
        },
    exports: exportsSummary,
    duration_ms: Date.now() - started,
  };

  console.log(JSON.stringify(summary, null, 2));
  } finally {
    releaseProcessLock(lockToken);
  }
}

main().catch((err) => {
  console.error(`[harvest-local] ERROR: ${err.message}`);
  process.exit(1);
});
