#!/usr/bin/env node
/**
 * Brain Universal Cross-Agent Connector & Installer
 *
 * Safely configures local AI agents (Antigravity, Claude Code, Claude Desktop,
 * Cursor, Windsurf, OpenAI Codex CLI, Gemini CLI, Grok CLI, Cline, Continue) and
 * prints remote HTTPS + OAuth 2.1 / Custom Instructions setup for web agents
 * (ChatGPT, Grok).
 *
 * Safe by default: runs in --dry-run mode unless --apply is explicitly passed.
 * When --apply modifies an existing file, a timestamped .bak backup is created.
 *
 * Zero external npm dependencies (Node 22 ESM).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const INTEGRATIONS_DIR = path.join(REPO_ROOT, 'integrations');
const STDIO_BRIDGE_PATH = path.join(REPO_ROOT, 'scripts', 'brain-mcp-stdio.mjs');
const HARVESTER_PATH = path.join(REPO_ROOT, 'scripts', 'harvest-local.mjs');

const DEFAULT_URL = 'http://127.0.0.1:8787';
const MD_START = '<!-- BRAIN-MEMORY:START -->';
const MD_END = '<!-- BRAIN-MEMORY:END -->';
const TOML_START = '# >>> BRAIN MCP START >>>';
const TOML_END = '# <<< BRAIN MCP END <<<';

const AGENT_ALIASES = {
  gemini: 'gemini-cli',
  'gemini-code': 'gemini-cli',
  'openai-codex': 'codex',
  'codex-cli': 'codex',
  claude: 'claude-code',
  'claude-cli': 'claude-code',
  agy: 'antigravity',
  'agy-cli': 'antigravity',
  'antigravity-cli': 'antigravity',
  'cursor-cli': 'cursor',
  'cursor-agent': 'cursor',
  'opencode-cli': 'opencode',
  'opencode-ai': 'opencode',
  'grok-cli': 'grok',
  'copilot-cli': 'copilot',
  'github-copilot': 'copilot',
  'github-copilot-cli': 'copilot',
  'gh-copilot': 'copilot',
  'claude-dev': 'cline',
};

const CLI_AGENT_IDS = [
  'antigravity',
  'claude-code',
  'codex',
  'cursor',
  'opencode',
  'grok',
  'gemini-cli',
  'copilot',
];

const AGENTS_META = [
  {
    id: 'antigravity',
    name: 'Antigravity (App & agy CLI)',
    type: 'local',
    defaultTransport: 'http',
    cliBinary: 'agy',
    summary: 'MCP config (~/.gemini/config/mcp_config.json) + Skill + Always-On Rule + agy CLI installer',
  },
  {
    id: 'claude-code',
    name: 'Claude Code CLI',
    type: 'local',
    defaultTransport: 'http',
    cliBinary: 'claude',
    summary: 'MCP config (~/.claude.json) + Skill + CLAUDE.md + Node Hooks + claude CLI installer',
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    type: 'local',
    defaultTransport: 'stdio',
    summary: 'MCP stdio config (claude_desktop_config.json) + Project Instructions',
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    type: 'web',
    defaultTransport: 'http',
    summary: 'Remote HTTPS MCP Connector (OAuth 2.1 / Bearer) + Custom Instructions',
  },
  {
    id: 'grok',
    name: 'Grok (CLI + Web)',
    type: 'local',
    defaultTransport: 'http',
    cliBinary: 'grok',
    summary: 'Grok CLI (~/.grok/config.toml + Skill + Rule + Hooks + grok installer) + Remote guide',
  },
  {
    id: 'cursor',
    name: 'Cursor (IDE & cursor-agent CLI)',
    type: 'local',
    defaultTransport: 'http',
    cliBinary: 'cursor-agent',
    summary: 'MCP config (~/.cursor/mcp.json) + Rule + Skill + Hooks + cursor-agent CLI installer',
  },
  {
    id: 'opencode',
    name: 'OpenCode CLI',
    type: 'local',
    defaultTransport: 'http',
    cliBinary: 'opencode',
    summary: 'MCP config (~/.config/opencode/opencode.json) + Global AGENTS.md + Skill + opencode installer',
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    type: 'local',
    defaultTransport: 'http',
    summary: 'MCP config (~/.codeium/windsurf/mcp_config.json) + Global Rules + Skill',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    type: 'local',
    defaultTransport: 'http',
    cliBinary: 'codex',
    summary: 'MCP config (~/.codex/config.toml) + AGENTS.md + Skill + Hooks + codex CLI installer',
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    type: 'local',
    defaultTransport: 'http',
    cliBinary: 'gemini',
    summary: 'MCP config (~/.gemini/settings.json) + GEMINI.md + Skill + Hooks + gemini CLI installer',
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    type: 'local',
    defaultTransport: 'http',
    cliBinary: 'copilot',
    summary: 'MCP config (~/.copilot/mcp-config.json) + Instructions + Skill + Hooks + copilot installer',
  },
  {
    id: 'cline',
    name: 'Cline',
    type: 'local',
    defaultTransport: 'stdio',
    summary: 'MCP stdio config (Cline or VS Code / Cursor globalStorage) + Skill',
  },
  {
    id: 'continue',
    name: 'Continue',
    type: 'local',
    defaultTransport: 'stdio',
    summary: 'MCP stdio config (~/.continue/config.json) + Skill (~/.continue/skills/brain-memory)',
  },
];

function normalizeUrls(rawUrl) {
  const input = (rawUrl || DEFAULT_URL).trim();
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid --url "${rawUrl}". Expected http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol "${parsed.protocol}". Expected http: or https:.`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const basePath = cleanPath.endsWith('/mcp') ? cleanPath.slice(0, -4) : cleanPath;
  const baseUrlObj = new URL(parsed.toString());
  baseUrlObj.pathname = basePath || '/';
  const baseUrl = baseUrlObj.toString().replace(/\/+$/, '');
  const mcpUrl = `${baseUrl}/mcp`;
  return { baseUrl, mcpUrl };
}

function parseIntervalMinutes(raw) {
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || String(n) !== String(raw).trim() || n < 1 || n > 1439) {
    throw new Error(`Invalid --interval-minutes "${raw}". Expected an integer between 1 and 1439.`);
  }
  return n;
}

function parseCli(argv) {
  const opts = {
    agent: null,
    url: process.env.BRAIN_URL || DEFAULT_URL,
    apiKey: process.env.BRAIN_API_KEY || '',
    transport: null, // 'http' | 'stdio' | null (use agent default)
    apply: false,
    refresh: false,
    dryRun: true,
    explicitAgent: false,
    installCli: false,
    upgradeCli: false,
    cliStatus: false,
    installScheduler: false,
    uninstallScheduler: false,
    schedulerStatus: false,
    intervalMinutes: 5,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--agent' || arg === '-a') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --agent');
      opts.agent = argv[++i];
    } else if (arg.startsWith('--agent=')) {
      opts.agent = arg.slice('--agent='.length);
    } else if (arg === '--url' || arg === '-u') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --url');
      opts.url = argv[++i];
    } else if (arg.startsWith('--url=')) {
      opts.url = arg.slice('--url='.length);
    } else if (arg === '--api-key' || arg === '-k') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --api-key');
      opts.apiKey = argv[++i];
    } else if (arg.startsWith('--api-key=')) {
      opts.apiKey = arg.slice('--api-key='.length);
    } else if (arg === '--transport' || arg === '-t') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --transport');
      opts.transport = argv[++i];
    } else if (arg.startsWith('--transport=')) {
      opts.transport = arg.slice('--transport='.length);
    } else if (arg === '--refresh') {
      opts.refresh = true;
    } else if (arg === '--install-cli') {
      opts.installCli = true;
    } else if (arg === '--upgrade-cli') {
      opts.installCli = true;
      opts.upgradeCli = true;
    } else if (arg === '--cli-status') {
      opts.cliStatus = true;
    } else if (arg === '--install-scheduler') {
      opts.installScheduler = true;
    } else if (arg === '--uninstall-scheduler') {
      opts.uninstallScheduler = true;
    } else if (arg === '--scheduler-status') {
      opts.schedulerStatus = true;
    } else if (arg === '--interval-minutes') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --interval-minutes');
      opts.intervalMinutes = parseIntervalMinutes(argv[++i]);
    } else if (arg.startsWith('--interval-minutes=')) {
      opts.intervalMinutes = parseIntervalMinutes(arg.slice('--interval-minutes='.length));
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
      opts.apply = false;
    } else if (arg === '--apply') {
      opts.apply = true;
      opts.dryRun = false;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  const schedActions = [opts.installScheduler, opts.uninstallScheduler, opts.schedulerStatus].filter(Boolean).length;
  if (opts.refresh) {
    if (opts.installCli || opts.cliStatus || schedActions || opts.transport) {
      throw new Error('--refresh only updates existing Brain skills, rules and hook scripts. Run other configuration actions separately.');
    }
    opts.agent ||= 'all';
  }
  if (schedActions > 1) {
    throw new Error('Specify at most one of --install-scheduler, --uninstall-scheduler, or --scheduler-status.');
  }

  if (opts.transport && opts.transport !== 'http' && opts.transport !== 'stdio') {
    throw new Error(`Invalid --transport "${opts.transport}". Must be "http" or "stdio".`);
  }

  const { baseUrl, mcpUrl } = normalizeUrls(opts.url);
  opts.baseUrl = baseUrl;
  opts.mcpUrl = mcpUrl;

  if (opts.agent) {
    const rawParts = opts.agent
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (rawParts.length === 1 && (rawParts[0] === 'all' || rawParts[0] === 'list' || rawParts[0] === 'clis')) {
      opts.agent = rawParts[0];
      opts.explicitAgent = rawParts[0] === 'clis' || opts.installCli;
    } else {
      const normalized = [...new Set(rawParts.map((p) => AGENT_ALIASES[p] || p))];
      opts.agent = normalized.length === 1 ? normalized[0] : normalized.join(',');
      opts.agentList = normalized;
      opts.explicitAgent = true;
    }
  } else if (opts.installCli) {
    // Default --install-cli / --upgrade-cli without --agent targets all 8 supported CLIs
    opts.agent = 'clis';
    opts.explicitAgent = true;
  }

  return opts;
}

function printHelp() {
  console.log(`Brain Universal Cross-Agent Connector & CLI Installer

Usage:
  ./scripts/connect-agent.sh --agent <name|clis|all|list> [options]
  node scripts/brain-connect.mjs --agent <name|clis|all|list> [options]

Options:
  -a, --agent <name[,name2]>   Target agent (${AGENTS_META.map((a) => a.id).join(', ')}, clis, all, list)
                               Aliases: antigravity-cli/agy, codex-cli, cursor-cli/cursor-agent,
                               opencode-cli, grok-cli, claude/claude-cli, gemini, copilot-cli/github-copilot-cli
  -u, --url <url>              Brain server URL (default: $BRAIN_URL or ${DEFAULT_URL})
  -k, --api-key <key>          Optional Bearer API key (default: $BRAIN_API_KEY)
  -t, --transport <mode>       Transport: "http" (Streamable HTTP) or "stdio" (Node bridge)
      --install-cli            Install missing CLI binaries for selected target(s) before configuring Brain
      --upgrade-cli            Install missing or upgrade existing CLI binaries to latest release
      --cli-status             Probe installed status, version, and binary path for supported AI CLIs
      --refresh                Refresh installed Brain skills, rules and hook scripts only (default: all)
                               Keep server URLs, secrets, configuration and hook registrations unchanged
      --install-scheduler      Also install/update a periodic background conversation harvester
      --uninstall-scheduler    Remove the periodic background conversation harvester
      --scheduler-status       Show current background conversation harvester schedule status
      --interval-minutes <n>   Harvester schedule interval in minutes, 1..1439 (default: 5)
      --dry-run                Preview exact actions without modifying any files or installing binaries (DEFAULT)
      --apply                  Execute CLI installers (if requested) and write/merge config files safely (.bak backups)
  -h, --help                   Show this help message

Examples:
  node scripts/brain-connect.mjs --cli-status
  node scripts/brain-connect.mjs --agent clis --install-cli --url http://127.0.0.1:8787 --dry-run
  node scripts/brain-connect.mjs --refresh --apply
  node scripts/brain-connect.mjs --agent antigravity-cli,codex-cli,cursor-cli,opencode,grok-cli,claude-code,gemini-cli,copilot-cli --install-cli --apply
  ./scripts/connect-agent.sh --agent all --install-scheduler --url http://127.0.0.1:8787 --apply
  node scripts/brain-connect.mjs --scheduler-status
`);
}

function printAgentList() {
  console.log('Supported Agents for Brain Cross-Agent Memory:\n');
  const maxId = Math.max(...AGENTS_META.map((a) => a.id.length));
  for (const agent of AGENTS_META) {
    const pad = ' '.repeat(maxId - agent.id.length + 2);
    const badge = agent.type === 'web' ? '[web/remote]' : `[local/${agent.defaultTransport}]`;
    console.log(`  ${agent.id}${pad}${badge.padEnd(14)} ${agent.summary}`);
  }
  console.log('\nUse --agent <id> --dry-run to preview, or --apply to install.');
}

function readIntegrationFile(relPath) {
  return fs.readFileSync(path.join(INTEGRATIONS_DIR, relPath), 'utf8');
}

function getAppConfigRoot() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support');
  }
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  }
  return path.join(home, '.config');
}

function getClaudeDesktopConfigPath() {
  return path.join(getAppConfigRoot(), 'Claude', 'claude_desktop_config.json');
}

function getClineConfigPaths(explicit = false) {
  const root = getAppConfigRoot();
  const candidates = [
    path.join(os.homedir(), '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
    path.join(root, 'Cursor', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
    path.join(root, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
  ];
  const existing = candidates.filter((p) => fs.existsSync(p) || fs.existsSync(path.dirname(p)));
  if (existing.length > 0) return existing;
  return explicit ? [candidates[0]] : [];
}

function makeStdioServerEntry(baseUrl, apiKey, extra = {}) {
  const env = { BRAIN_URL: baseUrl };
  if (apiKey) {
    env.BRAIN_API_KEY = apiKey;
  }
  return {
    ...extra,
    command: 'node',
    args: [STDIO_BRIDGE_PATH],
    env,
  };
}

function contentLooksSecret(content) {
  return /Bearer\s+\S+|BRAIN_API_KEY["'\s:=]+[^"'\s,}]+/i.test(content || '');
}

function backupFile(filePath, restrictPerms = false) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${filePath}.bak.${stamp}`;
  fs.copyFileSync(filePath, backupPath);
  let shouldRestrict = restrictPerms;
  if (!shouldRestrict) {
    try {
      shouldRestrict = contentLooksSecret(fs.readFileSync(backupPath, 'utf8'));
    } catch {
      // ignore
    }
  }
  if (shouldRestrict) {
    try {
      fs.chmodSync(backupPath, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
  }
  return backupPath;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: {} };
  }
  // Strip leading UTF-8 BOM (\uFEFF) common in Windows PowerShell-edited JSON files
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) {
    return { exists: true, data: {} };
  }
  try {
    return { exists: true, data: JSON.parse(raw) };
  } catch (err) {
    throw new Error(`Existing JSON file is invalid (${filePath}): ${err.message}`);
  }
}

function mergeFencedBlock(existingContent, blockBody, startMarker, endMarker) {
  const cleanedExisting = (existingContent || '').replace(/^\uFEFF/, '');
  const wrapped = `${startMarker}\n${blockBody.trim()}\n${endMarker}\n`;
  if (!cleanedExisting.trim()) {
    return wrapped;
  }
  const startIdx = cleanedExisting.indexOf(startMarker);
  const endIdx = cleanedExisting.indexOf(endMarker);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = cleanedExisting.slice(0, startIdx);
    const after = cleanedExisting.slice(endIdx + endMarker.length).replace(/^\r?\n/, '');
    return `${before}${wrapped}${after}`;
  }
  const sep = cleanedExisting.endsWith('\n') ? '\n' : '\n\n';
  return `${cleanedExisting}${sep}${wrapped}`;
}

function previewSnippet(content, maxLines = 18) {
  const lines = content.trimEnd().split('\n');
  if (lines.length <= maxLines) {
    return lines.map((l) => `    ${l}`).join('\n');
  }
  const shown = lines.slice(0, maxLines).map((l) => `    ${l}`).join('\n');
  return `${shown}\n    ... (${lines.length - maxLines} more lines)`;
}

function executePlan(agentId, actions, notes, opts) {
  const modeLabel = opts.apply ? 'APPLY' : 'DRY-RUN';
  console.log(`\n=== [${agentId}] (${modeLabel}) ===`);

  for (const action of actions) {
    const exists = fs.existsSync(action.target);
    const outContent = action.forceLf ? action.content.replace(/\r\n/g, '\n') : action.content;
    if (exists && fs.readFileSync(action.target, 'utf8') === outContent &&
        (!action.executable || process.platform === 'win32' || (fs.statSync(action.target).mode & 0o100))) {
      console.log(`  [current] ${action.target}`);
      continue;
    }
    if (!opts.apply) {
      console.log(`  [preview] ${action.kind} -> ${action.target} (${exists ? 'update + .bak backup' : 'create'})`);
      if (!opts.refresh && action.preview && !action.containsSecret && !contentLooksSecret(action.preview)) {
        console.log(previewSnippet(action.preview));
      }
      continue;
    }

    fs.mkdirSync(path.dirname(action.target), { recursive: true });
    const hasSecret = Boolean(action.containsSecret) || contentLooksSecret(action.content);
    let bak = null;
    if (exists && action.backup !== false) {
      bak = backupFile(action.target, hasSecret);
    }
    fs.writeFileSync(action.target, outContent, 'utf8');
    try {
      if (action.executable) {
        fs.chmodSync(action.target, 0o755);
      } else if (hasSecret) {
        fs.chmodSync(action.target, 0o600);
      }
    } catch {
      // ignore chmod no-op on Windows
    }
    console.log(
      `  [written] ${action.kind} -> ${action.target}${hasSecret && !action.executable ? ' (mode 0600)' : ''}${bak ? ` (backup: ${bak})` : ''}`,
    );
  }

  for (const note of notes) {
    console.log(`\n${note}`);
  }
}

function jsonConfig(target, mutator, label, containsSecret = false) {
  const { data } = readJsonSafe(target);
  const next = structuredClone(data);
  mutator(next);
  const content = `${JSON.stringify(next, null, 2)}\n`;
  return {
    kind: label,
    target,
    content,
    // Other entries in the user's settings may contain unrelated credentials.
    preview: null,
    backup: true,
    containsSecret,
  };
}

function buildMarkdownMergeAction(target, integrationRelPath, label) {
  const snippet = readIntegrationFile(integrationRelPath);
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  const content = mergeFencedBlock(existing, snippet, MD_START, MD_END);
  return {
    integrationRelPath,
    managed: existing.includes(MD_START) && existing.includes(MD_END),
    kind: label,
    target,
    content,
    preview: `${MD_START}\n${snippet.trim().split('\n').slice(0, 8).join('\n')}\n...\n${MD_END}`,
    backup: true,
  };
}

function buildCopyFileAction(target, integrationRelPath, label, executable = false, forceLf = false) {
  const content = readIntegrationFile(integrationRelPath);
  return {
    integrationRelPath,
    managed: fs.existsSync(target),
    kind: label,
    target,
    content: forceLf ? content.replace(/\r\n/g, '\n') : content,
    preview: content,
    executable,
    forceLf,
    backup: true,
  };
}

function buildTomlBrainBlock(transport, opts, mode = 'codex') {
  if (transport === 'stdio') {
    return [
      '[mcp_servers.brain]',
      'command = "node"',
      `args = [${JSON.stringify(STDIO_BRIDGE_PATH)}]`,
      '',
      '[mcp_servers.brain.env]',
      `BRAIN_URL = ${JSON.stringify(opts.baseUrl)}`,
      ...(opts.apiKey ? [`BRAIN_API_KEY = ${JSON.stringify(opts.apiKey)}`] : []),
    ].join('\n');
  }
  if (mode === 'grok') {
    return [
      '[mcp_servers.brain]',
      `url = ${JSON.stringify(opts.mcpUrl)}`,
      ...(opts.apiKey ? [`headers = { "Authorization" = ${JSON.stringify(`Bearer ${opts.apiKey}`)} }`] : []),
    ].join('\n');
  }
  return [
    '[mcp_servers.brain]',
    `url = ${JSON.stringify(opts.mcpUrl)}`,
    ...(opts.apiKey ? ['bearer_token_env_var = "BRAIN_API_KEY"'] : []),
  ].join('\n');
}

function buildAgentPlan(agentId, opts) {
  const home = os.homedir();
  const meta = AGENTS_META.find((a) => a.id === agentId);
  const transport = opts.transport || meta.defaultTransport;
  const actions = [];
  const notes = [];
  // A refresh never needs to parse, serialize or replace client configuration.
  const buildJsonMergeAction = opts.refresh ? target => ({ target }) : jsonConfig;

  switch (agentId) {
    case 'antigravity': {
      const mcpTarget = path.join(home, '.gemini', 'config', 'mcp_config.json');
      const serverCfg =
        transport === 'stdio'
          ? makeStdioServerEntry(opts.baseUrl, opts.apiKey)
          : {
              serverUrl: opts.mcpUrl,
              ...(opts.apiKey
                ? { headers: { Authorization: `Bearer ${opts.apiKey}` } }
                : {}),
            };
      actions.push(
        buildJsonMergeAction(
          mcpTarget,
          (cfg) => {
            cfg.mcpServers = cfg.mcpServers || {};
            cfg.mcpServers.brain = serverCfg;
          },
          `Merge MCP server (${transport})`,
          Boolean(opts.apiKey),
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(home, '.gemini', 'config', 'skills', 'brain-memory', 'SKILL.md'),
          'antigravity/SKILL.md',
          'Install Antigravity Skill',
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(home, '.agents', 'skills', 'brain-memory', 'SKILL.md'),
          'universal-skill.md',
          'Install Universal Cross-Agent Skill (~/.agents/skills)',
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(home, '.gemini', 'config', 'rules', 'brain-memory.md'),
          'antigravity/always-on-rule.md',
          'Install Always-On Rule',
        ),
      );
      notes.push(
        `  Next: Reload Antigravity (or inspect Additional Options (...) -> MCP Servers) to see all 14 Brain tools.`,
      );
      break;
    }

    case 'claude-code': {
      const mcpTarget = path.join(home, '.claude.json');
      const serverCfg =
        transport === 'stdio'
          ? makeStdioServerEntry(opts.baseUrl, opts.apiKey, { type: 'stdio' })
          : {
              type: 'http',
              url: opts.mcpUrl,
              ...(opts.apiKey
                ? { headers: { Authorization: `Bearer ${opts.apiKey}` } }
                : {}),
            };
      actions.push(
        buildJsonMergeAction(
          mcpTarget,
          (cfg) => {
            cfg.mcpServers = cfg.mcpServers || {};
            cfg.mcpServers.brain = serverCfg;
          },
          `Merge MCP server (${transport})`,
          Boolean(opts.apiKey),
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(home, '.claude', 'skills', 'brain-memory', 'SKILL.md'),
          'claude-code/SKILL.md',
          'Install Claude Code Skill',
        ),
      );
      actions.push(
        buildMarkdownMergeAction(
          path.join(home, '.claude', 'CLAUDE.md'),
          'claude-code/CLAUDE.md',
          'Merge CLAUDE.md memory loop',
        ),
      );

      // Install both POSIX .sh (LF-normalized) and cross-platform Node .mjs hooks (safe on Windows cmd.exe/pwsh + Unix)
      const hookDir = path.join(home, '.claude', 'hooks', 'brain');
      const hookPromptSh = path.join(hookDir, 'user-prompt-submit.sh');
      const hookStopSh = path.join(hookDir, 'stop-reminder.sh');
      const hookPromptMjs = path.join(hookDir, 'user-prompt-submit.mjs');
      const hookStopMjs = path.join(hookDir, 'stop-reminder.mjs');

      actions.push(
        buildCopyFileAction(
          hookPromptSh,
          'claude-code/hooks/user-prompt-submit.sh',
          'Install UserPromptSubmit shell hook (LF)',
          true,
          true,
        ),
      );
      actions.push(
        buildCopyFileAction(
          hookStopSh,
          'claude-code/hooks/stop-reminder.sh',
          'Install Stop reminder shell hook (LF)',
          true,
          true,
        ),
      );
      actions.push(
        buildCopyFileAction(
          hookPromptMjs,
          'claude-code/hooks/user-prompt-submit.mjs',
          'Install cross-platform UserPromptSubmit Node hook',
          true,
          true,
        ),
      );
      actions.push(
        buildCopyFileAction(
          hookStopMjs,
          'claude-code/hooks/stop-reminder.mjs',
          'Install cross-platform Stop reminder Node hook',
          true,
          true,
        ),
      );

      const promptCmd = `node "${hookPromptMjs.replace(/\\/g, '/')}" --agent claude-code --url "${opts.baseUrl}"`;
      const stopCmd = `node "${hookStopMjs.replace(/\\/g, '/')}" --agent claude-code --url "${opts.baseUrl}"`;

      const settingsTarget = path.join(home, '.claude', 'settings.json');
      actions.push(
        buildJsonMergeAction(
          settingsTarget,
          (cfg) => {
            if (cfg.skillOverrides && cfg.skillOverrides['brain-memory'] === 'off') {
              delete cfg.skillOverrides['brain-memory'];
            }
            cfg.hooks = cfg.hooks || {};
            const ensureHook = (eventName, commandStr, matchSuffix) => {
              cfg.hooks[eventName] = Array.isArray(cfg.hooks[eventName])
                ? cfg.hooks[eventName]
                : [];
              let updatedExisting = false;
              for (const entry of cfg.hooks[eventName]) {
                if (!Array.isArray(entry?.hooks)) continue;
                for (const h of entry.hooks) {
                  if (
                    typeof h?.command === 'string' &&
                    (h.command === commandStr || h.command.includes(matchSuffix))
                  ) {
                    h.command = commandStr;
                    updatedExisting = true;
                  }
                }
              }
              if (!updatedExisting) {
                cfg.hooks[eventName].push({
                  hooks: [{ type: 'command', command: commandStr }],
                });
              }
            };
            ensureHook('UserPromptSubmit', promptCmd, 'hooks/brain/user-prompt-submit');
            ensureHook('Stop', stopCmd, 'hooks/brain/stop-reminder');
          },
          'Register cross-platform Claude Code hooks',
        ),
      );
      notes.push(
        `  Next: Run 'claude mcp list' to verify 'brain' is connected with all 14 Brain MCP tools.`,
      );
      break;
    }

    case 'claude-desktop': {
      const cfgPath = getClaudeDesktopConfigPath();
      const serverCfg = makeStdioServerEntry(opts.baseUrl, opts.apiKey);
      if (opts.transport === 'http') {
        notes.push(
          `  Note: Claude Desktop local config uses stdio; configuring brain-mcp-stdio.mjs bridged to ${opts.mcpUrl}.`,
        );
      }
      actions.push(
        buildJsonMergeAction(
          cfgPath,
          (cfg) => {
            cfg.mcpServers = cfg.mcpServers || {};
            cfg.mcpServers.brain = serverCfg;
          },
          'Merge Claude Desktop stdio bridge',
          Boolean(opts.apiKey),
        ),
      );
      const projInstructions = readIntegrationFile('claude-desktop/project-instructions.md');
      notes.push(
        `  Next: Restart Claude Desktop, then paste these instructions into your Claude Project Instructions:\n\n${projInstructions.trim()}`,
      );
      break;
    }

    case 'cursor': {
      const mcpTarget = path.join(home, '.cursor', 'mcp.json');
      const serverCfg =
        transport === 'stdio'
          ? makeStdioServerEntry(opts.baseUrl, opts.apiKey)
          : {
              url: opts.mcpUrl,
              ...(opts.apiKey
                ? { headers: { Authorization: `Bearer ${opts.apiKey}` } }
                : {}),
            };
      actions.push(
        buildJsonMergeAction(
          mcpTarget,
          (cfg) => {
            cfg.mcpServers = cfg.mcpServers || {};
            cfg.mcpServers.brain = serverCfg;
          },
          `Merge Cursor MCP server (${transport})`,
          Boolean(opts.apiKey),
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(home, '.cursor', 'rules', 'brain-memory.mdc'),
          'cursor/brain-memory.mdc',
          'Install Cursor alwaysApply rule',
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(home, '.cursor', 'skills', 'brain-memory', 'SKILL.md'),
          'cursor/SKILL.md',
          'Install Cursor Skill',
        ),
      );
      const cursorHookDir = path.join(home, '.cursor', 'hooks', 'brain');
      const cursorPromptMjs = path.join(cursorHookDir, 'user-prompt-submit.mjs');
      const cursorStopMjs = path.join(cursorHookDir, 'stop-reminder.mjs');
      actions.push(
        buildCopyFileAction(
          cursorPromptMjs,
          'claude-code/hooks/user-prompt-submit.mjs',
          'Install Cursor beforeSubmitPrompt hook',
          true,
          true,
        ),
      );
      actions.push(
        buildCopyFileAction(
          cursorStopMjs,
          'claude-code/hooks/stop-reminder.mjs',
          'Install Cursor stop hook',
          true,
          true,
        ),
      );
      const cursorPromptCmd = `node "${cursorPromptMjs.replace(/\\/g, '/')}" --agent cursor --url "${opts.baseUrl}"`;
      const cursorStopCmd = `node "${cursorStopMjs.replace(/\\/g, '/')}" --agent cursor --url "${opts.baseUrl}"`;
      actions.push(
        buildJsonMergeAction(
          path.join(home, '.cursor', 'hooks.json'),
          (cfg) => {
            cfg.version = cfg.version || 1;
            cfg.hooks = cfg.hooks || {};
            const ensureFlatHook = (eventName, commandStr, marker) => {
              cfg.hooks[eventName] = Array.isArray(cfg.hooks[eventName])
                ? cfg.hooks[eventName]
                : [];
              let found = false;
              for (const h of cfg.hooks[eventName]) {
                if (typeof h?.command === 'string' && h.command.includes(marker)) {
                  h.command = commandStr;
                  h.type = 'command';
                  found = true;
                }
              }
              if (!found) {
                cfg.hooks[eventName].push({ command: commandStr, type: 'command' });
              }
            };
            ensureFlatHook('beforeSubmitPrompt', cursorPromptCmd, 'hooks/brain/user-prompt-submit');
            ensureFlatHook('stop', cursorStopCmd, 'hooks/brain/stop-reminder');
          },
          'Register Cursor hooks',
        ),
      );
      notes.push(
        `  Next: Restart Cursor or open Settings -> MCP to confirm 'brain' is green.`,
      );
      break;
    }

    case 'windsurf': {
      const mcpTarget = path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
      const serverCfg =
        transport === 'stdio'
          ? makeStdioServerEntry(opts.baseUrl, opts.apiKey)
          : {
              serverUrl: opts.mcpUrl,
              ...(opts.apiKey
                ? { headers: { Authorization: `Bearer ${opts.apiKey}` } }
                : {}),
            };
      actions.push(
        buildJsonMergeAction(
          mcpTarget,
          (cfg) => {
            cfg.mcpServers = cfg.mcpServers || {};
            cfg.mcpServers.brain = serverCfg;
          },
          `Merge Windsurf MCP server (${transport})`,
          Boolean(opts.apiKey),
        ),
      );
      actions.push(
        buildMarkdownMergeAction(
          path.join(home, '.codeium', 'windsurf', 'memories', 'global_rules.md'),
          'windsurf/global_rules.md',
          'Merge Windsurf global_rules.md',
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(home, '.codeium', 'windsurf', 'skills', 'brain-memory', 'SKILL.md'),
          'windsurf/SKILL.md',
          'Install Windsurf Skill',
        ),
      );
      notes.push(
        `  Next: Open Windsurf Cascade -> MCP icon -> Refresh to load Brain tools.`,
      );
      break;
    }

    case 'codex': {
      const tomlTarget = path.join(home, '.codex', 'config.toml');
      const existingToml = fs.existsSync(tomlTarget) ? fs.readFileSync(tomlTarget, 'utf8') : '';
      const tomlBlock = buildTomlBrainBlock(transport, opts, 'codex');
      const tomlHasSecret = transport === 'stdio' && Boolean(opts.apiKey);
      const mergedToml = mergeFencedBlock(existingToml, tomlBlock, TOML_START, TOML_END);
      actions.push({
        kind: `Merge Codex config.toml (${transport})`,
        target: tomlTarget,
        content: mergedToml,
        preview: `${TOML_START}\n${tomlBlock}\n${TOML_END}`,
        backup: true,
        containsSecret: tomlHasSecret,
      });
      actions.push(
        buildMarkdownMergeAction(
          path.join(home, '.codex', 'AGENTS.md'),
          'codex/AGENTS.md',
          'Merge Codex AGENTS.md',
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(home, '.codex', 'skills', 'brain-memory', 'SKILL.md'),
          'codex/SKILL.md',
          'Install Codex Skill',
        ),
      );
      const codexHookDir = path.join(home, '.codex', 'hooks', 'brain');
      const codexPromptMjs = path.join(codexHookDir, 'user-prompt-submit.mjs');
      const codexStopMjs = path.join(codexHookDir, 'stop-reminder.mjs');
      actions.push(
        buildCopyFileAction(
          codexPromptMjs,
          'claude-code/hooks/user-prompt-submit.mjs',
          'Install Codex UserPromptSubmit hook',
          true,
          true,
        ),
      );
      actions.push(
        buildCopyFileAction(
          codexStopMjs,
          'claude-code/hooks/stop-reminder.mjs',
          'Install Codex Stop hook',
          true,
          true,
        ),
      );
      const codexPromptCmd = `node "${codexPromptMjs.replace(/\\/g, '/')}" --agent codex --url "${opts.baseUrl}"`;
      const codexStopCmd = `node "${codexStopMjs.replace(/\\/g, '/')}" --agent codex --url "${opts.baseUrl}"`;
      actions.push(
        buildJsonMergeAction(
          path.join(home, '.codex', 'hooks.json'),
          (cfg) => {
            cfg.hooks = cfg.hooks || {};
            const ensureCodexHook = (eventName, commandStr, marker) => {
              cfg.hooks[eventName] = Array.isArray(cfg.hooks[eventName])
                ? cfg.hooks[eventName]
                : [];
              let found = false;
              for (const entry of cfg.hooks[eventName]) {
                if (!Array.isArray(entry?.hooks)) continue;
                for (const h of entry.hooks) {
                  if (typeof h?.command === 'string' && h.command.includes(marker)) {
                    h.command = commandStr;
                    h.timeout = 10;
                    found = true;
                  }
                }
              }
              if (!found) {
                cfg.hooks[eventName].push({
                  hooks: [{ type: 'command', command: commandStr, timeout: 10 }],
                });
              }
            };
            ensureCodexHook('UserPromptSubmit', codexPromptCmd, 'hooks/brain/user-prompt-submit');
            ensureCodexHook('Stop', codexStopCmd, 'hooks/brain/stop-reminder');
          },
          'Register Codex hooks',
        ),
      );
      if (transport === 'http' && opts.apiKey) {
        notes.push(`  Note: Export BRAIN_API_KEY in your shell before running codex.`);
      }
      notes.push(`  Next: Run 'codex' and ask it to call memory_list_timeline to verify.`);
      break;
    }

    case 'gemini-cli': {
      const settingsTarget = path.join(home, '.gemini', 'settings.json');
      const serverCfg =
        transport === 'stdio'
          ? makeStdioServerEntry(opts.baseUrl, opts.apiKey)
          : {
              httpUrl: opts.mcpUrl,
              ...(opts.apiKey
                ? { headers: { Authorization: `Bearer ${opts.apiKey}` } }
                : {}),
            };
      const geminiHookDir = path.join(home, '.gemini', 'hooks', 'brain');
      const geminiPromptMjs = path.join(geminiHookDir, 'user-prompt-submit.mjs');
      const geminiStopMjs = path.join(geminiHookDir, 'stop-reminder.mjs');
      actions.push(
        buildCopyFileAction(
          geminiPromptMjs,
          'claude-code/hooks/user-prompt-submit.mjs',
          'Install Gemini CLI BeforeAgent hook',
          true,
          true,
        ),
      );
      actions.push(
        buildCopyFileAction(
          geminiStopMjs,
          'claude-code/hooks/stop-reminder.mjs',
          'Install Gemini CLI AfterAgent hook',
          true,
          true,
        ),
      );
      const geminiBeforeCmd = `node "${geminiPromptMjs.replace(/\\/g, '/')}" --agent gemini-cli --url "${opts.baseUrl}"`;
      const geminiAfterCmd = `node "${geminiStopMjs.replace(/\\/g, '/')}" --agent gemini-cli --url "${opts.baseUrl}"`;
      actions.push(
        buildJsonMergeAction(
          settingsTarget,
          (cfg) => {
            cfg.mcpServers = cfg.mcpServers || {};
            cfg.mcpServers.brain = serverCfg;
            cfg.hooks = cfg.hooks || {};
            const ensureGeminiHook = (eventName, commandStr, marker) => {
              cfg.hooks[eventName] = Array.isArray(cfg.hooks[eventName])
                ? cfg.hooks[eventName]
                : [];
              let found = false;
              for (const entry of cfg.hooks[eventName]) {
                if (!Array.isArray(entry?.hooks)) continue;
                for (const h of entry.hooks) {
                  if (typeof h?.command === 'string' && h.command.includes(marker)) {
                    h.command = commandStr;
                    h.timeout = 10000;
                    found = true;
                  }
                }
              }
              if (!found) {
                cfg.hooks[eventName].push({
                  hooks: [{ type: 'command', command: commandStr, timeout: 10000 }],
                });
              }
            };
            ensureGeminiHook('BeforeAgent', geminiBeforeCmd, 'hooks/brain/user-prompt-submit');
            ensureGeminiHook('AfterAgent', geminiAfterCmd, 'hooks/brain/stop-reminder');
          },
          `Merge Gemini CLI MCP server & hooks (${transport})`,
          Boolean(opts.apiKey),
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(home, '.gemini', 'skills', 'brain-memory', 'SKILL.md'),
          'gemini-cli/SKILL.md',
          'Install Gemini CLI Skill',
        ),
      );
      actions.push(
        buildMarkdownMergeAction(
          path.join(home, '.gemini', 'GEMINI.md'),
          'gemini-cli/GEMINI.md',
          'Merge Gemini CLI GEMINI.md',
        ),
      );
      notes.push(`  Next: Launch 'gemini' and run '/mcp' to verify 'brain' is active.`);
      break;
    }

    case 'chatgpt': {
      const remoteUrl = opts.baseUrl.startsWith('https://')
        ? opts.mcpUrl
        : 'https://brain.yourdomain.com/mcp';
      const customInstructions = readIntegrationFile('chatgpt/custom-instructions.md');
      notes.push(
        [
          '  ChatGPT is a cloud web agent (no local files modified).',
          '',
          '  1. Expose Brain over HTTPS with AUTH_MODE=secured:',
          '     - Cloudflare Tunnel: docker compose --profile tunnel up -d --build',
          '     - Caddy Auto-TLS:    docker compose --profile caddy up -d --build',
          '',
          '  2. In ChatGPT -> Settings -> Apps & Connectors -> Advanced -> Enable Developer Mode:',
          '     - Create Connector named "Brain Memory"',
          `     - MCP Server URL: ${remoteUrl}`,
          '     - Auth: OAuth (auto-discovers /.well-known/oauth-authorization-server & /oauth/register)',
          '       Approve on /oauth/authorize using your ADMIN_PASSCODE.',
          '',
          '  3. Full guide: integrations/chatgpt/mcp-connector-guide.md',
          '',
          '  4. Paste Custom Instructions:',
          customInstructions.trim(),
        ].join('\n'),
      );
      break;
    }

    case 'grok': {
      const grokDir = path.join(home, '.grok');
      if (fs.existsSync(grokDir) || opts.explicitAgent) {
        const grokHookDir = path.join(grokDir, 'hooks', 'brain');
        const grokPromptMjs = path.join(grokHookDir, 'user-prompt-submit.mjs');
        const grokStopMjs = path.join(grokHookDir, 'stop-reminder.mjs');
        actions.push(
          buildCopyFileAction(
            grokPromptMjs,
            'claude-code/hooks/user-prompt-submit.mjs',
            'Install Grok CLI UserPromptSubmit hook',
            true,
            true,
          ),
        );
        actions.push(
          buildCopyFileAction(
            grokStopMjs,
            'claude-code/hooks/stop-reminder.mjs',
            'Install Grok CLI Stop hook',
            true,
            true,
          ),
        );

        const grokPromptCmd = `node "${grokPromptMjs.replace(/\\/g, '/')}" --agent grok --url "${opts.baseUrl}"`;
        const grokStopCmd = `node "${grokStopMjs.replace(/\\/g, '/')}" --agent grok --url "${opts.baseUrl}"`;
        const grokHooksToml = [
          '',
          '[[hooks.UserPromptSubmit]]',
          'matcher = ""',
          '  [[hooks.UserPromptSubmit.hooks]]',
          '  type = "command"',
          `  command = '${grokPromptCmd.replace(/'/g, "''")}'`,
          '  timeout = 10',
          '',
          '[[hooks.Stop]]',
          'matcher = ""',
          '  [[hooks.Stop.hooks]]',
          '  type = "command"',
          `  command = '${grokStopCmd.replace(/'/g, "''")}'`,
          '  timeout = 10',
        ].join('\n');

        const tomlTarget = path.join(grokDir, 'config.toml');
        const existingToml = fs.existsSync(tomlTarget) ? fs.readFileSync(tomlTarget, 'utf8') : '';
        const tomlBlock = `${buildTomlBrainBlock(transport, opts, 'grok')}\n${grokHooksToml}`;
        const mergedToml = mergeFencedBlock(existingToml, tomlBlock, TOML_START, TOML_END);
        actions.push({
          kind: `Merge Grok CLI config.toml & hooks (${transport})`,
          target: tomlTarget,
          content: mergedToml,
          preview: `${TOML_START}\n${tomlBlock}\n${TOML_END}`,
          backup: true,
          containsSecret: Boolean(opts.apiKey),
        });
        actions.push(
          buildCopyFileAction(
            path.join(grokDir, 'skills', 'brain-memory', 'SKILL.md'),
            'grok/SKILL.md',
            'Install Grok CLI Skill',
          ),
        );
        actions.push(
          buildCopyFileAction(
            path.join(grokDir, 'rules', 'brain-memory.md'),
            'grok/always-on-rule.md',
            'Install Grok CLI Always-On Rule',
          ),
        );
      }

      const remoteUrl = opts.baseUrl.startsWith('https://')
        ? opts.mcpUrl
        : 'https://brain.yourdomain.com/mcp';
      const customInstructions = readIntegrationFile('grok/custom-instructions.md');
      notes.push(
        [
          '  Grok Web / xAI Responses API remote setup:',
          `  - Remote MCP Server URL (HTTPS): ${remoteUrl}`,
          '  - Auth: OAuth 2.1 or Bearer API key (create in Brain Web UI -> Agent Setup Hub)',
          '  - Full guide: integrations/grok/mcp-connector-guide.md',
          '',
          customInstructions.trim(),
        ].join('\n'),
      );
      break;
    }

    case 'opencode': {
      const ocConfigDir = path.join(home, '.config', 'opencode');
      const ocDataDir = path.join(home, '.local', 'share', 'opencode');
      const ocProbe = opts.refresh ? {} : probeCliBinary('opencode');
      if (!fs.existsSync(ocConfigDir) && !fs.existsSync(ocDataDir) && !ocProbe.installed && !opts.explicitAgent) {
        notes.push('  OpenCode directory/binary not found; skipping (pass --agent opencode or --install-cli to install).');
        break;
      }

      const isLegacyV1 = Boolean(ocProbe.version && /^1\./.test(ocProbe.version.replace(/^opencode\s+/i, '')));
      const cfgTarget = path.join(ocConfigDir, 'opencode.json');
      const remoteEntry = {
        type: 'remote',
        url: opts.mcpUrl,
        ...(isLegacyV1 ? { enabled: true } : {}),
        ...(opts.apiKey ? { headers: { Authorization: `Bearer ${opts.apiKey}` } } : {}),
      };
      const localEntry = {
        type: 'local',
        command: ['node', STDIO_BRIDGE_PATH],
        ...(isLegacyV1 ? { enabled: true } : {}),
        environment: {
          BRAIN_URL: opts.baseUrl,
          ...(opts.apiKey ? { BRAIN_API_KEY: opts.apiKey } : {}),
        },
      };
      const serverEntry = transport === 'stdio' ? localEntry : remoteEntry;

      actions.push(
        buildJsonMergeAction(
          cfgTarget,
          (cfg) => {
            cfg.$schema = cfg.$schema || 'https://opencode.ai/config.json';
            cfg.mcp = cfg.mcp && typeof cfg.mcp === 'object' ? cfg.mcp : {};
            if (isLegacyV1 && !cfg.mcp.servers) {
              cfg.mcp.brain = serverEntry;
            } else {
              if (cfg.mcp.brain) delete cfg.mcp.brain;
              cfg.mcp.servers = cfg.mcp.servers && typeof cfg.mcp.servers === 'object' ? cfg.mcp.servers : {};
              cfg.mcp.servers.brain = serverEntry;
            }
          },
          `Merge OpenCode MCP server (${transport})`,
          Boolean(opts.apiKey),
        ),
      );
      actions.push(
        buildMarkdownMergeAction(
          path.join(ocConfigDir, 'AGENTS.md'),
          'opencode/AGENTS.md',
          'Merge OpenCode global AGENTS.md',
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(ocConfigDir, 'skills', 'brain-memory', 'SKILL.md'),
          'opencode/SKILL.md',
          'Install OpenCode Skill',
        ),
      );
      notes.push(`  Next: Run 'opencode mcp list' to verify 'brain' is connected.`);
      break;
    }

    case 'copilot': {
      const copilotDir = process.env.COPILOT_HOME || path.join(home, '.copilot');
      const copilotProbe = opts.refresh ? {} : probeCliBinary('copilot');
      if (!fs.existsSync(copilotDir) && !copilotProbe.installed && !opts.explicitAgent) {
        notes.push('  ~/.copilot directory/binary not found; skipping (pass --agent copilot or --install-cli to install).');
        break;
      }

      const mcpTarget = path.join(copilotDir, 'mcp-config.json');
      const serverCfg =
        transport === 'stdio'
          ? {
              type: 'local',
              ...makeStdioServerEntry(opts.baseUrl, opts.apiKey),
              tools: ['*'],
            }
          : {
              type: 'http',
              url: opts.mcpUrl,
              tools: ['*'],
              ...(opts.apiKey ? { headers: { Authorization: `Bearer ${opts.apiKey}` } } : {}),
            };
      actions.push(
        buildJsonMergeAction(
          mcpTarget,
          (cfg) => {
            cfg.mcpServers = cfg.mcpServers || {};
            cfg.mcpServers.brain = serverCfg;
          },
          `Merge GitHub Copilot CLI MCP server (${transport})`,
          Boolean(opts.apiKey),
        ),
      );
      actions.push(
        buildMarkdownMergeAction(
          path.join(copilotDir, 'copilot-instructions.md'),
          'copilot/copilot-instructions.md',
          'Merge GitHub Copilot CLI global instructions',
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(copilotDir, 'skills', 'brain-memory', 'SKILL.md'),
          'copilot/SKILL.md',
          'Install GitHub Copilot CLI Skill',
        ),
      );

      const copilotHookDir = path.join(copilotDir, 'hooks', 'brain');
      const copilotPromptMjs = path.join(copilotHookDir, 'user-prompt-submit.mjs');
      const copilotStopMjs = path.join(copilotHookDir, 'stop-reminder.mjs');
      actions.push(
        buildCopyFileAction(
          copilotPromptMjs,
          'claude-code/hooks/user-prompt-submit.mjs',
          'Install GitHub Copilot CLI UserPromptSubmit hook',
          true,
          true,
        ),
      );
      actions.push(
        buildCopyFileAction(
          copilotStopMjs,
          'claude-code/hooks/stop-reminder.mjs',
          'Install GitHub Copilot CLI Stop hook',
          true,
          true,
        ),
      );

      const copilotPromptCmd = `node "${copilotPromptMjs.replace(/\\/g, '/')}" --agent copilot --url "${opts.baseUrl}"`;
      const copilotStopCmd = `node "${copilotStopMjs.replace(/\\/g, '/')}" --agent copilot --url "${opts.baseUrl}"`;
      actions.push(
        buildJsonMergeAction(
          path.join(copilotDir, 'hooks', 'brain-hooks.json'),
          (cfg) => {
            cfg.version = cfg.version || 1;
            cfg.hooks = cfg.hooks || {};
            const ensureCopilotHook = (eventName, commandStr, marker) => {
              cfg.hooks[eventName] = Array.isArray(cfg.hooks[eventName]) ? cfg.hooks[eventName] : [];
              let found = false;
              for (const h of cfg.hooks[eventName]) {
                if (typeof h?.command === 'string' && h.command.includes(marker)) {
                  h.command = commandStr;
                  h.type = 'command';
                  found = true;
                }
              }
              if (!found) {
                cfg.hooks[eventName].push({ type: 'command', command: commandStr });
              }
            };
            ensureCopilotHook('UserPromptSubmit', copilotPromptCmd, 'hooks/brain/user-prompt-submit');
            ensureCopilotHook('Stop', copilotStopCmd, 'hooks/brain/stop-reminder');
          },
          'Register GitHub Copilot CLI hooks',
        ),
      );
      notes.push(`  Next: Run 'copilot' and enter '/mcp' to verify 'brain' is active.`);
      break;
    }

    case 'cline': {
      const clinePaths = getClineConfigPaths(opts.explicitAgent);
      const skillPath = path.join(home, '.cline', 'skills', 'brain-memory', 'SKILL.md');
      if (clinePaths.length === 0 && !fs.existsSync(skillPath)) {
        notes.push('  Cline settings not found. Skipping.');
        break;
      }
      const skill = buildCopyFileAction(skillPath, 'cline/SKILL.md', 'Install Cline Skill');
      // Earlier Cline installs only had a server entry.
      if (opts.refresh && !skill.managed) {
        skill.managed = clinePaths.some(target => fs.existsSync(target) &&
          /"brain"\s*:/.test(fs.readFileSync(target, 'utf8')));
      }
      actions.push(skill);
      const serverCfg = {
        ...makeStdioServerEntry(opts.baseUrl, opts.apiKey),
        disabled: false,
        autoApprove: [
          'memory_resume',
          'memory_recall',
          'memory_store_turn',
          'memory_update_handoff',
          'memory_graph_query',
          'memory_list_timeline',
          'workspace_list',
          'workspace_sync_status',
          'code_graph_query',
          'code_get_file',
          'code_get_symbol',
        ],
      };
      for (const targetPath of clinePaths) {
        actions.push(
          buildJsonMergeAction(
            targetPath,
            (cfg) => {
              cfg.mcpServers = cfg.mcpServers || {};
              cfg.mcpServers.brain = serverCfg;
            },
            'Merge Cline MCP stdio server',
            Boolean(opts.apiKey),
          ),
        );
      }
      notes.push('  Next: Reload Cline MCP Servers panel in VS Code / Cursor to verify Brain tools.');
      break;
    }

    case 'continue': {
      const contDir = path.join(home, '.continue');
      if (!fs.existsSync(contDir) && !opts.explicitAgent) {
        notes.push('  ~/.continue directory not found; skipping.');
        break;
      }
      const cfgTarget = path.join(contDir, 'config.json');
      actions.push(
        buildJsonMergeAction(
          cfgTarget,
          (cfg) => {
            cfg.experimental = cfg.experimental || {};
            const list = Array.isArray(cfg.experimental.modelContextProtocolServers)
              ? cfg.experimental.modelContextProtocolServers
              : [];
            const filtered = list.filter(
              (s) =>
                s?.transport?.args?.[0] !== STDIO_BRIDGE_PATH &&
                s?.transport?.url !== opts.mcpUrl,
            );
            filtered.push({
              transport: {
                type: 'stdio',
                ...makeStdioServerEntry(opts.baseUrl, opts.apiKey),
              },
            });
            cfg.experimental.modelContextProtocolServers = filtered;
          },
          'Merge Continue MCP stdio server',
          Boolean(opts.apiKey),
        ),
      );
      actions.push(
        buildCopyFileAction(
          path.join(contDir, 'skills', 'brain-memory', 'SKILL.md'),
          'continue/SKILL.md',
          'Install Continue Skill',
        ),
      );
      notes.push('  Next: Reload Continue in your IDE to load the Brain MCP server and skill.');
      break;
    }

    default:
      throw new Error(`Unsupported agent: "${agentId}". Run with --agent list.`);
  }

  if (opts.refresh) {
    const files = actions.filter(action => action.integrationRelPath);
    // The shared skill can be present even when Antigravity is absent.
    const installed = files.some(file => file.managed && file.integrationRelPath !== 'universal-skill.md');
    // The stop hook imports its prompt sibling. Repair incomplete pairs without
    // creating new hook registrations or touching a deliberately disabled hook.
    const hasHooks = files.some(file => file.managed && file.integrationRelPath.includes('/hooks/'));
    const refresh = files.filter(file =>
      file.managed || (installed && file.integrationRelPath.endsWith('/SKILL.md')) ||
      (hasHooks && file.integrationRelPath.includes('/hooks/') && file.target.endsWith('.mjs')));
    return { actions: refresh, notes: [] };
  }
  return { actions, notes };
}

// ---------------------------------------------------------------------------
// Cross-Platform CLI Binary Detector & Official Installer (--install-cli)
// ---------------------------------------------------------------------------
const NPM_PACKAGE_BY_AGENT = {
  codex: '@openai/codex',
  opencode: '@opencode/cli',
  'gemini-cli': '@google/gemini-cli',
  copilot: '@github/copilot',
  'claude-code': '@anthropic-ai/claude-code',
};

function tryFastNpmShimVersion(binPath, agentId) {
  const pkgName = NPM_PACKAGE_BY_AGENT[agentId];
  if (!pkgName || !fs.existsSync(binPath)) return null;
  const binDir = path.dirname(binPath);
  const candidates = [
    path.join(binDir, 'node_modules', ...pkgName.split('/'), 'package.json'),
    path.join(binDir, '..', 'lib', 'node_modules', ...pkgName.split('/'), 'package.json'),
  ];
  for (const pkgJsonPath of candidates) {
    if (!fs.existsSync(pkgJsonPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      if (pkg?.version) return `${pkgName}@${pkg.version}`;
    } catch {
      // fall through to --version execution
    }
  }
  return null;
}

function execBinaryProbe(binPath, args = ['--version'], agentId = '') {
  if (args.length === 1 && args[0] === '--version' && agentId) {
    const fastVer = tryFastNpmShimVersion(binPath, agentId);
    if (fastVer) {
      return { ok: true, version: fastVer, rawOutput: fastVer, status: 0 };
    }
  }
  const isWin = process.platform === 'win32';
  let res;
  if (isWin && /\.(cmd|bat)$/i.test(binPath)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const quotedArgs = args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
    res = spawnSync(comspec, ['/d', '/s', '/c', `""${binPath}" ${quotedArgs}"`], {
      windowsVerbatimArguments: true,
      encoding: 'utf8',
      timeout: 25000,
    });
  } else {
    res = spawnSync(binPath, args, {
      encoding: 'utf8',
      timeout: 25000,
    });
  }
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const ok =
    res.status === 0 &&
    !/was not found|not installed|command not found|is not recognized/i.test(combined);
  const firstLine = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) || '';
  return { ok, version: firstLine, rawOutput: combined, status: res.status };
}

function locatePathMatches(binName) {
  if (process.platform === 'win32') {
    const res = spawnSync('where.exe', [binName], { encoding: 'utf8', timeout: 5000 });
    if (res.status !== 0) return [];
    return (res.stdout || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/\.ps1$/i.test(l));
  }
  const res = spawnSync('sh', ['-c', `which -a ${binName} 2>/dev/null || command -v ${binName} 2>/dev/null`], {
    encoding: 'utf8',
    timeout: 5000,
  });
  if (res.status !== 0) return [];
  return (res.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function findWindowsGitBash() {
  if (process.platform !== 'win32') return null;
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Git', 'bin', 'bash.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function hasNpm() {
  const probe = process.platform === 'win32'
    ? locatePathMatches('npm').find((p) => /\.(cmd|exe)$/i.test(p))
    : locatePathMatches('npm')[0];
  if (!probe) return false;
  return execBinaryProbe(probe, ['--version']).ok;
}

function runWindowsPowerShellInstaller(commandExpr) {
  const pwshBin = locatePathMatches('pwsh').find((p) => /\.exe$/i.test(p));
  if (pwshBin) {
    return spawnSync(
      pwshBin,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', commandExpr],
      { encoding: 'utf8', stdio: 'inherit', timeout: 300000 },
    );
  }
  // Strip inherited PowerShell 7 PSModulePath so Windows PowerShell 5.1 auto-loads Microsoft.PowerShell.Utility (Get-FileHash, Expand-Archive)
  const cleanEnv = { ...process.env };
  delete cleanEnv.PSModulePath;
  return spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', commandExpr],
    { env: cleanEnv, encoding: 'utf8', stdio: 'inherit', timeout: 300000 },
  );
}

function getCliCandidates(agentId) {
  const home = os.homedir();
  const isWin = process.platform === 'win32';
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const npmWinBin = path.join(appData, 'npm');
  const localBin = path.join(home, '.local', 'bin');
  const npmGlobalBin = path.join(home, '.npm-global', 'bin');

  const list = [];
  const pushIfExists = (...paths) => {
    for (const p of paths) {
      if (p && fs.existsSync(p)) list.push(p);
    }
  };

  switch (agentId) {
    case 'antigravity':
      if (isWin) {
        pushIfExists(
          path.join(localAppData, 'agy', 'bin', 'agy.exe'),
          path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
          path.join(localBin, 'agy.exe'),
          path.join(localBin, 'agy.cmd'),
          path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
          path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.cmd'),
          path.join(localAppData, 'Antigravity', 'bin', 'agy.exe'),
        );
      } else {
        pushIfExists(path.join(localBin, 'agy'), '/usr/local/bin/agy');
      }
      list.push(...locatePathMatches('agy'));
      break;
    case 'claude-code':
      if (isWin) {
        pushIfExists(path.join(localBin, 'claude.exe'), path.join(npmWinBin, 'claude.cmd'));
      } else {
        pushIfExists(path.join(localBin, 'claude'), path.join(npmGlobalBin, 'claude'));
      }
      list.push(...locatePathMatches('claude'));
      break;
    case 'codex':
      if (isWin) pushIfExists(path.join(npmWinBin, 'codex.cmd'));
      else pushIfExists(path.join(localBin, 'codex'), path.join(npmGlobalBin, 'codex'));
      list.push(...locatePathMatches('codex'));
      break;
    case 'cursor':
      if (isWin) {
        pushIfExists(
          path.join(localAppData, 'cursor-agent', 'cursor-agent.cmd'),
          path.join(localAppData, 'cursor-agent', 'cursor-agent.exe'),
          path.join(localAppData, 'cursor-agent', 'agent.cmd'),
          path.join(localAppData, 'cursor-agent', 'agent.exe'),
          path.join(localAppData, 'Programs', 'cursor-agent', 'cursor-agent.cmd'),
          path.join(localAppData, 'Programs', 'cursor-agent', 'cursor-agent.exe'),
          path.join(localBin, 'cursor-agent.cmd'),
          path.join(localBin, 'cursor-agent.exe'),
        );
      } else {
        pushIfExists(
          path.join(localBin, 'cursor-agent'),
          path.join(home, '.local', 'share', 'cursor-agent', 'cursor-agent'),
        );
      }
      list.push(...locatePathMatches('cursor-agent'));
      break;
    case 'opencode':
      if (isWin) {
        pushIfExists(
          path.join(npmWinBin, 'opencode.cmd'),
          path.join(home, '.opencode', 'bin', 'opencode.exe'),
        );
      } else {
        pushIfExists(
          path.join(home, '.opencode', 'bin', 'opencode'),
          path.join(localBin, 'opencode'),
          path.join(npmGlobalBin, 'opencode'),
        );
      }
      list.push(...locatePathMatches('opencode'));
      break;
    case 'grok':
      if (isWin) {
        pushIfExists(path.join(home, '.grok', 'bin', 'grok.exe'));
      } else {
        pushIfExists(path.join(home, '.grok', 'bin', 'grok'), path.join(localBin, 'grok'));
      }
      list.push(...locatePathMatches('grok'));
      break;
    case 'gemini-cli':
      if (isWin) pushIfExists(path.join(npmWinBin, 'gemini.cmd'));
      else pushIfExists(path.join(localBin, 'gemini'), path.join(npmGlobalBin, 'gemini'));
      list.push(...locatePathMatches('gemini'));
      break;
    case 'copilot':
      // Check npm global bin BEFORE generic PATH so VS Code's uninstalled copilot-shim does not shadow @github/copilot
      if (isWin) pushIfExists(path.join(npmWinBin, 'copilot.cmd'));
      else pushIfExists(path.join(localBin, 'copilot'), path.join(npmGlobalBin, 'copilot'));
      list.push(...locatePathMatches('copilot'));
      break;
    default:
      break;
  }

  return [...new Set(list)];
}

function getCliInstallerSpec(agentId) {
  const isWin = process.platform === 'win32';
  const gitBash = findWindowsGitBash();
  const npmAvailable = hasNpm();

  switch (agentId) {
    case 'antigravity':
      return {
        id: 'antigravity',
        label: 'Antigravity CLI (agy)',
        binary: 'agy',
        installDisplay: isWin
          ? 'pwsh -NoProfile -ExecutionPolicy Bypass -Command "irm https://antigravity.google/cli/install.ps1 | iex"'
          : 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
        selfUpdateArgs: ['update'],
        runInstall: () =>
          isWin
            ? runWindowsPowerShellInstaller('irm https://antigravity.google/cli/install.ps1 | iex')
            : spawnSync('bash', ['-lc', 'curl -fsSL https://antigravity.google/cli/install.sh | bash'], {
                encoding: 'utf8',
                stdio: 'inherit',
                timeout: 300000,
              }),
      };
    case 'claude-code':
      return {
        id: 'claude-code',
        label: 'Claude Code CLI (claude)',
        binary: 'claude',
        installDisplay: isWin
          ? 'pwsh -NoProfile -ExecutionPolicy Bypass -Command "irm https://claude.ai/install.ps1 | iex"'
          : 'curl -fsSL https://claude.ai/install.sh | bash',
        selfUpdateArgs: ['update'],
        runInstall: () => {
          const primary = isWin
            ? runWindowsPowerShellInstaller('irm https://claude.ai/install.ps1 | iex')
            : spawnSync('bash', ['-lc', 'curl -fsSL https://claude.ai/install.sh | bash'], {
                encoding: 'utf8',
                stdio: 'inherit',
                timeout: 300000,
              });
          if (primary.status === 0 || !npmAvailable) return primary;
          return runNpmGlobalInstall('@anthropic-ai/claude-code@latest');
        },
      };
    case 'codex':
      return {
        id: 'codex',
        label: 'OpenAI Codex CLI (codex)',
        binary: 'codex',
        installDisplay: 'npm install -g @openai/codex@latest',
        runInstall: () => runNpmGlobalInstall('@openai/codex@latest'),
      };
    case 'cursor':
      return {
        id: 'cursor',
        label: 'Cursor CLI (cursor-agent)',
        binary: 'cursor-agent',
        installDisplay: isWin
          ? "pwsh -NoProfile -ExecutionPolicy Bypass -Command \"irm 'https://cursor.com/install?win32=true' | iex\""
          : 'curl -fsSL https://cursor.com/install | bash',
        runInstall: () =>
          isWin
            ? runWindowsPowerShellInstaller("irm 'https://cursor.com/install?win32=true' | iex")
            : spawnSync('bash', ['-lc', 'curl -fsSL https://cursor.com/install | bash'], {
                encoding: 'utf8',
                stdio: 'inherit',
                timeout: 300000,
              }),
      };
    case 'opencode':
      return {
        id: 'opencode',
        label: 'OpenCode CLI (opencode)',
        binary: 'opencode',
        installDisplay:
          isWin || npmAvailable
            ? 'npm install -g @opencode/cli@latest'
            : 'curl -fsSL https://opencode.ai/v2/install | bash',
        runInstall: () => {
          if (isWin || npmAvailable) {
            return runNpmGlobalInstall('@opencode/cli@latest');
          }
          return spawnSync('bash', ['-lc', 'curl -fsSL https://opencode.ai/v2/install | bash'], {
            encoding: 'utf8',
            stdio: 'inherit',
            timeout: 300000,
          });
        },
      };
    case 'grok':
      return {
        id: 'grok',
        label: 'Grok CLI (grok)',
        binary: 'grok',
        installDisplay:
          isWin && gitBash
            ? `"${gitBash}" -lc "curl -fsSL https://x.ai/cli/install.sh | bash"`
            : 'curl -fsSL https://x.ai/cli/install.sh | bash',
        selfUpdateArgs: ['update'],
        runInstall: () => {
          if (isWin) {
            if (!gitBash) {
              console.error('  Git Bash not found on Windows; install Git for Windows to run https://x.ai/cli/install.sh.');
              return { status: 1 };
            }
            return spawnSync(gitBash, ['-lc', 'curl -fsSL https://x.ai/cli/install.sh | bash'], {
              encoding: 'utf8',
              stdio: 'inherit',
              timeout: 300000,
            });
          }
          return spawnSync('bash', ['-lc', 'curl -fsSL https://x.ai/cli/install.sh | bash'], {
            encoding: 'utf8',
            stdio: 'inherit',
            timeout: 300000,
          });
        },
      };
    case 'gemini-cli':
      return {
        id: 'gemini-cli',
        label: 'Gemini CLI (gemini)',
        binary: 'gemini',
        installDisplay: 'npm install -g @google/gemini-cli@latest',
        runInstall: () => runNpmGlobalInstall('@google/gemini-cli@latest'),
      };
    case 'copilot':
      return {
        id: 'copilot',
        label: 'GitHub Copilot CLI (copilot)',
        binary: 'copilot',
        installDisplay: 'npm install -g @github/copilot@latest',
        runInstall: () => runNpmGlobalInstall('@github/copilot@latest'),
      };
    default:
      return null;
  }
}

function runNpmGlobalInstall(pkgSpec) {
  const isWin = process.platform === 'win32';
  const npmBin = isWin
    ? locatePathMatches('npm').find((p) => /\.(cmd|exe)$/i.test(p)) || 'npm.cmd'
    : locatePathMatches('npm')[0] || 'npm';

  const invokeNpm = (extraArgs) => {
    const args = ['install', '-g', ...extraArgs, pkgSpec];
    if (isWin && /\.cmd$/i.test(npmBin)) {
      const comspec = process.env.ComSpec || 'cmd.exe';
      return spawnSync(comspec, ['/d', '/s', '/c', `""${npmBin}" ${args.join(' ')}"`], {
        windowsVerbatimArguments: true,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 300000,
      });
    }
    return spawnSync(npmBin, args, {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 300000,
    });
  };

  let res = invokeNpm([]);
  if (res.status !== 0 && !isWin && /EACCES|permission denied/i.test(`${res.stderr || ''}${res.stdout || ''}`)) {
    const userPrefix = path.join(os.homedir(), '.local');
    fs.mkdirSync(path.join(userPrefix, 'bin'), { recursive: true });
    console.log(`  [npm] Global prefix requires root; falling back to user prefix ${userPrefix}`);
    res = invokeNpm(['--prefix', userPrefix]);
  }
  if (res.stdout && res.stdout.trim()) {
    console.log(
      res.stdout
        .trim()
        .split(/\r?\n/)
        .slice(-6)
        .map((l) => `    ${l}`)
        .join('\n'),
    );
  }
  if (res.status !== 0 && res.stderr && res.stderr.trim()) {
    console.error(
      res.stderr
        .trim()
        .split(/\r?\n/)
        .slice(-8)
        .map((l) => `    ${l}`)
        .join('\n'),
    );
  }
  return res;
}

function probeCliBinary(agentId) {
  const spec = getCliInstallerSpec(agentId);
  if (!spec) return { supported: false, installed: false, binary: null, path: null, version: null };

  const candidates = getCliCandidates(agentId);
  for (const candidate of candidates) {
    const probe = execBinaryProbe(candidate, ['--version'], agentId);
    if (probe.ok) {
      return {
        supported: true,
        installed: true,
        binary: spec.binary,
        label: spec.label,
        path: candidate,
        version: probe.version,
        installCommand: spec.installDisplay,
      };
    }
  }
  return {
    supported: true,
    installed: false,
    binary: spec.binary,
    label: spec.label,
    path: null,
    version: null,
    installCommand: spec.installDisplay,
  };
}

function printCliStatus(targetIds) {
  const cliIds = (targetIds.length > 0 ? targetIds : CLI_AGENT_IDS).filter((id) =>
    CLI_AGENT_IDS.includes(id),
  );
  console.log('\n=== [cli-status] Installed AI CLI Binaries ===');
  for (const id of cliIds) {
    const info = probeCliBinary(id);
    const pad = ' '.repeat(Math.max(1, 15 - id.length));
    if (info.installed) {
      console.log(`  [installed] ${id}${pad}${info.version} (${info.path})`);
    } else {
      console.log(`  [missing]   ${id}${pad}install via: ${info.installCommand}`);
    }
  }
}

function executeCliInstallPlan(targetIds, opts) {
  const cliIds = targetIds.filter((id) => CLI_AGENT_IDS.includes(id));
  if (cliIds.length === 0) return;

  const modeLabel = opts.apply ? 'APPLY' : 'DRY-RUN';
  console.log(`\n=== [cli-installers] (${modeLabel}${opts.upgradeCli ? ', upgrade=true' : ''}) ===`);

  const failures = [];
  for (const id of cliIds) {
    const spec = getCliInstallerSpec(id);
    const before = probeCliBinary(id);

    if (before.installed && !opts.upgradeCli) {
      console.log(`  [ok] ${spec.label} already installed: ${before.version} (${before.path})`);
      continue;
    }

    if (!opts.apply) {
      if (before.installed && opts.upgradeCli) {
        const upCmd = spec.selfUpdateArgs
          ? `"${before.path}" ${spec.selfUpdateArgs.join(' ')}`
          : spec.installDisplay;
        console.log(`  [preview] Upgrade ${spec.label} (current: ${before.version}) -> ${upCmd}`);
      } else {
        console.log(`  [preview] Install ${spec.label} -> ${spec.installDisplay}`);
      }
      continue;
    }

    console.log(
      `  [${before.installed ? 'upgrading' : 'installing'}] ${spec.label} ...`,
    );
    let res;
    if (before.installed && opts.upgradeCli && spec.selfUpdateArgs) {
      const selfRes = execBinaryProbe(before.path, spec.selfUpdateArgs);
      res = selfRes.ok ? { status: 0 } : spec.runInstall();
    } else {
      res = spec.runInstall();
    }

    const after = probeCliBinary(id);
    if (res?.status === 0 && after.installed) {
      console.log(`  [installed] ${spec.label} -> ${after.version} (${after.path})`);
    } else if (after.installed) {
      console.log(`  [installed] ${spec.label} -> ${after.version} (${after.path})`);
    } else {
      console.error(`  [failed] ${spec.label} did not verify after install (${spec.installDisplay})`);
      failures.push(id);
    }
  }

  if (failures.length > 0) {
    console.warn(
      `  Warning: ${failures.length} CLI binary install(s) failed (${failures.join(', ')}); continuing with Brain config setup.`,
    );
  }
}

function runHarvesterSchedulerAction(opts) {
  const modeLabel = opts.schedulerStatus ? 'STATUS' : opts.apply ? 'APPLY' : 'DRY-RUN';
  console.log(`\n=== [harvester-scheduler] (${modeLabel}) ===`);

  const args = [HARVESTER_PATH, '--url', opts.baseUrl];
  if (opts.schedulerStatus) {
    args.push('--scheduler-status');
  } else if (opts.installScheduler) {
    args.push('--install-scheduler', '--interval-minutes', String(opts.intervalMinutes));
    if (!opts.apply) args.push('--dry-run');
  } else if (opts.uninstallScheduler) {
    args.push('--uninstall-scheduler');
    if (!opts.apply) args.push('--dry-run');
  }

  const childEnv = { ...process.env };
  if (opts.apiKey) {
    childEnv.BRAIN_API_KEY = opts.apiKey;
  }

  const res = spawnSync(process.execPath, args, {
    env: childEnv,
    encoding: 'utf8',
  });
  if (res.stdout && res.stdout.trim()) {
    console.log(
      res.stdout
        .trim()
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n'),
    );
  }
  if (res.status !== 0) {
    const errText = (res.stderr || res.stdout || 'Harvester scheduler command failed').trim();
    console.error(`  Error: ${errText}`);
    process.exit(res.status || 1);
  }
}

function main() {
  let opts;
  try {
    opts = parseCli(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    console.error('Run with --help for usage.');
    process.exit(1);
  }

  const hasSchedulerFlag =
    opts.installScheduler || opts.uninstallScheduler || opts.schedulerStatus;

  if (opts.help || (!opts.agent && !hasSchedulerFlag && !opts.cliStatus)) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }

  if (opts.agent === 'list') {
    printAgentList();
    process.exit(0);
  }

  const targetIds = !opts.agent
    ? []
    : opts.agent === 'all'
      ? AGENTS_META.map((a) => a.id)
      : opts.agent === 'clis'
        ? [...CLI_AGENT_IDS]
        : opts.agentList || [opts.agent];

  for (const id of targetIds) {
    if (!AGENTS_META.some((a) => a.id === id)) {
      console.error(`Error: Unknown agent "${id}".`);
      printAgentList();
      process.exit(1);
    }
  }

  if (opts.cliStatus) {
    printCliStatus(targetIds);
    if (!opts.agent && !hasSchedulerFlag && !opts.installCli) {
      process.exit(0);
    }
  }

  if (opts.refresh) {
    console.log('Refreshing installed Brain instructions and hook scripts. Connection settings and registrations stay unchanged.');
  } else if (targetIds.length > 0 || (hasSchedulerFlag && !opts.schedulerStatus)) {
    console.log(
      `Brain Connector | Mode: ${opts.apply ? 'APPLY (writing files)' : 'DRY-RUN (no files modified)'} | URL: ${opts.mcpUrl}`,
    );
  }

  if (opts.installCli) {
    executeCliInstallPlan(targetIds, opts);
  }

  for (const id of targetIds) {
    const { actions, notes } = buildAgentPlan(id, opts);
    if (opts.refresh && actions.length === 0) continue;
    executePlan(id, actions, notes, opts);
  }

  if (hasSchedulerFlag) {
    runHarvesterSchedulerAction(opts);
  }

  if ((!opts.schedulerStatus && !opts.cliStatus) || targetIds.length > 0) {
    if (!opts.apply) {
      console.log('\nDry-run complete. Re-run with --apply to write local agent configs safely.');
    } else {
      console.log('\nConfiguration applied successfully.');
    }
  }
}

main();
