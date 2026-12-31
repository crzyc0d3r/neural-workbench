import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Globe,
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

function substituteApiKeyInConfig(snippet: string, secret: string): string {
  if (!secret) return snippet;
  return snippet
    .replaceAll('${BRAIN_API_KEY}', secret)
    .replaceAll('YOUR_API_KEY', secret)
    .replaceAll('<YOUR_BRAIN_API_KEY>', secret);
}

function substituteApiKeyInCli(cmd: string, secret: string, isRemoteCategory: boolean): string {
  if (!secret || isRemoteCategory) return cmd;
  let updated = cmd
    .replaceAll('${BRAIN_API_KEY}', secret)
    .replaceAll('YOUR_API_KEY', secret)
    .replaceAll('<YOUR_BRAIN_API_KEY>', secret);
  if (!updated.includes('--api-key')) {
    if (updated.includes('--apply')) {
      updated = updated.replace('--apply', `--api-key "${secret}" --apply`);
    } else {
      updated = `${updated} --api-key "${secret}"`;
    }
  }
  return updated;
}

function buildDefaultConfig(
  tab: AgentTabDef,
  baseUrl: string,
  apiKey: string,
): {
  configSnippet: string;
  cliCommand: string;
  instructions: string;
  oauthInfo?: string;
} {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const mcpUrl = `${cleanUrl}/mcp`;
  const keyPlaceholder = apiKey || '<YOUR_BRAIN_API_KEY>';
  const isRemote = !isLocalUrl(cleanUrl);

  const baseInstructions = `# Brain Cross-Agent Memory Protocol (${tab.label})

You are connected to the user's shared Brain MCP memory server. You MUST run this 3-phase loop on substantive tasks:

1. **Before Answering (Recall / Resume)**:
   - When continuing a topic, thread, or switching from another AI agent (ChatGPT, Claude, Grok, Antigravity, Cursor, Windsurf, Codex, Gemini), call \`memory_resume\` first.
   - For general questions about prior decisions, architecture, or dates, call \`memory_recall\` first. Never claim you lack prior context without querying Brain.

2. **Respond Using Retrieved Context**:
   - Follow the thread's \`current_goal\`, \`key_decisions\`, \`open_next_steps\`, recent turns, and graph relations seamlessly.

3. **After Answering (Persist Turn)**:
   - Call \`memory_store_turn\` with:
     - \`source_agent\`: "${tab.id}"
     - \`date\`: today's YYYY-MM-DD
     - \`topic\`: concise slug
     - \`thread_id\`: active thread UUID (if continuing)
     - \`user_message\`, \`assistant_message\`
     - updated \`handoff\` (\`current_goal\`, \`key_decisions\`, \`open_next_steps\`, \`summary\`)
     - extracted \`entities\` and \`relations\`.

4. **Privacy Escape Hatch ("Off the Record")**:
   - If the user says "off the record", "[private]", or "don't store this", either SKIP \`memory_store_turn\` completely (if asked not to store) or pass \`is_private: true\` (if asked to keep private) and confirm clearly in your reply.`;

  const isWebAgent = tab.category === 'remote';
  const cliCommand = isWebAgent
    ? `./scripts/connect-agent.sh --agent ${tab.id} --url "${cleanUrl}"`
    : `./scripts/connect-agent.sh --agent ${tab.id} --url "${cleanUrl}"${
        apiKey ? ` --api-key "${apiKey}"` : ''
      } --apply`;

  if (tab.id === 'chatgpt' || tab.id === 'grok') {
    const remoteExample = isRemote ? cleanUrl : 'https://brain.yourdomain.com';
    return {
      configSnippet: JSON.stringify(
        {
          connector_name: 'Brain Neural Memory',
          mcp_server_url: `${remoteExample}/mcp`,
          authentication: 'OAuth 2.1 (Dynamic Client Registration + PKCE S256)',
          oauth_protected_resource: `${remoteExample}/.well-known/oauth-protected-resource`,
          oauth_authorization_server: `${remoteExample}/.well-known/oauth-authorization-server`,
          bearer_fallback_header: `Authorization: Bearer ${keyPlaceholder}`,
        },
        null,
        2,
      ),
      oauthInfo: `Expose Brain over HTTPS (via Caddy or Cloudflare Tunnel), set PUBLIC_URL=${remoteExample} and AUTH_MODE=secured, then paste ${remoteExample}/mcp into ${tab.label}'s MCP Connector settings. ${tab.label} will auto-discover OAuth 2.1 DCR + PKCE endpoints and prompt for your admin passcode.`,
      cliCommand,
      instructions: baseInstructions,
    };
  }

  if (tab.id === 'codex') {
    const toml = `[mcp_servers.brain]
url = "${mcpUrl}"
bearer_token_env_var = "BRAIN_API_KEY"

# Or via stdio bridge:
# [mcp_servers.brain_stdio]
# command = "node"
# args = ["/ABSOLUTE/PATH/TO/brain/scripts/brain-mcp-stdio.mjs"]
# env = { BRAIN_URL = "${cleanUrl}", BRAIN_API_KEY = "${keyPlaceholder}" }`;
    return {
      configSnippet: toml,
      cliCommand,
      instructions: baseInstructions,
    };
  }

  if (tab.id === 'claude-desktop') {
    const snippet = JSON.stringify(
      {
        mcpServers: {
          brain: {
            command: 'node',
            args: ['/ABSOLUTE/PATH/TO/brain/scripts/brain-mcp-stdio.mjs'],
            env: {
              BRAIN_URL: cleanUrl,
              BRAIN_API_KEY: keyPlaceholder,
            },
          },
        },
      },
      null,
      2,
    );
    return {
      configSnippet: snippet,
      cliCommand,
      instructions: baseInstructions,
    };
  }

  if (tab.id === 'gemini-cli') {
    const snippet = JSON.stringify(
      {
        mcpServers: {
          brain: {
            httpUrl: mcpUrl,
            headers: {
              Authorization: `Bearer ${keyPlaceholder}`,
            },
          },
        },
      },
      null,
      2,
    );
    return {
      configSnippet: snippet,
      cliCommand,
      instructions: baseInstructions,
    };
  }

  if (tab.id === 'antigravity' || tab.id === 'windsurf') {
    const snippet = JSON.stringify(
      {
        mcpServers: {
          brain: {
            serverUrl: mcpUrl,
            headers: {
              Authorization: `Bearer ${keyPlaceholder}`,
            },
          },
        },
      },
      null,
      2,
    );
    return {
      configSnippet: snippet,
      cliCommand,
      instructions: baseInstructions,
    };
  }

  if (tab.id === 'cursor') {
    const snippet = JSON.stringify(
      {
        mcpServers: {
          brain: {
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${keyPlaceholder}`,
            },
          },
        },
      },
      null,
      2,
    );
    return {
      configSnippet: snippet,
      cliCommand,
      instructions: baseInstructions,
    };
  }

  const snippet = JSON.stringify(
    {
      mcpServers: {
        brain: {
          type: 'http',
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${keyPlaceholder}`,
          },
        },
      },
    },
    null,
    2,
  );

  return {
    configSnippet: snippet,
    cliCommand,
    instructions: baseInstructions,
  };
}

export function SetupHubView({ defaultPublicUrl, onNotify }: SetupHubViewProps) {
  const [urlMode, setUrlMode] = useState<'local' | 'remote'>('local');
  const [remoteUrl, setRemoteUrl] = useState(() =>
    defaultPublicUrl && !isLocalUrl(defaultPublicUrl)
      ? defaultPublicUrl
      : 'https://brain.yourdomain.com',
  );
  const remoteEditedRef = useRef(false);
  const [activeAgentId, setActiveAgentId] = useState<string>('antigravity');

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
  const activeUrl =
    urlMode === 'local' ? localUrl : remoteUrl.trim() || 'https://brain.yourdomain.com';

  useEffect(() => {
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
    try {
      await api.revokeApiKey(id);
      onNotify('info', `Revoked API key "${name}".`);
      await fetchKeys();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to revoke key');
    }
  };

  const activeTab = AGENT_TABS.find((t) => t.id === activeAgentId) || AGENT_TABS[0];

  const resolvedAgentContent = useMemo(() => {
    const secret = newlyCreatedSecret || '';
    const fallback = buildDefaultConfig(activeTab, activeUrl, secret);
    let remoteCfg: AgentSetupConfig | undefined;

    if (serverConfigs?.agents) {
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

    const rawConfigSnippet = remoteCfg?.config_snippet || fallback.configSnippet;
    const rawCliCommand = remoteCfg?.cli_command || fallback.cliCommand;

    return {
      configSnippet: substituteApiKeyInConfig(rawConfigSnippet, secret),
      cliCommand: substituteApiKeyInCli(rawCliCommand, secret, activeTab.category === 'remote'),
      instructions: remoteCfg?.instructions || fallback.instructions,
      oauthInfo: remoteCfg?.oauth_info || fallback.oauthInfo,
      configFile: remoteCfg?.config_filename || activeTab.configFile,
    };
  }, [activeTab, activeUrl, newlyCreatedSecret, serverConfigs]);

  return (
    <div className="flex flex-col h-full overflow-hidden ui-canvas">
      <header className="shrink-0 border-b ui-divider bg-[var(--bg-surface)] px-4 lg:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="pl-9 lg:pl-0">
          <h1 className="text-sm font-semibold text-[var(--text-primary)]">Agent Setup Hub</h1>
          <p className="text-xs text-[var(--text-muted)]">
            Connect all 9 AI agents to your shared Brain MCP server with one-click configs & keys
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
              {localUrl}/mcp
            </span>
          )}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">
        <div className="max-w-6xl mx-auto space-y-6">
          {/* Inline API Key Manager */}
          <section className="ui-card p-5 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="h-9 w-9 rounded-lg bg-amber-500/12 border border-amber-500/25 flex items-center justify-center">
                  <Key className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Bearer API Key Manager
                  </h2>
                  <p className="text-xs text-[var(--text-muted)]">
                    Issue per-agent Bearer tokens for MCP and REST authentication
                  </p>
                </div>
              </div>

              <form onSubmit={handleCreateKey} className="flex items-center gap-2">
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
                  The config snippets and CLI commands below automatically preview with this key
                  while this banner is open.
                </p>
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
                mode keys are optional; create one before enabling{' '}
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

          {/* 9-Agent Tabs */}
          <section className="ui-card overflow-hidden">
            <div className="flex items-center gap-1.5 overflow-x-auto px-4 py-2.5 border-b ui-divider bg-[var(--bg-subtle)]/65">
              {AGENT_TABS.map((tab) => {
                const active = tab.id === activeAgentId;
                return (
                  <button
                    key={tab.id}
                    type="button"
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

            <div className="p-5 sm:p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <AgentBadge agent={activeTab.badgeAgent} size="md" />
                  <span className="text-xs text-[var(--text-secondary)]">
                    Endpoint:{' '}
                    <code className="text-[var(--accent)] font-mono font-medium">
                      {activeUrl.replace(/\/+$/, '')}/mcp
                    </code>
                  </span>
                </div>
                {activeTab.category === 'remote' && (
                  <span className="inline-flex items-center gap-1.5 text-xs text-[var(--accent)] bg-[var(--accent-soft)] border border-[var(--accent-border)] px-2.5 py-1 rounded-lg font-medium">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    <span>OAuth 2.1 DCR + PKCE S256 Ready</span>
                  </span>
                )}
              </div>

              {resolvedAgentContent.oauthInfo && (
                <div className="rounded-xl bg-[var(--accent-soft)] border border-[var(--accent-border)] px-4 py-3 text-xs text-[var(--text-primary)] leading-relaxed">
                  {resolvedAgentContent.oauthInfo}
                </div>
              )}

              {/* 1. One-Command CLI Installer */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                    <Terminal className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    <span>One-Command CLI Installer</span>
                  </div>
                  <CopyButton
                    text={resolvedAgentContent.cliCommand}
                    label="Copy Command"
                    size="xs"
                  />
                </div>
                <pre className="ui-subtle px-4 py-3 text-xs font-mono text-emerald-700 dark:text-emerald-300 overflow-x-auto">
                  {resolvedAgentContent.cliCommand}
                </pre>
              </div>

              {/* 2. MCP Config / Connector JSON or TOML */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                    <FileCode2 className="h-4 w-4 text-[var(--accent)]" />
                    <span>MCP Config — </span>
                    <code className="text-xs font-mono text-[var(--accent)]">
                      {resolvedAgentContent.configFile}
                    </code>
                  </div>
                  <CopyButton
                    text={resolvedAgentContent.configSnippet}
                    label="Copy Config"
                    variant="primary"
                    size="xs"
                  />
                </div>
                <pre className="ui-subtle p-4 text-xs font-mono text-[var(--text-primary)] overflow-x-auto leading-relaxed">
                  {resolvedAgentContent.configSnippet}
                </pre>
              </div>

              {/* 3. Mandatory Cross-Agent Memory Loop Instructions */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                    <BookOpen className="h-4 w-4 text-violet-600 dark:text-violet-400" />
                    <span>{activeTab.instructionsLabel}</span>
                  </div>
                  <CopyButton
                    text={resolvedAgentContent.instructions}
                    label="Copy Instructions"
                    size="xs"
                  />
                </div>
                <pre className="ui-subtle p-4 text-xs font-mono text-[var(--text-secondary)] whitespace-pre-wrap leading-relaxed max-h-72 overflow-y-auto">
                  {resolvedAgentContent.instructions}
                </pre>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
