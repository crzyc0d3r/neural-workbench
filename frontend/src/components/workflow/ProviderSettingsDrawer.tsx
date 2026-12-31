import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  Cloud,
  Cpu,
  Database,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  Star,
  Terminal,
  Trash2,
  Wifi,
  WifiOff,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { api } from '../../lib/api';
import type {
  WorkflowDbConnectionDto,
  WorkflowModelProviderDto,
  WorkflowProvidersCatalogResponse,
} from '../../types/api';

export type ProviderDrawerTab = 'cloud' | 'local' | 'db';

export interface ProviderSettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  catalog: WorkflowProvidersCatalogResponse | null;
  dbConnections: WorkflowDbConnectionDto[];
  loading?: boolean;
  onRefresh: () => Promise<void> | void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  initialTab?: ProviderDrawerTab;
}

interface ProviderKindMeta {
  id: string;
  label: string;
  baseUrl: string;
  needsKey: boolean;
  modelHint: string;
}

export const CLOUD_PROVIDER_KINDS: ProviderKindMeta[] = [
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', needsKey: true, modelHint: 'gpt-4o-mini' },
  { id: 'anthropic', label: 'Anthropic', baseUrl: 'https://api.anthropic.com', needsKey: true, modelHint: 'claude-sonnet-4-5' },
  { id: 'gemini', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com', needsKey: true, modelHint: 'gemini-2.5-flash' },
  { id: 'xai', label: 'xAI / Grok', baseUrl: 'https://api.x.ai/v1', needsKey: true, modelHint: 'grok-4' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true, modelHint: 'openrouter/auto' },
  { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true, modelHint: 'llama-3.3-70b-versatile' },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', needsKey: true, modelHint: 'deepseek-chat' },
  { id: 'ollama', label: 'Ollama Remote', baseUrl: 'http://127.0.0.1:11434', needsKey: false, modelHint: 'llama3.2' },
  { id: 'vllm', label: 'vLLM', baseUrl: 'http://127.0.0.1:8000/v1', needsKey: false, modelHint: 'served-model-name' },
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', needsKey: false, modelHint: 'local-model' },
  { id: 'llamacpp', label: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1', needsKey: false, modelHint: 'default' },
  { id: 'openai_compatible', label: 'Custom OpenAI-Compatible URL', baseUrl: '', needsKey: false, modelHint: 'model-id' },
];

export function providerKindLabel(kind: string): string {
  if (kind === 'cli') return 'Agent CLI';
  return CLOUD_PROVIDER_KINDS.find((k) => k.id === kind)?.label || kind;
}

const KNOWN_CLIS = ['claude', 'codex', 'gemini', 'ollama', 'agy', 'aider'];

interface ProviderFormState {
  id: string | null;
  name: string;
  provider_kind: string;
  base_url: string;
  api_key: string;
  default_model: string;
  models: string[];
  is_default: boolean;
  enabled: boolean;
}

const emptyProviderForm = (kind = 'openai'): ProviderFormState => {
  const meta = CLOUD_PROVIDER_KINDS.find((k) => k.id === kind) || CLOUD_PROVIDER_KINDS[0];
  return {
    id: null,
    name: meta.label,
    provider_kind: meta.id,
    base_url: meta.baseUrl,
    api_key: '',
    default_model: '',
    models: [],
    is_default: false,
    enabled: true,
  };
};

interface CliFormState {
  id: string | null;
  name: string;
  cli_command: string;
  cli_args: string;
  default_model: string;
}

const emptyCliForm = (): CliFormState => ({ id: null, name: '', cli_command: '', cli_args: '', default_model: '' });

interface DbFormState {
  id: string | null;
  name: string;
  db_kind: 'postgres' | 'sqlite';
  connection_uri: string;
  read_only: boolean;
}

const emptyDbForm = (): DbFormState => ({
  id: null,
  name: '',
  db_kind: 'postgres',
  connection_uri: '',
  read_only: true,
});

function errMsg(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function parseArgs(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // fall through to whitespace split
    }
  }
  return trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((s) => s.replace(/^["']|["']$/g, '')) || [];
}

export function ProviderSettingsDrawer({
  open,
  onClose,
  catalog,
  dbConnections,
  loading = false,
  onRefresh,
  onNotify,
  initialTab = 'cloud',
}: ProviderSettingsDrawerProps) {
  const [tab, setTab] = useState<ProviderDrawerTab>(initialTab);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const providers = catalog?.providers || [];
  const cloudProviders = providers.filter((p) => p.provider_kind !== 'cli');
  const cliProfiles = providers.filter((p) => p.provider_kind === 'cli');
  const localServers = catalog?.local_servers || [];
  const detectedClis = catalog?.detected_clis || [];
  const installedCliCount = detectedClis.filter((c) => c.installed).length;
  const reachableLocal = localServers.filter((s) => s.reachable);
  const localModelCount = reachableLocal.reduce((acc, s) => acc + (s.models?.length || 0), 0);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  if (!open) return null;

  const tabs: { id: ProviderDrawerTab; label: string; icon: typeof Cloud; count: number }[] = [
    { id: 'cloud', label: 'Cloud & Custom Models', icon: Cloud, count: cloudProviders.length },
    { id: 'local', label: 'Local Models & CLIs', icon: Cpu, count: installedCliCount + localModelCount },
    { id: 'db', label: 'Databases', icon: Database, count: dbConnections.length + 1 },
  ];

  return (
    <div className="fixed inset-0 z-[70] flex justify-end" role="dialog" aria-modal="true" aria-label="Models, CLIs & Databases">
      <div className="absolute inset-0 bg-slate-950/35 dark:bg-black/60 backdrop-blur-[1px]" onClick={onClose} />
      <div className="relative h-full w-full sm:w-[600px] lg:w-[680px] max-w-full flex flex-col bg-[var(--bg-surface)] border-l border-[var(--border-subtle)] shadow-[var(--shadow-float)]">
        {/* Header */}
        <div className="shrink-0 px-5 pt-4 pb-3 border-b border-[var(--border-subtle)]">
          <div className="flex items-start gap-3">
            <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent-border)]">
              <Zap className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-semibold text-[var(--text-primary)] leading-tight">
                Models, Agent CLIs &amp; Databases
              </h2>
              <p className="text-xs text-[var(--text-muted)] mt-0.5">
                Configure the executors your agent steps run on and the databases <code className="text-[11px]">db_query</code> steps can read.
              </p>
            </div>
            <button
              type="button"
              className="ui-btn-ghost !p-2"
              onClick={() => void handleRefresh()}
              disabled={refreshing || loading}
              title="Re-probe local servers & CLIs"
            >
              <RefreshCw className={`h-4 w-4 ${refreshing || loading ? 'animate-spin' : ''}`} />
            </button>
            <button type="button" className="ui-btn-ghost !p-2" onClick={onClose} aria-label="Close drawer">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="mt-3 flex gap-1 rounded-lg bg-[var(--bg-subtle)] p-1 border border-[var(--border-subtle)]">
            {tabs.map((t) => {
              const Icon = t.icon;
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={`flex-1 min-w-0 inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon className={`h-3.5 w-3.5 shrink-0 ${active ? 'text-[var(--accent)]' : ''}`} />
                  <span className="truncate">{t.label}</span>
                  <span className="hidden sm:inline text-[10px] tabular-nums rounded-full px-1.5 bg-[var(--bg-hover)] text-[var(--text-muted)]">
                    {t.count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">
          {!catalog && loading ? (
            <div className="flex items-center justify-center gap-2 py-20 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" /> Probing providers, local servers &amp; CLIs…
            </div>
          ) : tab === 'cloud' ? (
            <CloudProvidersTab catalog={catalog} providers={cloudProviders} onRefresh={onRefresh} onNotify={onNotify} />
          ) : tab === 'local' ? (
            <LocalAndCliTab catalog={catalog} cliProfiles={cliProfiles} onRefresh={onRefresh} onNotify={onNotify} />
          ) : (
            <DatabasesTab dbConnections={dbConnections} onRefresh={onRefresh} onNotify={onNotify} />
          )}
        </div>
      </div>
    </div>
  );
}

// -----------------------------------------------------------------------------
// Tab 1: Cloud & Custom Providers
// -----------------------------------------------------------------------------

function CloudProvidersTab({
  catalog,
  providers,
  onRefresh,
  onNotify,
}: {
  catalog: WorkflowProvidersCatalogResponse | null;
  providers: WorkflowModelProviderDto[];
  onRefresh: () => Promise<void> | void;
  onNotify: ProviderSettingsDrawerProps['onNotify'];
}) {
  const [form, setForm] = useState<ProviderFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState<string | null>(null);
  const [discoverResult, setDiscoverResult] = useState<{ ok: boolean; message: string; latency_ms: number } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const envProviders = catalog?.env_providers || [];
  const editingProvider = form?.id ? providers.find((p) => p.id === form.id) : undefined;
  const kindMeta = CLOUD_PROVIDER_KINDS.find((k) => k.id === form?.provider_kind);

  const openEdit = (p: WorkflowModelProviderDto) => {
    setDiscoverResult(null);
    setForm({
      id: p.id,
      name: p.name,
      provider_kind: p.provider_kind,
      base_url: p.base_url || '',
      api_key: '',
      default_model: p.default_model || '',
      models: Array.isArray(p.models) ? p.models : [],
      is_default: p.is_default,
      enabled: p.enabled,
    });
  };

  const handleKindChange = (kind: string) => {
    if (!form) return;
    const prevMeta = CLOUD_PROVIDER_KINDS.find((k) => k.id === form.provider_kind);
    const meta = CLOUD_PROVIDER_KINDS.find((k) => k.id === kind);
    setForm({
      ...form,
      provider_kind: kind,
      name: !form.name || form.name === prevMeta?.label ? meta?.label || kind : form.name,
      base_url: !form.base_url || form.base_url === prevMeta?.baseUrl ? meta?.baseUrl || '' : form.base_url,
      models: [],
    });
    setDiscoverResult(null);
  };

  const runDiscover = async (target: { provider_id?: string; provider_kind?: string; base_url?: string; api_key?: string }, key: string) => {
    setDiscovering(key);
    try {
      const res = await api.discoverWorkflowProviderModels(target);
      return res;
    } catch (err) {
      onNotify('error', errMsg(err, 'Model discovery failed'));
      return null;
    } finally {
      setDiscovering(null);
    }
  };

  const handleDiscoverForm = async () => {
    if (!form) return;
    const payload =
      form.id && !form.api_key
        ? { provider_id: form.id, provider_kind: form.provider_kind, base_url: form.base_url || undefined }
        : {
            provider_kind: form.provider_kind,
            base_url: form.base_url || undefined,
            api_key: form.api_key || undefined,
          };
    const res = await runDiscover(payload, 'form');
    if (!res) return;
    setDiscoverResult({ ok: res.ok, message: res.message, latency_ms: res.latency_ms });
    if (res.ok) {
      setForm((f) =>
        f ? { ...f, models: res.models, default_model: f.default_model || res.models[0] || '' } : f,
      );
    }
  };

  const handleDiscoverRow = async (p: WorkflowModelProviderDto) => {
    const res = await runDiscover({ provider_id: p.id }, p.id);
    if (!res) return;
    if (res.ok) {
      onNotify('success', `${p.name}: ${res.models.length} models reachable (${res.latency_ms}ms).`);
      if (res.models.length > 0) {
        try {
          await api.updateWorkflowProvider(p.id, { models: res.models });
          await onRefresh();
        } catch {
          // non-fatal: discovery result already shown
        }
      }
    } else {
      onNotify('error', `${p.name}: ${res.message || 'Provider not reachable'}`);
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    if (!form.name.trim()) {
      onNotify('error', 'Give this provider a name.');
      return;
    }
    if (form.provider_kind === 'openai_compatible' && !form.base_url.trim()) {
      onNotify('error', 'Custom OpenAI-compatible providers need a Base URL.');
      return;
    }
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        provider_kind: form.provider_kind,
        base_url: form.base_url.trim(),
        default_model: form.default_model.trim(),
        models: form.models,
        is_default: form.is_default,
        enabled: form.enabled,
      };
      if (form.api_key.trim()) payload.api_key = form.api_key.trim();
      if (form.id) {
        await api.updateWorkflowProvider(form.id, payload);
        onNotify('success', `Updated provider "${form.name.trim()}".`);
      } else {
        await api.createWorkflowProvider(payload);
        onNotify('success', `Added provider "${form.name.trim()}".`);
      }
      setForm(null);
      await onRefresh();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to save provider'));
    } finally {
      setSaving(false);
    }
  };

  const handleSetDefault = async (p: WorkflowModelProviderDto) => {
    try {
      await api.updateWorkflowProvider(p.id, { is_default: true });
      onNotify('success', `"${p.name}" is now the default provider.`);
      await onRefresh();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to set default provider'));
    }
  };

  const handleDelete = async (p: WorkflowModelProviderDto) => {
    setDeletingId(p.id);
    try {
      await api.deleteWorkflowProvider(p.id);
      onNotify('info', `Removed provider "${p.name}".`);
      if (form?.id === p.id) setForm(null);
      await onRefresh();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to delete provider'));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {/* Env providers */}
      <section>
        <div className="flex items-center justify-between mb-2">
          <div className="ui-section-title">Server Environment Keys</div>
          <span className="text-[11px] text-[var(--text-muted)]">Auto-used when no profile matches</span>
        </div>
        {envProviders.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">No provider environment variables reported by the server.</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {envProviders.map((env) => (
              <span
                key={`${env.provider_kind}-${env.env_var}`}
                className={`ui-badge !text-[11px] ${
                  env.configured
                    ? '!bg-[var(--success-soft)] !border-[var(--success-border)] !text-[var(--success)]'
                    : ''
                }`}
                title={env.configured ? `${env.env_var} is set on the server` : `${env.env_var} not set`}
              >
                {env.configured ? <CheckCircle2 className="h-3 w-3" /> : <KeyRound className="h-3 w-3 opacity-60" />}
                <span className="font-mono text-[10.5px]">{env.env_var}</span>
                <span className="opacity-75">· {env.label || providerKindLabel(env.provider_kind)}</span>
              </span>
            ))}
          </div>
        )}
      </section>

      {/* Provider profiles */}
      <section>
        <div className="flex items-center justify-between mb-2">
          <div className="ui-section-title">Provider Profiles ({providers.length})</div>
          {!form && (
            <button
              type="button"
              className="ui-btn-primary !py-1.5 !px-2.5 !text-xs"
              onClick={() => {
                setDiscoverResult(null);
                setForm(emptyProviderForm());
              }}
            >
              <Plus className="h-3.5 w-3.5" /> Add Provider
            </button>
          )}
        </div>

        {form && (
          <form onSubmit={handleSave} className="ui-subtle p-4 mb-3 flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                {form.id ? `Edit ${editingProvider?.name || 'Provider'}` : 'New Provider Profile'}
              </div>
              <button type="button" className="ui-btn-ghost !p-1" onClick={() => setForm(null)}>
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="ui-label">Provider</label>
                <select className="ui-select" value={form.provider_kind} onChange={(e) => handleKindChange(e.target.value)}>
                  {CLOUD_PROVIDER_KINDS.map((k) => (
                    <option key={k.id} value={k.id}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="ui-label">Profile Name</label>
                <input className="ui-input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div className="sm:col-span-2">
                <label className="ui-label">
                  Base URL {kindMeta?.id !== 'openai_compatible' && <span className="text-[var(--text-muted)] font-normal">(optional override)</span>}
                </label>
                <input
                  className="ui-input font-mono !text-[12.5px]"
                  value={form.base_url}
                  placeholder={kindMeta?.baseUrl || 'https://my-gateway.example.com/v1'}
                  onChange={(e) => setForm({ ...form, base_url: e.target.value })}
                />
              </div>
              <div className="sm:col-span-2">
                <label className="ui-label flex items-center gap-2">
                  API Key
                  {editingProvider?.has_api_key && (
                    <span className="ui-badge !text-[10px] !py-0 !bg-[var(--success-soft)] !border-[var(--success-border)] !text-[var(--success)]">
                      <ShieldCheck className="h-3 w-3" /> Configured (***)
                    </span>
                  )}
                  {!kindMeta?.needsKey && <span className="text-[var(--text-muted)] font-normal">(usually not required)</span>}
                </label>
                <input
                  type="password"
                  autoComplete="new-password"
                  className="ui-input font-mono !text-[12.5px]"
                  value={form.api_key}
                  placeholder={editingProvider?.has_api_key ? 'Leave blank to keep the saved key' : 'sk-…'}
                  onChange={(e) => setForm({ ...form, api_key: e.target.value })}
                />
              </div>
              <div className="sm:col-span-2">
                <label className="ui-label">Default Model</label>
                <div className="flex gap-2">
                  <input
                    className="ui-input font-mono !text-[12.5px]"
                    list="provider-form-models"
                    value={form.default_model}
                    placeholder={kindMeta?.modelHint || 'model-id'}
                    onChange={(e) => setForm({ ...form, default_model: e.target.value })}
                  />
                  <datalist id="provider-form-models">
                    {form.models.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                  <button
                    type="button"
                    className="ui-btn-secondary shrink-0 !text-xs"
                    onClick={() => void handleDiscoverForm()}
                    disabled={discovering === 'form'}
                  >
                    {discovering === 'form' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
                    Discover &amp; Test Models
                  </button>
                </div>
                {discoverResult && (
                  <div
                    className={`mt-2 rounded-md border px-2.5 py-1.5 text-[11.5px] ${
                      discoverResult.ok
                        ? 'bg-[var(--success-soft)] border-[var(--success-border)] text-[var(--success)]'
                        : 'bg-[var(--danger-soft)] border-[var(--danger-border)] text-[var(--danger)]'
                    }`}
                  >
                    {discoverResult.ok
                      ? `Connected in ${discoverResult.latency_ms}ms — ${form.models.length} models discovered.`
                      : discoverResult.message || 'Provider did not respond.'}
                  </div>
                )}
                {form.models.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1 max-h-28 overflow-y-auto">
                    {form.models.slice(0, 60).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setForm({ ...form, default_model: m })}
                        className={`rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] ${
                          form.default_model === m
                            ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)]'
                            : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                        }`}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--text-secondary)]">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  className="accent-[var(--accent)]"
                  checked={form.is_default}
                  onChange={(e) => setForm({ ...form, is_default: e.target.checked })}
                />
                Set as default provider
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  className="accent-[var(--accent)]"
                  checked={form.enabled}
                  onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                />
                Enabled
              </label>
              <div className="ml-auto flex gap-2">
                <button type="button" className="ui-btn-ghost" onClick={() => setForm(null)}>
                  Cancel
                </button>
                <button type="submit" className="ui-btn-primary" disabled={saving}>
                  {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {form.id ? 'Save Changes' : 'Add Provider'}
                </button>
              </div>
            </div>
          </form>
        )}

        {providers.length === 0 && !form ? (
          <div className="ui-subtle p-5 text-center">
            <Cloud className="h-5 w-5 mx-auto text-[var(--text-muted)]" />
            <p className="mt-2 text-xs text-[var(--text-secondary)]">
              No provider profiles yet. Add OpenAI, Anthropic, Gemini, Grok, OpenRouter, Groq, DeepSeek or any
              OpenAI-compatible endpoint — or rely on server env keys and local models.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {providers.map((p) => (
              <div key={p.id} className="ui-card p-3 flex flex-col gap-2">
                <div className="flex items-start gap-2.5">
                  <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-secondary)]">
                    <Cloud className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[13px] font-semibold text-[var(--text-primary)]">{p.name}</span>
                      <span className="ui-badge !text-[10px] !py-0">{providerKindLabel(p.provider_kind)}</span>
                      {p.is_default && (
                        <span className="ui-badge !text-[10px] !py-0 !bg-[var(--accent-soft)] !border-[var(--accent-border)] !text-[var(--accent)]">
                          <Star className="h-2.5 w-2.5" /> Default
                        </span>
                      )}
                      {p.has_api_key && (
                        <span className="ui-badge !text-[10px] !py-0 !bg-[var(--success-soft)] !border-[var(--success-border)] !text-[var(--success)]">
                          <ShieldCheck className="h-2.5 w-2.5" /> Configured (***)
                        </span>
                      )}
                      {!p.enabled && <span className="ui-badge !text-[10px] !py-0">Disabled</span>}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--text-muted)] truncate font-mono">
                      {p.base_url || CLOUD_PROVIDER_KINDS.find((k) => k.id === p.provider_kind)?.baseUrl || 'default endpoint'}
                      {p.default_model && <> · {p.default_model}</>}
                    </div>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      className="ui-btn-ghost !p-1.5"
                      title="Discover & test models"
                      onClick={() => void handleDiscoverRow(p)}
                      disabled={discovering === p.id}
                    >
                      {discovering === p.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
                    </button>
                    {!p.is_default && (
                      <button type="button" className="ui-btn-ghost !p-1.5" title="Set as default" onClick={() => void handleSetDefault(p)}>
                        <Star className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button type="button" className="ui-btn-ghost !p-1.5" title="Edit" onClick={() => openEdit(p)}>
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="ui-btn-ghost !p-1.5 hover:!text-[var(--danger)]"
                      title="Delete"
                      onClick={() => void handleDelete(p)}
                      disabled={deletingId === p.id}
                    >
                      {deletingId === p.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
                {Array.isArray(p.models) && p.models.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {p.models.slice(0, 8).map((m) => (
                      <span key={m} className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {m}
                      </span>
                    ))}
                    {p.models.length > 8 && (
                      <span className="text-[10.5px] text-[var(--text-muted)] self-center">+{p.models.length - 8} more</span>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

// -----------------------------------------------------------------------------
// Tab 2: Local Model Servers & Installed Agent CLIs
// -----------------------------------------------------------------------------

function LocalAndCliTab({
  catalog,
  cliProfiles,
  onRefresh,
  onNotify,
}: {
  catalog: WorkflowProvidersCatalogResponse | null;
  cliProfiles: WorkflowModelProviderDto[];
  onRefresh: () => Promise<void> | void;
  onNotify: ProviderSettingsDrawerProps['onNotify'];
}) {
  const [cliForm, setCliForm] = useState<CliFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const localServers = catalog?.local_servers || [];

  const detected = useMemo(() => {
    const list = [...(catalog?.detected_clis || [])];
    // Always show the well-known CLIs, even when the server didn't report them.
    for (const name of KNOWN_CLIS) {
      if (!list.some((c) => c.name === name)) list.push({ name, installed: false, binary_path: null });
    }
    return list.sort((a, b) => Number(b.installed) - Number(a.installed) || a.name.localeCompare(b.name));
  }, [catalog?.detected_clis]);

  const handleSaveCli = async (e: FormEvent) => {
    e.preventDefault();
    if (!cliForm) return;
    if (!cliForm.name.trim() || !cliForm.cli_command.trim()) {
      onNotify('error', 'A CLI profile needs a name and a command.');
      return;
    }
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        name: cliForm.name.trim(),
        provider_kind: 'cli',
        cli_command: cliForm.cli_command.trim(),
        cli_args: parseArgs(cliForm.cli_args),
        default_model: cliForm.default_model.trim(),
        enabled: true,
      };
      if (cliForm.id) await api.updateWorkflowProvider(cliForm.id, payload);
      else await api.createWorkflowProvider(payload);
      onNotify('success', `Saved CLI profile "${cliForm.name.trim()}".`);
      setCliForm(null);
      await onRefresh();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to save CLI profile'));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteCli = async (p: WorkflowModelProviderDto) => {
    setDeletingId(p.id);
    try {
      await api.deleteWorkflowProvider(p.id);
      onNotify('info', `Removed CLI profile "${p.name}".`);
      await onRefresh();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to delete CLI profile'));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <section>
        <div className="flex items-center justify-between mb-2">
          <div className="ui-section-title">Local Model Servers</div>
          <span className="text-[11px] text-[var(--text-muted)]">Auto-probed on 127.0.0.1 &amp; host.docker.internal</span>
        </div>
        {localServers.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">No local model server probe results yet — click refresh.</p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {localServers.map((s) => {
              const label = s.name || s.label || s.kind;
              return (
                <div key={`${s.kind}-${s.base_url}`} className={`ui-card p-3 ${s.reachable ? '' : 'opacity-80'}`}>
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex h-7 w-7 items-center justify-center rounded-md border ${
                        s.reachable
                          ? 'bg-[var(--success-soft)] border-[var(--success-border)] text-[var(--success)]'
                          : 'bg-[var(--bg-subtle)] border-[var(--border-subtle)] text-[var(--text-muted)]'
                      }`}
                    >
                      {s.reachable ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-semibold text-[var(--text-primary)] leading-tight">{label}</div>
                      <div className="text-[10.5px] font-mono text-[var(--text-muted)] truncate">{s.base_url}</div>
                    </div>
                    <span
                      className={`ui-badge !text-[10px] !py-0 ${
                        s.reachable ? '!bg-[var(--success-soft)] !border-[var(--success-border)] !text-[var(--success)]' : ''
                      }`}
                    >
                      {s.reachable ? `Reachable${s.latency_ms != null ? ` · ${s.latency_ms}ms` : ''}` : 'Offline'}
                    </span>
                  </div>
                  {s.reachable && s.models.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {s.models.slice(0, 10).map((m) => (
                        <span key={m} className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                          {m}
                        </span>
                      ))}
                      {s.models.length > 10 && <span className="text-[10.5px] text-[var(--text-muted)]">+{s.models.length - 10}</span>}
                    </div>
                  ) : (
                    <p className="mt-2 text-[11px] text-[var(--text-muted)] line-clamp-2">
                      {s.reachable ? 'Reachable, but no models are loaded.' : s.error || 'Not running on this host.'}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section>
        <div className="flex items-center justify-between mb-2">
          <div className="ui-section-title">Installed Agent CLIs</div>
          <span className="text-[11px] text-[var(--text-muted)]">
            {detected.filter((c) => c.installed).length} of {detected.length} on PATH
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {detected.map((c) => (
            <div key={c.name} className="ui-card p-3 flex items-start gap-2.5">
              <span
                className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border ${
                  c.installed
                    ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)]'
                    : 'bg-[var(--bg-subtle)] border-[var(--border-subtle)] text-[var(--text-muted)]'
                }`}
              >
                <Terminal className="h-3.5 w-3.5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">{c.name}</span>
                  {c.installed ? (
                    <span className="ui-badge !text-[10px] !py-0 !bg-[var(--success-soft)] !border-[var(--success-border)] !text-[var(--success)]">
                      <CheckCircle2 className="h-2.5 w-2.5" /> Installed
                    </span>
                  ) : (
                    <span className="ui-badge !text-[10px] !py-0">
                      <XCircle className="h-2.5 w-2.5" /> Not on PATH
                    </span>
                  )}
                </div>
                <div className="mt-0.5 text-[10.5px] font-mono text-[var(--text-muted)] truncate" title={c.binary_path || ''}>
                  {c.binary_path || (c.installed ? 'on PATH' : '—')}
                  {c.version && <> · {c.version}</>}
                </div>
                {c.headless_example && c.installed && (
                  <div className="mt-1 text-[10.5px] font-mono text-[var(--text-secondary)] truncate" title={c.headless_example}>
                    $ {c.headless_example}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      <section>
        <div className="flex items-center justify-between mb-2">
          <div className="ui-section-title">Custom CLI Profiles ({cliProfiles.length})</div>
          {!cliForm && (
            <button type="button" className="ui-btn-secondary !py-1.5 !px-2.5 !text-xs" onClick={() => setCliForm(emptyCliForm())}>
              <Plus className="h-3.5 w-3.5" /> Register CLI
            </button>
          )}
        </div>
        {cliForm && (
          <form onSubmit={handleSaveCli} className="ui-subtle p-4 mb-3 grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="ui-label">Profile Name</label>
              <input className="ui-input" value={cliForm.name} placeholder="My Agy Runner" onChange={(e) => setCliForm({ ...cliForm, name: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Command / Binary</label>
              <input
                className="ui-input font-mono !text-[12.5px]"
                value={cliForm.cli_command}
                placeholder="agy"
                onChange={(e) => setCliForm({ ...cliForm, cli_command: e.target.value })}
              />
            </div>
            <div className="sm:col-span-2">
              <label className="ui-label">
                Arguments <span className="font-normal text-[var(--text-muted)]">— use {'{{prompt}}'} to place the agent prompt (appended otherwise)</span>
              </label>
              <input
                className="ui-input font-mono !text-[12.5px]"
                value={cliForm.cli_args}
                placeholder='run --headless --prompt "{{prompt}}"'
                onChange={(e) => setCliForm({ ...cliForm, cli_args: e.target.value })}
              />
            </div>
            <div>
              <label className="ui-label">Default Model (optional)</label>
              <input className="ui-input font-mono !text-[12.5px]" value={cliForm.default_model} onChange={(e) => setCliForm({ ...cliForm, default_model: e.target.value })} />
            </div>
            <div className="flex items-end justify-end gap-2">
              <button type="button" className="ui-btn-ghost" onClick={() => setCliForm(null)}>
                Cancel
              </button>
              <button type="submit" className="ui-btn-primary" disabled={saving}>
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Save CLI Profile
              </button>
            </div>
          </form>
        )}
        {cliProfiles.length === 0 && !cliForm ? (
          <p className="text-xs text-[var(--text-muted)]">
            Register any headless agent binary (e.g. <span className="font-mono">agy</span>, an internal tool, or a wrapper
            script) so workflow steps can run it.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {cliProfiles.map((p) => (
              <div key={p.id} className="ui-card p-3 flex items-center gap-2.5">
                <Terminal className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold text-[var(--text-primary)]">{p.name}</div>
                  <div className="text-[10.5px] font-mono text-[var(--text-muted)] truncate">
                    $ {p.cli_command} {(p.cli_args || []).join(' ')}
                  </div>
                </div>
                <button
                  type="button"
                  className="ui-btn-ghost !p-1.5"
                  title="Edit"
                  onClick={() =>
                    setCliForm({
                      id: p.id,
                      name: p.name,
                      cli_command: p.cli_command,
                      cli_args: (p.cli_args || []).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '),
                      default_model: p.default_model || '',
                    })
                  }
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  className="ui-btn-ghost !p-1.5 hover:!text-[var(--danger)]"
                  title="Delete"
                  onClick={() => void handleDeleteCli(p)}
                  disabled={deletingId === p.id}
                >
                  {deletingId === p.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

// -----------------------------------------------------------------------------
// Tab 3: Database Connections
// -----------------------------------------------------------------------------

function DatabasesTab({
  dbConnections,
  onRefresh,
  onNotify,
}: {
  dbConnections: WorkflowDbConnectionDto[];
  onRefresh: () => Promise<void> | void;
  onNotify: ProviderSettingsDrawerProps['onNotify'];
}) {
  const [form, setForm] = useState<DbFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const runTest = async (key: string, payload: Record<string, unknown>) => {
    setTesting(key);
    try {
      const res = await api.testWorkflowDbConnection(payload);
      setTestResult((prev) => ({ ...prev, [key]: { ok: res.ok, message: res.message || (res.ok ? 'Connection OK' : 'Connection failed') } }));
    } catch (err) {
      setTestResult((prev) => ({ ...prev, [key]: { ok: false, message: errMsg(err, 'Connection failed') } }));
    } finally {
      setTesting(null);
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    if (!form.name.trim() || (!form.id && !form.connection_uri.trim())) {
      onNotify('error', 'A connection needs a name and a connection URI / file path.');
      return;
    }
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        db_kind: form.db_kind,
        read_only: form.read_only,
      };
      if (form.connection_uri.trim()) payload.connection_uri = form.connection_uri.trim();
      if (form.id) await api.updateWorkflowDbConnection(form.id, payload);
      else await api.createWorkflowDbConnection(payload);
      onNotify('success', `Saved database connection "${form.name.trim()}".`);
      setForm(null);
      await onRefresh();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to save database connection'));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (c: WorkflowDbConnectionDto) => {
    setDeletingId(c.id);
    try {
      await api.deleteWorkflowDbConnection(c.id);
      onNotify('info', `Removed connection "${c.name}".`);
      await onRefresh();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to delete connection'));
    } finally {
      setDeletingId(null);
    }
  };

  const ResultLine = ({ k }: { k: string }) => {
    const r = testResult[k];
    if (!r) return null;
    return (
      <div
        className={`mt-2 rounded-md border px-2.5 py-1.5 text-[11.5px] break-words ${
          r.ok
            ? 'bg-[var(--success-soft)] border-[var(--success-border)] text-[var(--success)]'
            : 'bg-[var(--danger-soft)] border-[var(--danger-border)] text-[var(--danger)]'
        }`}
      >
        {r.message}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-5">
      <section>
        <div className="ui-section-title mb-2">Built-in</div>
        <div className="ui-card p-3">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent)]">
              <Database className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[13px] font-semibold text-[var(--text-primary)]">Brain Postgres</span>
                <span className="ui-badge !text-[10px] !py-0 !bg-[var(--success-soft)] !border-[var(--success-border)] !text-[var(--success)]">
                  <ShieldCheck className="h-2.5 w-2.5" /> Read-Only
                </span>
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                Query memories, threads, workflows, runs &amp; code symbols — 15s statement timeout, always rolled back.
              </div>
            </div>
            <button
              type="button"
              className="ui-btn-secondary !py-1.5 !px-2.5 !text-xs shrink-0"
              disabled={testing === 'brain_postgres'}
              onClick={() => void runTest('brain_postgres', { db_kind: 'brain_postgres', read_only: true })}
            >
              {testing === 'brain_postgres' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
              Test
            </button>
          </div>
          <ResultLine k="brain_postgres" />
        </div>
      </section>

      <section>
        <div className="flex items-center justify-between mb-2">
          <div className="ui-section-title">Custom Connections ({dbConnections.length})</div>
          {!form && (
            <button type="button" className="ui-btn-primary !py-1.5 !px-2.5 !text-xs" onClick={() => setForm(emptyDbForm())}>
              <Plus className="h-3.5 w-3.5" /> Add Connection
            </button>
          )}
        </div>

        {form && (
          <form onSubmit={handleSave} className="ui-subtle p-4 mb-3 flex flex-col gap-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="ui-label">Name</label>
                <input className="ui-input" value={form.name} placeholder="Analytics Warehouse" onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div>
                <label className="ui-label">Database Type</label>
                <select
                  className="ui-select"
                  value={form.db_kind}
                  onChange={(e) => setForm({ ...form, db_kind: e.target.value as DbFormState['db_kind'] })}
                >
                  <option value="postgres">PostgreSQL</option>
                  <option value="sqlite">SQLite</option>
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className="ui-label">{form.db_kind === 'sqlite' ? 'SQLite File Path (on the server)' : 'Connection URI'}</label>
                <input
                  type={form.db_kind === 'postgres' ? 'password' : 'text'}
                  autoComplete="off"
                  className="ui-input font-mono !text-[12.5px]"
                  value={form.connection_uri}
                  placeholder={
                    form.id
                      ? 'Leave blank to keep the saved connection string'
                      : form.db_kind === 'sqlite'
                        ? '/data/app.sqlite3'
                        : 'postgres://user:password@host:5432/dbname'
                  }
                  onChange={(e) => setForm({ ...form, connection_uri: e.target.value })}
                />
              </div>
            </div>
            <ResultLine k="form" />
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  className="accent-[var(--accent)]"
                  checked={form.read_only}
                  onChange={(e) => setForm({ ...form, read_only: e.target.checked })}
                />
                Read-only (recommended)
              </label>
              <div className="ml-auto flex gap-2">
                <button
                  type="button"
                  className="ui-btn-secondary"
                  disabled={testing === 'form' || (!form.connection_uri.trim() && !form.id)}
                  onClick={() =>
                    void runTest(
                      'form',
                      form.connection_uri.trim()
                        ? { db_kind: form.db_kind, connection_uri: form.connection_uri.trim(), read_only: form.read_only }
                        : { connection_id: form.id },
                    )
                  }
                >
                  {testing === 'form' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
                  Test
                </button>
                <button type="button" className="ui-btn-ghost" onClick={() => setForm(null)}>
                  Cancel
                </button>
                <button type="submit" className="ui-btn-primary" disabled={saving}>
                  {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {form.id ? 'Save Changes' : 'Add Connection'}
                </button>
              </div>
            </div>
          </form>
        )}

        {dbConnections.length === 0 && !form ? (
          <div className="ui-subtle p-5 text-center">
            <Server className="h-5 w-5 mx-auto text-[var(--text-muted)]" />
            <p className="mt-2 text-xs text-[var(--text-secondary)]">
              Add an external PostgreSQL database or a server-side SQLite file so <span className="font-mono">db_query</span>{' '}
              steps can analyze your own data.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {dbConnections.map((c) => (
              <div key={c.id} className="ui-card p-3">
                <div className="flex items-center gap-2.5">
                  <Database className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[13px] font-semibold text-[var(--text-primary)]">{c.name}</span>
                      <span className="ui-badge !text-[10px] !py-0">{c.db_kind === 'sqlite' ? 'SQLite' : 'PostgreSQL'}</span>
                      {c.read_only ? (
                        <span className="ui-badge !text-[10px] !py-0 !bg-[var(--success-soft)] !border-[var(--success-border)] !text-[var(--success)]">
                          Read-Only
                        </span>
                      ) : (
                        <span className="ui-badge !text-[10px] !py-0 !bg-[var(--warning-soft)] !border-[var(--warning-border)] !text-[var(--warning)]">
                          Read/Write
                        </span>
                      )}
                    </div>
                    <div className="text-[10.5px] font-mono text-[var(--text-muted)] truncate">{c.connection_uri}</div>
                  </div>
                  <button
                    type="button"
                    className="ui-btn-ghost !p-1.5"
                    title="Test connection"
                    disabled={testing === c.id}
                    onClick={() => void runTest(c.id, { connection_id: c.id })}
                  >
                    {testing === c.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
                  </button>
                  <button
                    type="button"
                    className="ui-btn-ghost !p-1.5"
                    title="Edit"
                    onClick={() =>
                      setForm({
                        id: c.id,
                        name: c.name,
                        db_kind: c.db_kind === 'sqlite' ? 'sqlite' : 'postgres',
                        connection_uri: '',
                        read_only: c.read_only,
                      })
                    }
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    className="ui-btn-ghost !p-1.5 hover:!text-[var(--danger)]"
                    title="Delete"
                    disabled={deletingId === c.id}
                    onClick={() => void handleDelete(c)}
                  >
                    {deletingId === c.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                  </button>
                </div>
                <ResultLine k={c.id} />
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export default ProviderSettingsDrawer;
