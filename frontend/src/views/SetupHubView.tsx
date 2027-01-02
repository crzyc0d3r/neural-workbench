/// <reference types="vite/client" />
import agentInstructions from '../../../integrations/agent-instructions.md?raw';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Globe,
  Download,
  Laptop,
  Key,
  Plus,
  Trash2,
  Terminal,
  FileCode2,
  BookOpen,
  ShieldCheck,
  AlertTriangle,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatRelativeTime } from '../lib/agents';
import type { AgentSetupConfig, ApiKeyDto, SetupConfigsResponse } from '../types/api';
import { AgentBadge } from '../components/AgentBadge';
import { CopyButton } from '../components/CopyButton';

export interface SetupHubViewProps {
  defaultPublicUrl?: string;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
}

interface AgentTabDef {
  id: string;
  badgeAgent: string;
  label: string;
  category: 'local' | 'remote';
  configFile: string;
  instructionsLabel: string;
}

const REFRESH_PREVIEW = 'node scripts/brain-connect.mjs --refresh --dry-run';

const AGENT_TABS: AgentTabDef[] = [
  {
    id: 'antigravity',
    badgeAgent: 'antigravity',
    label: 'Antigravity & agy CLI',
    category: 'local',
    configFile: '~/.gemini/config/mcp_config.json',
    instructionsLabel: 'Antigravity Skill / Always-On Rule',
  },
  {
    id: 'claude-code',
    badgeAgent: 'claude-code',
    label: 'Claude Code',
    category: 'local',
    configFile: '~/.claude.json',
    instructionsLabel: 'CLAUDE.md / Skill Instructions',
  },
  {
    id: 'claude-desktop',
    badgeAgent: 'claude-desktop',
    label: 'Claude Desktop',
    category: 'local',
    configFile: 'claude_desktop_config.json',
    instructionsLabel: 'Project Instructions',
  },
  {
    id: 'chatgpt',
    badgeAgent: 'chatgpt',
    label: 'ChatGPT',
    category: 'remote',
    configFile: 'Remote MCP Connector (OAuth 2.1)',
    instructionsLabel: 'ChatGPT Custom Instructions',
  },
  {
    id: 'grok',
    badgeAgent: 'grok',
    label: 'Grok CLI & Web',
    category: 'remote',
    configFile: '~/.grok/config.toml & Remote MCP (OAuth 2.1)',
    instructionsLabel: 'Grok Skill / Custom Instructions',
  },
  {
    id: 'cursor',
    badgeAgent: 'cursor',
    label: 'Cursor & CLI',
    category: 'local',
    configFile: '~/.cursor/mcp.json',
    instructionsLabel: '.cursor/rules/brain-memory.mdc',
  },
  {
    id: 'opencode',
    badgeAgent: 'opencode',
    label: 'OpenCode CLI',
    category: 'local',
    configFile: '~/.config/opencode/opencode.json',
    instructionsLabel: '~/.config/opencode/AGENTS.md',
  },
  {
    id: 'windsurf',
    badgeAgent: 'windsurf',
    label: 'Windsurf',
    category: 'local',
    configFile: '~/.codeium/windsurf/mcp_config.json',
    instructionsLabel: 'Windsurf Global Rules',
  },
  {
    id: 'codex',
    badgeAgent: 'codex',
    label: 'Codex CLI',
    category: 'local',
    configFile: '~/.codex/config.toml',
    instructionsLabel: 'AGENTS.md',
  },
  {
    id: 'gemini-cli',
    badgeAgent: 'gemini-cli',
    label: 'Gemini CLI',
    category: 'local',
    configFile: '~/.gemini/settings.json',
    instructionsLabel: 'GEMINI.md',
  },
  {
    id: 'copilot',
    badgeAgent: 'copilot',
    label: 'Copilot CLI',
    category: 'local',
    configFile: '~/.copilot/mcp-config.json',
    instructionsLabel: 'copilot-instructions.md / Skill',
  },
  {
    id: 'cline',
    badgeAgent: 'Cline',
    label: 'Cline',
    category: 'local',
    configFile: '~/.cline/data/settings/cline_mcp_settings.json',
    instructionsLabel: 'Cline rules',
  },
  {
    id: 'continue',
    badgeAgent: 'Continue',
    label: 'Continue',
    category: 'local',
    configFile: '~/.continue/config.json',
    instructionsLabel: 'Continue skill instructions',
  },
  {
    id: 'custom',
    badgeAgent: 'MCP',
    label: 'Other MCP client',
    category: 'local',
    configFile: 'Streamable HTTP example',
    instructionsLabel: 'Client instructions',
  },
];

function isLocalUrl(url?: string | null): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return url.includes('localhost') || url.includes('127.0.0.1');
  }
}

function deriveLocalUrl(defaultPublicUrl?: string): string {
  const cleanDefault = defaultPublicUrl?.trim().replace(/\/+$/, '');
  if (cleanDefault && isLocalUrl(cleanDefault)) {
    return cleanDefault;
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    const origin = window.location.origin.replace(/\/+$/, '');
    if (isLocalUrl(origin)) {
      return origin;
    }
  }
  return 'http://localhost:8787';
}

// Match the backend's URL checks before requesting templates or generating
// offline snippets. Never interpolate credentials or raw form input into a CLI.
function setupUrl(raw: string, remote: boolean): string {
  try {
    const url = new URL(raw);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      (remote && url.protocol !== 'https:') ||
      url.username || url.password || url.search || url.hash ||
      /[^a-z0-9:/.[\]~_-]/i.test(url.href)
    ) return '';
    return url.href.replace(/\/+$/, '').replace(/\/mcp$/, '');
  } catch {
    return '';
  }
}

function buildDefaultConfig(tab: AgentTabDef, baseUrl: string, customId: string) {
  const url = `${baseUrl}/mcp`;
  const remoteBase = baseUrl.startsWith('https://') && !isLocalUrl(baseUrl)
    ? baseUrl
    : 'https://brain.yourdomain.com';
  const remoteUrl = `${remoteBase}/mcp`;
  const custom = tab.id === 'custom';
  const web = tab.id === 'chatgpt';
  const agentId = custom ? customId : tab.id;
  const instructions = agentInstructions.trim().replaceAll(
    '{{agent_id}}',
    agentId ? JSON.stringify(agentId) : 'your stable client ID',
  );
  const headers = { Authorization: 'Bearer ${BRAIN_API_KEY}' };
  const stdio = {
    command: 'node',
    args: ['/ABSOLUTE/PATH/TO/brain/scripts/brain-mcp-stdio.mjs'],
    env: { BRAIN_URL: baseUrl, BRAIN_API_KEY: 'YOUR_API_KEY' },
  };
  const pretty = (value: unknown) => JSON.stringify(value, null, 2);
  const server = (brain: unknown) => pretty({ mcpServers: { brain } });
  const oauthInfo = tab.category === 'remote'
    ? `${remoteBase}/.well-known/oauth-authorization-server`
    : undefined;
  const cliCommand = custom ? '' :
    `node scripts/brain-connect.mjs --agent ${tab.id} --url "${web ? remoteBase : baseUrl}" --dry-run`;

  function snippet() {
    switch (tab.id) {
      case 'chatgpt':
        return `Connector URL: ${remoteUrl}\nOAuth Discovery: ${oauthInfo}\nAuth: OAuth 2.1 (PKCE S256)`;
      case 'grok':
        return `[mcp_servers.brain]\nurl = "${url}"\nheaders = { "Authorization" = "Bearer YOUR_API_KEY" }\n\n# Web connector\n# MCP URL: ${remoteUrl}\n# OAuth Discovery: ${oauthInfo}`;
      case 'codex':
        return `[mcp_servers.brain]\nurl = "${url}"\nbearer_token_env_var = "BRAIN_API_KEY"`;
      case 'claude-desktop':
        return server(stdio);
      case 'cline':
        return server({ ...stdio, disabled: false });
      case 'continue':
        return pretty({ experimental: { modelContextProtocolServers: [
          { transport: { type: 'stdio', ...stdio } },
        ] } });
      case 'gemini-cli':
        return server({ httpUrl: url, headers });
      case 'antigravity':
      case 'windsurf':
        return server({ serverUrl: url, headers });
      case 'cursor':
        return server({ url, headers });
      case 'opencode':
        return pretty({
          $schema: 'https://opencode.ai/config.json',
          mcp: { servers: { brain: { type: 'remote', url, headers } } },
        });
      case 'copilot':
        return server({ type: 'http', url, tools: ['*'], headers });
      default:
        return server({ type: 'http', url, headers });
    }
  }
  return { configSnippet: snippet(), cliCommand, instructions, oauthInfo, endpoint: web ? remoteUrl : url };
}

export function SetupHubView({ defaultPublicUrl, onNotify }: SetupHubViewProps) {
  const [urlMode, setUrlMode] = useState<'local' | 'remote'>('local');
  const [remoteUrl, setRemoteUrl] = useState(() =>
    defaultPublicUrl && !isLocalUrl(defaultPublicUrl)
      ? defaultPublicUrl
      : 'https://brain.yourdomain.com',
  );
  const apiKeysRef = useRef<HTMLElement>(null);
  const remoteEditedRef = useRef(false);
  const [activeAgentId, setActiveAgentId] = useState<string>('antigravity');

  const [customId, setCustomId] = useState('');
  const [serverConfigs, setServerConfigs] = useState<SetupConfigsResponse | null>(null);
  const [loadingConfigs, setLoadingConfigs] = useState(false);
  const [configRefreshTick, setConfigRefreshTick] = useState(0);

  // API Keys Manager
  const [keys, setKeys] = useState<ApiKeyDto[]>([]);
  const [keysLoading, setKeysLoading] = useState(true);
  const [newKeyName, setNewKeyName] = useState('');
  const [creatingKey, setCreatingKey] = useState(false);
  const [newlyCreatedSecret, setNewlyCreatedSecret] = useState<string | null>(null);

  useEffect(() => {
    if (defaultPublicUrl && !isLocalUrl(defaultPublicUrl) && !remoteEditedRef.current) {
      setRemoteUrl(defaultPublicUrl.trim().replace(/\/+$/, ''));
    }
  }, [defaultPublicUrl]);

  const localUrl = useMemo(() => deriveLocalUrl(defaultPublicUrl), [defaultPublicUrl]);
  const activeUrl = setupUrl(urlMode === 'local' ? localUrl : remoteUrl, urlMode === 'remote');

  useEffect(() => {
    if (!activeUrl) {
      setLoadingConfigs(false);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoadingConfigs(true);
      try {
        const res = await api.getSetupConfigs(activeUrl, controller.signal);
        if (!controller.signal.aborted) {
          setServerConfigs(res);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      } finally {
        if (!controller.signal.aborted) {
          setLoadingConfigs(false);
        }
      }
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeUrl, configRefreshTick]);

  const fetchKeys = async () => {
    setKeysLoading(true);
    try {
      const list = await api.listApiKeys();
      setKeys(list);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load API keys');
    } finally {
      setKeysLoading(false);
    }
  };

  useEffect(() => {
    void fetchKeys();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleCreateKey = async (e: FormEvent) => {
    e.preventDefault();
    const label = newKeyName.trim() || `agent-key-${new Date().toISOString().slice(0, 10)}`;
    setCreatingKey(true);
    try {
      const res = await api.createApiKey(label, ['mcp', 'api']);
      const secret = res.api_key || res.plaintext_key || '';
      if (secret) {
        setNewlyCreatedSecret(secret);
      }
      setNewKeyName('');
      onNotify('success', `Created API key "${label}". Copy it now — it will only be shown once.`);
      await fetchKeys();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to create API key');
    } finally {
      setCreatingKey(false);
    }
  };

  const handleRevokeKey = async (id: string, name: string) => {
    if (!window.confirm(`Revoke “${name}”? Clients using this key will lose access.`)) return;
    try {
      await api.revokeApiKey(id);
      setNewlyCreatedSecret(null);
      onNotify('info', `Revoked API key "${name}".`);
      await fetchKeys();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to revoke key');
    }
  };

  const activeTab = AGENT_TABS.find((t) => t.id === activeAgentId) || AGENT_TABS[0];

  const resolvedAgentContent = useMemo(() => {
    const fallback = buildDefaultConfig(activeTab, activeUrl, customId);
    let remoteCfg: AgentSetupConfig | undefined;

    if (serverConfigs?.base_url === activeUrl && serverConfigs.agents) {
      if (Array.isArray(serverConfigs.agents)) {
        remoteCfg = serverConfigs.agents.find(
          (a) =>
            a.id?.toLowerCase() === activeTab.id ||
            a.name?.toLowerCase() === activeTab.label.toLowerCase(),
        );
      } else {
        remoteCfg =
          serverConfigs.agents[activeTab.id] ||
          serverConfigs.agents[activeTab.id.replace('-', '_')];
      }
    }

    // Keep copyable instructions current even when connected to an older server.
    const current = remoteCfg?.instructions?.includes('expected_snapshot_id') && remoteCfg.instructions.includes('brain://guide');
    return {
      ...fallback,
      configSnippet: (current && remoteCfg?.config_snippet) || fallback.configSnippet,
      cliCommand: (current && remoteCfg?.cli_command?.endsWith('--dry-run') && remoteCfg.cli_command) || fallback.cliCommand,
      instructions: (current && remoteCfg?.instructions) || fallback.instructions,
      oauthInfo: (current && remoteCfg?.oauth_info) || fallback.oauthInfo,
      configFile: remoteCfg?.config_filename || activeTab.configFile,
    };
  }, [activeTab, activeUrl, customId, serverConfigs]);

  return (
    <div className="flex flex-col h-full overflow-hidden ui-canvas">
      <header className="page-heading">
        <div>
          <h1 className="text-sm font-semibold text-[var(--text-primary)]">Agent setup</h1>
          <p className="text-xs text-[var(--text-muted)]">
            Connect a client to shared memory and synced projects with 14 MCP tools.
          </p>
        </div>

        {/* Local vs Remote URL Toggle */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] p-0.5">
            <button
              type="button"
              onClick={() => setUrlMode('local')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-all cursor-pointer ${
                urlMode === 'local'
                  ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Laptop className="h-3.5 w-3.5" />
              <span>Local</span>
            </button>
            <button
              type="button"
              onClick={() => setUrlMode('remote')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-all cursor-pointer ${
                urlMode === 'remote'
                  ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              <span>Remote HTTPS</span>
            </button>
          </div>

          {urlMode === 'remote' ? (
            <input
              type="url"
              aria-label="Remote HTTPS server URL"
              value={remoteUrl}
              onChange={(e) => {
                remoteEditedRef.current = true;
                setRemoteUrl(e.target.value);
              }}
              placeholder="https://brain.yourdomain.com"
              className="ui-input !w-60 !py-1.5 !text-xs font-mono"
            />
          ) : (
            <span className="text-xs font-mono text-[var(--accent)] bg-[var(--accent-soft)] border border-[var(--accent-border)] px-3 py-1.5 rounded-lg">
              {activeUrl}/mcp
            </span>
          )}
          <button
            type="button"
            className="ui-btn-secondary !text-xs"
            onClick={() => apiKeysRef.current?.scrollIntoView({ block: 'start' })}
          >
            <Key className="h-3.5 w-3.5" />
            API keys
          </button>
        </div>
      </header>

      <div className="page-body flex-1 overflow-y-auto space-y-6">
        <div className="space-y-5">
          <section className="ui-card px-5 py-4 space-y-3 text-xs text-[var(--text-secondary)] [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">Refresh installed agents</h2>
                <p>Extract the ZIP on each machine. Preview updates to skills, rules and hooks with Node.js 22 or later.</p>
              </div>
              <a className="ui-btn-primary !text-xs" href="/brain-agents.zip" download="brain-agents.zip">
                <Download className="h-3.5 w-3.5" />
                Download brain-agents.zip
              </a>
            </div>
            <div className="ui-subtle flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <code className="text-[var(--text-primary)]">{REFRESH_PREVIEW}</code>
              <CopyButton text={REFRESH_PREVIEW} label="Copy preview" size="xs" />
            </div>
            <p className="leading-relaxed">
              After review, replace <code>--dry-run</code> with <code>--apply</code>. Connections stay unchanged.
              For Windows and Ubuntu 24.04 on WSL, preview with <code>.\scripts\refresh-brain-windows.ps1</code> in PowerShell.
            </p>
          </section>

          <section className="ui-card overflow-hidden">
            <div className="flex flex-wrap items-center gap-1.5 px-4 py-3 border-b ui-divider bg-[var(--bg-subtle)]/65">
              {AGENT_TABS.map((tab) => {
                const active = tab.id === activeAgentId;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setActiveAgentId(tab.id)}
                    className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs font-medium transition-all shrink-0 cursor-pointer ${
                      active
                        ? 'bg-[var(--bg-surface)] border-[var(--accent-border)] text-[var(--accent)] font-semibold shadow-xs'
                        : 'bg-transparent border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface)]/60'
                    }`}
                  >
                    <span>{tab.label}</span>
                    {tab.category === 'remote' && (
                      <span className="text-[9.5px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent)] font-semibold">
                        OAuth
                      </span>
                    )}
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => setConfigRefreshTick((n) => n + 1)}
                className="ml-auto ui-btn-ghost !p-1.5 shrink-0"
                title="Refresh server config templates"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingConfigs ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <div className="p-5 sm:p-6 space-y-5 [overflow-wrap:anywhere]" key={activeTab.id}>
              {activeTab.id === 'custom' && (
                <label className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
                  <span>Agent ID</span>
                  <input
                    className="ui-input !w-48 !py-1.5 !text-xs font-mono"
                    placeholder="e.g. editor-assistant"
                    value={customId}
                    maxLength={48}
                    onChange={(e) => setCustomId(e.target.value.toLowerCase().replace(/[^a-z0-9_.-]/g, ''))}
                  />
                  Use the same ID for future handoffs. Adapt the example to your client’s MCP settings.
                </label>
              )}
              {!activeUrl ? (
                <p role="alert" className="text-xs text-[var(--danger)]">
                  Enter a valid HTTPS server URL without credentials, query parameters or fragments.
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <AgentBadge agent={activeTab.badgeAgent} size="md" />
                      <code className="text-xs text-[var(--accent)] font-mono font-medium">
                        {resolvedAgentContent.endpoint}
                      </code>
                      <CopyButton text={resolvedAgentContent.endpoint} label="Copy endpoint" size="xs" />
                    </div>
                    {activeTab.category === 'remote' && (
                      <span className="inline-flex items-center gap-1.5 text-xs text-[var(--accent)]">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        OAuth 2.1 · PKCE S256
                      </span>
                    )}
                  </div>

                  {resolvedAgentContent.oauthInfo && (
                    <p className="ui-subtle px-4 py-3 text-xs text-[var(--text-secondary)] leading-relaxed">
                      For a web connector, choose Remote HTTPS and enter your secured Brain URL.
                      OAuth discovery uses <code>{resolvedAgentContent.oauthInfo}</code>.
                    </p>
                  )}

                  {resolvedAgentContent.cliCommand && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                          <Terminal className="h-4 w-4 text-[var(--accent)]" />
                          Preview setup
                        </h2>
                        <CopyButton text={resolvedAgentContent.cliCommand} label="Copy Command" size="xs" />
                      </div>
                      <pre className="ui-subtle px-4 py-3 text-xs font-mono text-[var(--text-primary)] overflow-x-auto">
                        {resolvedAgentContent.cliCommand}
                      </pre>
                      <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                        Run from the extracted folder or Neural Workbench checkout.{' '}
                        {activeTab.id === 'chatgpt'
                          ? 'This prints the web connector instructions.'
                          : <>Review the proposed client settings, skills and supported hooks. Replace <code>--dry-run</code> with <code>--apply</code> to install the reviewed changes.</>}
                      </p>
                    </div>
                  )}

                  <div className="space-y-2">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <h2 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                        <FileCode2 className="h-4 w-4 text-[var(--accent)]" />
                        Manual configuration
                        <code className="text-xs font-normal text-[var(--text-secondary)]">
                          {resolvedAgentContent.configFile}
                        </code>
                      </h2>
                      <CopyButton text={resolvedAgentContent.configSnippet} label="Copy Config" size="xs" />
                    </div>
                    <pre className="ui-subtle p-4 text-xs font-mono text-[var(--text-primary)] overflow-x-auto leading-relaxed">
                      {resolvedAgentContent.configSnippet}
                    </pre>
                    {activeTab.id !== 'chatgpt' && (
                      <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                        {resolvedAgentContent.configSnippet.includes('/ABSOLUTE/PATH') &&
                          'Replace the bridge path with its absolute path. '}
                        For secured access, set <code>BRAIN_API_KEY</code> in the client environment or replace the placeholder in private settings.
                        Keep credentials out of instructions, shell history and source control.
                      </p>
                    )}
                  </div>
                </>
              )}

              <div className="space-y-2">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <h2 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                    <BookOpen className="h-4 w-4 text-[var(--accent)]" />
                    {activeTab.instructionsLabel}
                  </h2>
                  <CopyButton
                    text={resolvedAgentContent.instructions}
                    label="Copy Instructions"
                    variant="primary"
                    size="xs"
                  />
                </div>
                <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                  Paste these instructions if you configure the client manually. Reload the client and check
                  that <code>tools/list</code> exposes 14 tools. Clients with resource support can read
                  {' '}<code>brain://guide</code>. Use <code>brain-code</code> for a read-only graph walkthrough.
                </p>
                <pre className="ui-subtle p-4 text-xs font-mono text-[var(--text-secondary)] whitespace-pre-wrap leading-relaxed max-h-72 overflow-y-auto">
                  {resolvedAgentContent.instructions}
                </pre>
              </div>
            </div>
          </section>

          {/* Inline API Key Manager */}
          <section ref={apiKeysRef} className="ui-card p-5 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="h-9 w-9 rounded-lg bg-amber-500/12 border border-amber-500/25 flex items-center justify-center">
                  <Key className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    API keys
                  </h2>
                  <p className="text-xs text-[var(--text-muted)]">
                    Issue per-agent Bearer tokens for MCP and REST authentication
                  </p>
                </div>
              </div>

              <form onSubmit={handleCreateKey} className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={newKeyName}
                  onChange={(e) => setNewKeyName(e.target.value)}
                  placeholder="Key label (e.g. cursor-laptop)"
                  className="ui-input !w-48 sm:!w-56 !py-1.5 !text-xs"
                />
                <button type="submit" disabled={creatingKey} className="ui-btn-primary !py-1.5">
                  {creatingKey ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                  <span>Create Key</span>
                </button>
              </form>
            </div>

            {newlyCreatedSecret && (
              <div className="rounded-xl bg-[var(--warning-soft)] border border-[var(--warning-border)] p-4 space-y-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--warning)]">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>Copy your new API key now — it will not be shown again!</span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 ui-card px-3 py-2">
                  <code className="text-xs font-mono text-[var(--text-primary)] break-all">
                    {newlyCreatedSecret}
                  </code>
                  <CopyButton
                    text={newlyCreatedSecret}
                    label="Copy Key"
                    variant="primary"
                    size="xs"
                  />
                </div>
                <p className="text-[11px] text-[var(--text-secondary)]">
                  Commands and instructions always use placeholders. Store this key privately in your client.
                </p>
                <button type="button" className="ui-btn-secondary !text-xs" onClick={() => setNewlyCreatedSecret(null)}>
                  Hide key
                </button>
              </div>
            )}

            {keysLoading ? (
              <div className="text-xs text-[var(--text-muted)] py-2 flex items-center gap-2">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                <span>Loading API keys...</span>
              </div>
            ) : keys.length === 0 ? (
              <div className="text-xs text-[var(--text-secondary)] ui-subtle px-4 py-3">
                No API keys created yet. In{' '}
                <code className="font-mono font-medium text-[var(--text-primary)]">local_open</code>{' '}
                mode keys are optional. Create one before enabling{' '}
                <code className="font-mono font-medium text-[var(--text-primary)]">secured</code>{' '}
                mode.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b ui-divider ui-section-title">
                      <th className="pb-2.5 font-semibold">Name</th>
                      <th className="pb-2.5 font-semibold">Prefix</th>
                      <th className="pb-2.5 font-semibold">Scopes</th>
                      <th className="pb-2.5 font-semibold">Created</th>
                      <th className="pb-2.5 font-semibold">Last Used</th>
                      <th className="pb-2.5 font-semibold text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {keys.map((k) => {
                      const revoked = Boolean(k.revoked_at);
                      return (
                        <tr key={k.id} className={revoked ? 'opacity-45' : ''}>
                          <td className="py-2.5 font-medium text-[var(--text-primary)]">
                            {k.name}
                          </td>
                          <td className="py-2.5 font-mono text-[var(--accent)]">
                            {k.key_prefix}…
                          </td>
                          <td className="py-2.5">
                            <div className="flex items-center gap-1">
                              {(k.scopes || ['mcp', 'api']).map((s) => (
                                <span key={s} className="ui-badge !text-[10.5px] font-mono">
                                  {s}
                                </span>
                              ))}
                            </div>
                          </td>
                          <td className="py-2.5 text-[var(--text-muted)]">
                            {formatRelativeTime(k.created_at)}
                          </td>
                          <td className="py-2.5 text-[var(--text-muted)]">
                            {k.last_used_at ? formatRelativeTime(k.last_used_at) : 'Never'}
                          </td>
                          <td className="py-2.5 text-right">
                            {revoked ? (
                              <span className="text-[11px] text-[var(--danger)] font-medium">
                                Revoked
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void handleRevokeKey(k.id, k.name)}
                                className="ui-btn-danger !py-1 !px-2.5 !text-xs"
                              >
                                <Trash2 className="h-3 w-3" />
                                <span>Revoke</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
