#!/usr/bin/env node
/**
 * Brain Universal Cross-Agent Connector & Installer
 *
 * Safely configures local AI agents (Antigravity, Claude Code, Claude Desktop,
 * Cursor, Windsurf, OpenAI Codex CLI, Gemini CLI) and prints remote HTTPS +
 * OAuth 2.1 / Custom Instructions setup for web agents (ChatGPT, Grok).
 *
 * Safe by default: runs in --dry-run mode unless --apply is explicitly passed.
 * When --apply modifies an existing file, a timestamped .bak backup is created.
 *
 * Zero external npm dependencies (Node 22 ESM).
 */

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

const DEFAULT_URL = 'http://127.0.0.1:8787';
const MD_START = '<!-- BRAIN-MEMORY:START -->';
const MD_END = '<!-- BRAIN-MEMORY:END -->';
const TOML_START = '# >>> BRAIN MCP START >>>';
const TOML_END = '# <<< BRAIN MCP END <<<';

const AGENT_ALIASES = {
  gemini: 'gemini-cli',
  'openai-codex': 'codex',
  'codex-cli': 'codex',
  claude: 'claude-code',
  agy: 'antigravity',
};

const AGENTS_META = [
  {
    id: 'antigravity',
    name: 'Antigravity',
    type: 'local',
    defaultTransport: 'http',
    summary: 'MCP config (~/.gemini/config/mcp_config.json) + Skill + Always-On Rule',
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    type: 'local',
    defaultTransport: 'http',
    summary: 'MCP config (~/.claude.json) + Skill + CLAUDE.md + UserPromptSubmit/Stop Hooks',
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
    name: 'Grok',
    type: 'web',
    defaultTransport: 'http',
    summary: 'Remote HTTPS MCP Connector / xAI API MCP Tool + Custom Instructions',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    type: 'local',
    defaultTransport: 'http',
    summary: 'MCP config (~/.cursor/mcp.json) + alwaysApply rule (~/.cursor/rules/brain-memory.mdc)',
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    type: 'local',
    defaultTransport: 'http',
    summary: 'MCP config (~/.codeium/windsurf/mcp_config.json) + Global Rules',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    type: 'local',
    defaultTransport: 'http',
    summary: 'MCP config (~/.codex/config.toml) + Global AGENTS.md',
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    type: 'local',
    defaultTransport: 'http',
    summary: 'MCP config (~/.gemini/settings.json) + Global GEMINI.md',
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

function parseCli(argv) {
  const opts = {
    agent: null,
    url: process.env.BRAIN_URL || DEFAULT_URL,
    apiKey: process.env.BRAIN_API_KEY || '',
    transport: null, // 'http' | 'stdio' | null (use agent default)
    apply: false,
    dryRun: true,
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

  if (opts.transport && opts.transport !== 'http' && opts.transport !== 'stdio') {
    throw new Error(`Invalid --transport "${opts.transport}". Must be "http" or "stdio".`);
  }

  const { baseUrl, mcpUrl } = normalizeUrls(opts.url);
  opts.baseUrl = baseUrl;
  opts.mcpUrl = mcpUrl;

  if (opts.agent) {
    const lower = opts.agent.toLowerCase();
    opts.agent = AGENT_ALIASES[lower] || lower;
  }

  return opts;
}

function printHelp() {
  console.log(`Brain Universal Cross-Agent Connector

Usage:
  ./scripts/connect-agent.sh --agent <name|list|all> [options]
  node scripts/brain-connect.mjs --agent <name|list|all> [options]

Options:
  -a, --agent <name>       Target agent (${AGENTS_META.map((a) => a.id).join(', ')}, list, all)
  -u, --url <url>          Brain server URL (default: $BRAIN_URL or ${DEFAULT_URL})
  -k, --api-key <key>      Optional Bearer API key (default: $BRAIN_API_KEY)
  -t, --transport <mode>   Transport: "http" (Streamable HTTP) or "stdio" (Node bridge)
      --dry-run            Preview exact actions without modifying any files (DEFAULT)
      --apply              Write/merge configuration files safely (creates .bak backups)
  -h, --help               Show this help message

Examples:
  ./scripts/connect-agent.sh --agent list
  ./scripts/connect-agent.sh --agent antigravity --dry-run
  ./scripts/connect-agent.sh --agent claude-code --apply
  ./scripts/connect-agent.sh --agent claude-desktop --url http://127.0.0.1:8787 --apply
  ./scripts/connect-agent.sh --agent chatgpt --url https://brain.yourdomain.com
  ./scripts/connect-agent.sh --agent all --dry-run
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

function getClaudeDesktopConfigPath() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Claude', 'claude_desktop_config.json');
  }
  return path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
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
    fs.chmodSync(backupPath, 0o600);
  }
  return backupPath;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: {} };
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim();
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
  const wrapped = `${startMarker}\n${blockBody.trim()}\n${endMarker}\n`;
  if (!existingContent || !existingContent.trim()) {
    return wrapped;
  }
  const startIdx = existingContent.indexOf(startMarker);
  const endIdx = existingContent.indexOf(endMarker);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existingContent.slice(0, startIdx);
    const after = existingContent.slice(endIdx + endMarker.length).replace(/^\r?\n/, '');
    return `${before}${wrapped}${after}`;
  }
  const sep = existingContent.endsWith('\n') ? '\n' : '\n\n';
  return `${existingContent}${sep}${wrapped}`;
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
    if (!opts.apply) {
      console.log(`  [preview] ${action.kind} -> ${action.target} (${exists ? 'update + .bak backup' : 'create'})`);
      if (action.preview) {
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
    fs.writeFileSync(action.target, action.content, 'utf8');
    if (action.executable) {
      fs.chmodSync(action.target, 0o755);
    } else if (hasSecret) {
      fs.chmodSync(action.target, 0o600);
    }
    console.log(
      `  [written] ${action.kind} -> ${action.target}${hasSecret && !action.executable ? ' (mode 0600)' : ''}${bak ? ` (backup: ${bak})` : ''}`,
    );
  }

  for (const note of notes) {
    console.log(`\n${note}`);
  }
}

function buildJsonMergeAction(target, mutator, label, containsSecret = false) {
  const { data } = readJsonSafe(target);
  const next = structuredClone(data);
  mutator(next);
  const content = `${JSON.stringify(next, null, 2)}\n`;
  return {
    kind: label,
    target,
    content,
    preview: content,
    backup: true,
    containsSecret,
  };
}

function buildMarkdownMergeAction(target, integrationRelPath, label) {
  const snippet = readIntegrationFile(integrationRelPath);
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  const content = mergeFencedBlock(existing, snippet, MD_START, MD_END);
  return {
    kind: label,
    target,
    content,
    preview: `${MD_START}\n${snippet.trim().split('\n').slice(0, 8).join('\n')}\n...\n${MD_END}`,
    backup: true,
  };
}

function buildCopyFileAction(target, integrationRelPath, label, executable = false) {
  const content = readIntegrationFile(integrationRelPath);
  return {
    kind: label,
    target,
    content,
    preview: content,
    executable,
    backup: true,
  };
}

function buildAgentPlan(agentId, opts) {
  const home = os.homedir();
  const meta = AGENTS_META.find((a) => a.id === agentId);
  const transport = opts.transport || meta.defaultTransport;
  const actions = [];
  const notes = [];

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
          path.join(home, '.gemini', 'config', 'rules', 'brain-memory.md'),
          'antigravity/always-on-rule.md',
          'Install Always-On Rule',
        ),
      );
      notes.push(
        `  Next: Reload Antigravity (or inspect Additional Options (...) -> MCP Servers) to see the 7 Brain tools.`,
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

      const hookPromptPath = path.join(home, '.claude', 'hooks', 'brain', 'user-prompt-submit.sh');
      const hookStopPath = path.join(home, '.claude', 'hooks', 'brain', 'stop-reminder.sh');
      actions.push(
        buildCopyFileAction(
          hookPromptPath,
          'claude-code/hooks/user-prompt-submit.sh',
          'Install UserPromptSubmit hook',
          true,
        ),
      );
      actions.push(
        buildCopyFileAction(
          hookStopPath,
          'claude-code/hooks/stop-reminder.sh',
          'Install Stop reminder hook',
          true,
        ),
      );

      const settingsTarget = path.join(home, '.claude', 'settings.json');
      actions.push(
        buildJsonMergeAction(
          settingsTarget,
          (cfg) => {
            cfg.hooks = cfg.hooks || {};
            const ensureHook = (eventName, commandPath) => {
              cfg.hooks[eventName] = Array.isArray(cfg.hooks[eventName])
                ? cfg.hooks[eventName]
                : [];
              const already = cfg.hooks[eventName].some(
                (entry) =>
                  Array.isArray(entry?.hooks) &&
                  entry.hooks.some((h) => h?.command === commandPath),
              );
              if (!already) {
                cfg.hooks[eventName].push({
                  hooks: [{ type: 'command', command: commandPath }],
                });
              }
            };
            ensureHook('UserPromptSubmit', hookPromptPath);
            ensureHook('Stop', hookStopPath);
          },
          'Register Claude Code hooks',
        ),
      );
      notes.push(
        `  Next: Run 'claude mcp list' to verify 'brain' is connected with all 7 memory tools.`,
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
      notes.push(
        `  Next: Open Windsurf Cascade -> MCP icon -> Refresh to load Brain tools.`,
      );
      break;
    }

    case 'codex': {
      const tomlTarget = path.join(home, '.codex', 'config.toml');
      const existingToml = fs.existsSync(tomlTarget) ? fs.readFileSync(tomlTarget, 'utf8') : '';
      let tomlBlock;
      const tomlHasSecret = transport === 'stdio' && Boolean(opts.apiKey);
      if (transport === 'stdio') {
        tomlBlock = [
          '[mcp_servers.brain]',
          'command = "node"',
          `args = [${JSON.stringify(STDIO_BRIDGE_PATH)}]`,
          '',
          '[mcp_servers.brain.env]',
          `BRAIN_URL = ${JSON.stringify(opts.baseUrl)}`,
          ...(opts.apiKey ? [`BRAIN_API_KEY = ${JSON.stringify(opts.apiKey)}`] : []),
        ].join('\n');
      } else {
        tomlBlock = [
          '[mcp_servers.brain]',
          `url = ${JSON.stringify(opts.mcpUrl)}`,
          ...(opts.apiKey ? ['bearer_token_env_var = "BRAIN_API_KEY"'] : []),
        ].join('\n');
      }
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
      actions.push(
        buildJsonMergeAction(
          settingsTarget,
          (cfg) => {
            cfg.mcpServers = cfg.mcpServers || {};
            cfg.mcpServers.brain = serverCfg;
          },
          `Merge Gemini CLI MCP server (${transport})`,
          Boolean(opts.apiKey),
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
      const remoteUrl = opts.baseUrl.startsWith('https://')
        ? opts.mcpUrl
        : 'https://brain.yourdomain.com/mcp';
      const customInstructions = readIntegrationFile('grok/custom-instructions.md');
      notes.push(
        [
          '  Grok is a cloud web/API agent (no local files modified).',
          '',
          '  1. Expose Brain over HTTPS with AUTH_MODE=secured:',
          '     - Cloudflare Tunnel: docker compose --profile tunnel up -d --build',
          '     - Caddy Auto-TLS:    docker compose --profile caddy up -d --build',
          '',
          '  2. Connect Grok MCP Connector or xAI Responses API MCP tool:',
          `     - MCP Server URL: ${remoteUrl}`,
          '     - Auth: OAuth 2.1 or Bearer API key (create in Brain Web UI -> Agent Setup Hub)',
          '',
          '  3. Full guide: integrations/grok/mcp-connector-guide.md',
          '',
          '  4. Paste Custom Instructions:',
          customInstructions.trim(),
        ].join('\n'),
      );
      break;
    }

    default:
      throw new Error(`Unsupported agent: "${agentId}". Run with --agent list.`);
  }

  return { actions, notes };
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

  if (opts.help || !opts.agent) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }

  if (opts.agent === 'list') {
    printAgentList();
    process.exit(0);
  }

  const targetIds =
    opts.agent === 'all' ? AGENTS_META.map((a) => a.id) : [opts.agent];

  for (const id of targetIds) {
    if (!AGENTS_META.some((a) => a.id === id)) {
      console.error(`Error: Unknown agent "${id}".`);
      printAgentList();
      process.exit(1);
    }
  }

  console.log(
    `Brain Connector | Mode: ${opts.apply ? 'APPLY (writing files)' : 'DRY-RUN (no files modified)'} | URL: ${opts.mcpUrl}`,
  );

  for (const id of targetIds) {
    const { actions, notes } = buildAgentPlan(id, opts);
    executePlan(id, actions, notes, opts);
  }

  if (!opts.apply) {
    console.log('\nDry-run complete. Re-run with --apply to write local agent configs safely.');
  } else {
    console.log('\nConfiguration applied successfully.');
  }
}

main();
