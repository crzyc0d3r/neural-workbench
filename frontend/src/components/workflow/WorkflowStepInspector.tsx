import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FocusEvent,
  type ReactNode,
} from 'react';
import {
  Activity,
  Bot,
  Box,
  Braces,
  Brain,
  BrainCircuit,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleSlash,
  CircleX,
  ClipboardCopy,
  Cloud,
  Code,
  Combine,
  Copy,
  Cpu,
  Database,
  FileJson,
  FlaskConical,
  GitBranch,
  GitFork,
  GitMerge,
  Globe,
  HardDrive,
  Inbox,
  Info,
  Layers,
  Link,
  LoaderCircle,
  Mail,
  Merge,
  Network,
  PanelRightClose,
  Play,
  Plug,
  Plus,
  Route,
  Save,
  ScrollText,
  Search,
  Send,
  Server,
  Settings2,
  ShieldCheck,
  Shuffle,
  SlidersHorizontal,
  Sparkles,
  Split,
  SquareTerminal,
  Table2,
  Terminal,
  Trash2,
  Users,
  Variable,
  WandSparkles,
  Webhook,
  Workflow,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../../lib/api';
import type {
  IngestionConnectorDto,
  TaskRunDetailResponse,
  TaskRunNodeDto,
  TestWorkflowStepRequest,
  TestWorkflowStepResponse,
  WorkflowDbConnectionDto,
  WorkflowEdgeSpec,
  WorkflowNodeSpec,
  WorkflowProvidersCatalogResponse,
} from '../../types/api';
import {
  CREW_PERSONA_PRESETS,
  STEP_CATEGORIES,
  STEP_TYPE_CATALOG,
  getStepTypeMeta,
} from '../../lib/workflowCatalog';

// =============================================================================
// Shared helpers (also used by WorkflowCanvasIde & WorkflowRunConsole)
// =============================================================================

export const FIELD_INPUT =
  'w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none transition-colors hover:border-[var(--border-strong)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent-soft)]';
export const FIELD_MONO = `${FIELD_INPUT} font-mono text-[11.5px] leading-relaxed`;
export const BTN_GHOST =
  'inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50';
export const BTN_SECONDARY =
  'inline-flex items-center justify-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] shadow-[var(--shadow-xs)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-50';
export const BTN_PRIMARY =
  'inline-flex items-center justify-center gap-1.5 rounded-md border border-transparent bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white shadow-[var(--shadow-xs)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-55';

const ICONS_BY_NAME: Record<string, LucideIcon> = {
  bot: Bot,
  users: Users,
  terminal: Terminal,
  squareterminal: SquareTerminal,
  sparkles: Sparkles,
  database: Database,
  network: Network,
  save: Save,
  inbox: Inbox,
  search: Search,
  globe: Globe,
  send: Send,
  plug: Plug,
  gitbranch: GitBranch,
  gitfork: GitFork,
  gitmerge: GitMerge,
  merge: Merge,
  split: Split,
  layers: Layers,
  braces: Braces,
  code: Code,
  workflow: Workflow,
  brain: Brain,
  braincircuit: BrainCircuit,
  combine: Combine,
  cpu: Cpu,
  mail: Mail,
  link: Link,
  webhook: Webhook,
  shuffle: Shuffle,
  filejson: FileJson,
  wand: WandSparkles,
  wand2: WandSparkles,
  wandsparkles: WandSparkles,
  zap: Zap,
  server: Server,
  route: Route,
  table: Table2,
  table2: Table2,
  activity: Activity,
};

const ICON_BY_TYPE: Record<string, LucideIcon> = {
  crew_agent: Bot,
  agent_task: Brain,
  cli_agent: SquareTerminal,
  crew_synthesizer: GitMerge,
  db_query: Database,
  graph_query: Network,
  store_memory: Save,
  connector_fetch: Inbox,
  web_search: Search,
  web_fetch: Globe,
  http_request: Send,
  mcp_tool: Plug,
  shell_cmd: Terminal,
  command: Terminal,
  condition_router: GitBranch,
  parallel_map: Layers,
  transform_json: Braces,
};

export function resolveStepIcon(nodeType: string, iconName?: string): LucideIcon {
  const key = (iconName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return ICONS_BY_NAME[key] ?? ICON_BY_TYPE[nodeType] ?? Box;
}

export function StepTypeIcon({ nodeType, className = 'h-4 w-4' }: { nodeType: string; className?: string }) {
  const meta = getStepTypeMeta(nodeType);
  const Icon = resolveStepIcon(nodeType, meta?.iconName);
  return <Icon className={className} />;
}

export function stepColor(nodeType: string): string {
  const meta = getStepTypeMeta(nodeType);
  const hex = meta?.colorHex;
  return typeof hex === 'string' && hex ? hex : '#6366f1';
}

export function tint(hex: string, pct: number): string {
  return `color-mix(in srgb, ${hex} ${pct}%, transparent)`;
}

export const CLI_AGENTS: { id: string; label: string; hint: string }[] = [
  { id: 'claude', label: 'Claude Code', hint: 'claude -p' },
  { id: 'codex', label: 'OpenAI Codex', hint: 'codex exec' },
  { id: 'gemini', label: 'Gemini CLI', hint: 'gemini -p' },
  { id: 'aider', label: 'Aider', hint: 'aider --message' },
  { id: 'agy', label: 'Antigravity (agy)', hint: 'custom args' },
  { id: 'ollama', label: 'Ollama CLI', hint: 'ollama run' },
  { id: 'custom', label: 'Custom Command', hint: 'any binary' },
];
const CLI_IDS = new Set(CLI_AGENTS.map((c) => c.id).concat(['claude-code', 'gemini-cli']));

export const LOCAL_KINDS: { id: string; label: string; baseUrl: string }[] = [
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434' },
  { id: 'vllm', label: 'vLLM', baseUrl: 'http://127.0.0.1:8000/v1' },
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'llamacpp', label: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1' },
];
const LOCAL_KIND_IDS = new Set(LOCAL_KINDS.map((k) => k.id));

export const PROVIDER_KIND_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Google Gemini',
  xai: 'xAI Grok',
  openrouter: 'OpenRouter',
  groq: 'Groq',
  deepseek: 'DeepSeek',
  ollama: 'Ollama',
  vllm: 'vLLM',
  lmstudio: 'LM Studio',
  llamacpp: 'llama.cpp',
  openai_compatible: 'OpenAI-Compatible',
  cli: 'CLI',
};

export function kindLabel(kind: string): string {
  return PROVIDER_KIND_LABELS[kind] || kind || 'Provider';
}

export function cliLabel(name: string): string {
  const found = CLI_AGENTS.find((c) => c.id === name);
  if (found) return found.label;
  if (name === 'claude-code') return 'Claude Code';
  if (name === 'gemini-cli') return 'Gemini CLI';
  return name;
}

export interface ExecutorCatalog {
  providers: { id: string; name: string; kind: string; models: string[]; defaultModel: string; enabled: boolean; hasKey: boolean }[];
  envProviders: { kind: string; label: string; envVar: string; configured: boolean; models: string[]; defaultModel: string }[];
  localServers: { kind: string; label: string; baseUrl: string; reachable: boolean; models: string[] }[];
  clis: { name: string; label: string; installed: boolean; path: string; version: string }[];
}

function asStrArr(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((m) => {
      if (typeof m === 'string') return m;
      if (m && typeof m === 'object') {
        const o = m as Record<string, unknown>;
        return String(o.name ?? o.id ?? o.model ?? '');
      }
      return '';
    })
    .filter(Boolean);
}

export function readExecutorCatalog(catalog: WorkflowProvidersCatalogResponse | null): ExecutorCatalog {
  const providers = (catalog?.providers ?? []).map((p) => ({
    id: String(p.id),
    name: p.name || kindLabel(String(p.provider_kind)),
    kind: String(p.provider_kind || ''),
    models: Array.from(new Set([p.default_model, ...asStrArr(p.models)].filter(Boolean) as string[])),
    defaultModel: p.default_model || '',
    enabled: p.enabled !== false,
    hasKey: Boolean(p.has_api_key),
  }));
  const envProviders = (catalog?.env_providers ?? []).map((e) => ({
    kind: String(e.provider_kind || ''),
    label: e.label || kindLabel(String(e.provider_kind || '')),
    envVar: e.env_var || '',
    configured: Boolean(e.configured),
    models: Array.from(new Set([e.default_model, ...asStrArr(e.models)].filter(Boolean) as string[])),
    defaultModel: e.default_model || '',
  }));
  const detectedLocal = (catalog?.local_servers ?? []).map((s) => ({
    kind: String(s.kind || s.provider_kind || ''),
    label: s.name || s.label || kindLabel(String(s.kind || s.provider_kind || '')),
    baseUrl: s.base_url || '',
    reachable: Boolean(s.reachable),
    models: asStrArr(s.models),
  }));
  const localServers = [...detectedLocal];
  for (const k of LOCAL_KINDS) {
    if (!localServers.some((s) => s.kind === k.id)) {
      localServers.push({ kind: k.id, label: k.label, baseUrl: k.baseUrl, reachable: false, models: [] });
    }
  }
  const detectedClis = (catalog?.detected_clis ?? []).map((c) => ({
    name: String(c.name || ''),
    label: c.label || cliLabel(String(c.name || '')),
    installed: Boolean(c.installed),
    path: c.binary_path || '',
    version: c.version || '',
  }));
  const clis = [...detectedClis];
  for (const c of CLI_AGENTS) {
    if (!clis.some((d) => d.name === c.id)) {
      clis.push({ name: c.id, label: c.label, installed: c.id === 'custom', path: '', version: '' });
    }
  }
  return { providers, envProviders, localServers, clis };
}

export function cfgStr(config: Record<string, unknown> | undefined, key: string, def = ''): string {
  const v = config?.[key];
  if (v === undefined || v === null) return def;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return def;
  }
}

function cfgNum(config: Record<string, unknown> | undefined, key: string, def: number): number {
  const v = config?.[key];
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : def;
}

function cfgBool(config: Record<string, unknown> | undefined, key: string, def: boolean): boolean {
  const v = config?.[key];
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return def;
}

export const AI_STEP_TYPES = new Set(['crew_agent', 'agent_task', 'crew_synthesizer', 'cli_agent']);

export function stepUsesExecutor(node: WorkflowNodeSpec): boolean {
  if (AI_STEP_TYPES.has(node.node_type)) return true;
  if (node.node_type === 'parallel_map') return (cfgStr(node.config, 'mode', 'llm') || 'llm') === 'llm';
  return false;
}

export type ExecutorMode = 'default' | 'provider' | 'local' | 'cli';

export function getExecutorMode(node: WorkflowNodeSpec): ExecutorMode {
  const c = node.config ?? {};
  const m = cfgStr(c, 'execution_mode');
  if (node.node_type === 'cli_agent') {
    if (m === 'default') return 'default';
    return cfgStr(c, 'cli_name') || (cfgStr(c, 'agent_type') && CLI_IDS.has(cfgStr(c, 'agent_type'))) || m === 'cli'
      ? 'cli'
      : 'default';
  }
  if (m === 'provider' || m === 'local' || m === 'cli' || m === 'default') return m;
  if (cfgStr(c, 'provider_id')) return 'provider';
  const kind = cfgStr(c, 'provider_kind');
  if (kind) return LOCAL_KIND_IDS.has(kind) ? 'local' : 'provider';
  const at = cfgStr(c, 'agent_type');
  if (at && CLI_IDS.has(at)) return 'cli';
  return 'default';
}

export interface WorkflowDefaults {
  providerId: string;
  model: string;
  agentCli: string;
}

export function describeWorkflowDefault(defaults: WorkflowDefaults, cat: ExecutorCatalog): string {
  if (defaults.agentCli) return `${cliLabel(defaults.agentCli)}${defaults.model ? ` · ${defaults.model}` : ''}`;
  if (defaults.providerId) {
    const p = cat.providers.find((x) => x.id === defaults.providerId);
    const name = p ? p.name : 'Provider';
    const model = defaults.model || p?.defaultModel || '';
    return model ? `${name} · ${model}` : name;
  }
  if (defaults.model) return defaults.model;
  return 'Auto (server default)';
}

export function describeNodeExecutor(
  node: WorkflowNodeSpec,
  cat: ExecutorCatalog,
  defaults: WorkflowDefaults,
): { label: string; tone: ExecutorMode } | null {
  if (!stepUsesExecutor(node)) return null;
  const c = node.config ?? {};
  const mode = getExecutorMode(node);
  const model = cfgStr(c, 'model');
  if (mode === 'cli') {
    const cli = cfgStr(c, 'cli_name') || cfgStr(c, 'agent_type') || 'custom';
    return { label: `${cliLabel(cli)} CLI${model ? ` · ${model}` : ''}`, tone: 'cli' };
  }
  if (mode === 'provider') {
    const pid = cfgStr(c, 'provider_id');
    if (pid) {
      const p = cat.providers.find((x) => x.id === pid);
      const m = model || p?.defaultModel || '';
      return { label: `${p ? p.name : 'Provider'}${m ? ` · ${m}` : ''}`, tone: 'provider' };
    }
    const kind = cfgStr(c, 'provider_kind');
    return { label: `${kindLabel(kind)}${model ? ` · ${model}` : ''}`, tone: 'provider' };
  }
  if (mode === 'local') {
    const kind = cfgStr(c, 'provider_kind', 'ollama');
    return { label: `${kindLabel(kind)}${model ? ` · ${model}` : ''}`, tone: 'local' };
  }
  const d = describeWorkflowDefault(defaults, cat);
  return { label: `Workflow Default${d && !d.startsWith('Auto') ? ` · ${d}` : ''}`, tone: 'default' };
}

export function parseTime(v?: string | null): number | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

export function runNodeDurationMs(n: { started_at?: string | null; finished_at?: string | null; status?: string }): number | null {
  const s = parseTime(n.started_at);
  if (s === null) return null;
  const f = parseTime(n.finished_at);
  if (f !== null) return Math.max(0, f - s);
  if (n.status === 'running') return Math.max(0, Date.now() - s);
  return null;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

export function safeStringify(v: unknown, indent = 2): string {
  if (v === undefined) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, indent);
  } catch {
    return String(v);
  }
}

export function primaryOutputText(output: Record<string, unknown> | undefined | null): string {
  if (!output) return '';
  for (const k of ['output', 'response', 'text', 'stdout', 'summary', 'result']) {
    const v = output[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  const keys = Object.keys(output);
  if (keys.length === 0) return '';
  return safeStringify(output);
}

export type RunStatusTone = 'running' | 'completed' | 'failed' | 'skipped' | 'pending' | 'cancelled';

export function statusTone(status?: string | null): RunStatusTone {
  switch (status) {
    case 'running':
    case 'ready':
    case 'queued':
      return status === 'running' ? 'running' : 'pending';
    case 'completed':
    case 'succeeded':
    case 'success':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'skipped':
      return 'skipped';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    default:
      return 'pending';
  }
}

export const STATUS_STYLES: Record<RunStatusTone, { fg: string; bg: string; border: string; label: string }> = {
  running: { fg: 'var(--accent)', bg: 'var(--accent-soft)', border: 'var(--accent-border)', label: 'Running' },
  completed: { fg: '#10b981', bg: 'rgba(16,185,129,0.12)', border: 'rgba(16,185,129,0.35)', label: 'Completed' },
  failed: { fg: '#f43f5e', bg: 'rgba(244,63,94,0.12)', border: 'rgba(244,63,94,0.35)', label: 'Failed' },
  skipped: { fg: '#64748b', bg: 'rgba(100,116,139,0.14)', border: 'rgba(100,116,139,0.32)', label: 'Skipped' },
  pending: { fg: 'var(--text-muted)', bg: 'var(--bg-subtle)', border: 'var(--border-subtle)', label: 'Pending' },
  cancelled: { fg: '#f59e0b', bg: 'rgba(245,158,11,0.12)', border: 'rgba(245,158,11,0.32)', label: 'Cancelled' },
};

export function StatusBadge({ status, className = '' }: { status?: string | null; className?: string }) {
  const tone = statusTone(status);
  const st = STATUS_STYLES[tone];
  const Icon =
    tone === 'running'
      ? LoaderCircle
      : tone === 'completed'
        ? CircleCheck
        : tone === 'failed'
          ? CircleX
          : tone === 'skipped' || tone === 'cancelled'
            ? CircleSlash
            : Activity;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10.5px] font-semibold leading-none ${className}`}
      style={{ color: st.fg, backgroundColor: st.bg, borderColor: st.border }}
    >
      <Icon className={`h-3 w-3 ${tone === 'running' ? 'animate-spin' : ''}`} />
      {status && tone === 'pending' && status !== 'pending' ? status : st.label}
    </span>
  );
}

/** Rich renderer for a step's output object: text, table rows, search results and raw JSON. */
export function OutputView({ output, compact = false }: { output: Record<string, unknown> | null | undefined; compact?: boolean }) {
  const [showRaw, setShowRaw] = useState(false);
  if (!output || Object.keys(output).length === 0) {
    return <p className="text-xs italic text-[var(--text-muted)]">No output captured.</p>;
  }
  const text = primaryOutputText(output);
  const rows = Array.isArray(output.rows) ? (output.rows as unknown[]) : null;
  const results = Array.isArray(output.results) ? (output.results as unknown[]) : null;
  const items = Array.isArray(output.items) ? (output.items as unknown[]) : null;
  const json = output.json !== undefined && output.json !== null ? output.json : null;
  const objRows = rows && rows.length > 0 && rows.every((r) => r && typeof r === 'object' && !Array.isArray(r))
    ? (rows as Record<string, unknown>[])
    : null;
  const columns = objRows
    ? Array.isArray(output.columns) && output.columns.length > 0
      ? asStrArr(output.columns)
      : Array.from(new Set(objRows.slice(0, 50).flatMap((r) => Object.keys(r)))).slice(0, 14)
    : [];
  const linkish = (results ?? items ?? []).filter(
    (r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && ('url' in (r as object) || 'title' in (r as object)),
  );

  return (
    <div className="space-y-2.5 min-w-0">
      {typeof output.summary === 'string' && output.summary && output.summary !== text && (
        <p className="text-[11.5px] font-medium text-[var(--text-secondary)]">{output.summary}</p>
      )}
      {text && !objRows && (
        <pre
          className={`whitespace-pre-wrap break-words rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] overflow-auto ${compact ? 'max-h-48' : 'max-h-[420px]'}`}
        >
          {text}
        </pre>
      )}
      {objRows && (
        <div className="rounded-md border border-[var(--border-subtle)] overflow-auto max-h-80">
          <table className="min-w-full text-[11px]">
            <thead className="sticky top-0 bg-[var(--bg-subtle)]">
              <tr>
                {columns.map((c) => (
                  <th key={c} className="px-2 py-1.5 text-left font-semibold text-[var(--text-secondary)] whitespace-nowrap border-b border-[var(--border-subtle)]">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {objRows.slice(0, 100).map((r, i) => (
                <tr key={i} className="odd:bg-[var(--bg-surface)] even:bg-[var(--bg-subtle)]/40">
                  {columns.map((c) => (
                    <td key={c} className="px-2 py-1 align-top font-mono text-[var(--text-primary)] max-w-[260px] truncate" title={safeStringify(r[c], 0)}>
                      {r[c] === null || r[c] === undefined ? <span className="text-[var(--text-muted)]">null</span> : safeStringify(r[c], 0)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <div className="px-2 py-1 text-[10.5px] text-[var(--text-muted)] border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]">
            {objRows.length} row{objRows.length === 1 ? '' : 's'}
            {output.truncated ? ' (truncated)' : ''}
          </div>
        </div>
      )}
      {linkish.length > 0 && (
        <ul className="space-y-1.5">
          {linkish.slice(0, 12).map((r, i) => (
            <li key={i} className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
              <div className="text-xs font-semibold text-[var(--text-primary)] truncate">{String(r.title ?? r.name ?? r.url ?? `Result ${i + 1}`)}</div>
              {typeof r.url === 'string' && (
                <a href={r.url} target="_blank" rel="noreferrer" className="block truncate text-[10.5px] text-[var(--accent)] hover:underline">
                  {r.url}
                </a>
              )}
              {typeof (r.snippet ?? r.content ?? r.summary) === 'string' && (
                <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-secondary)]">{String(r.snippet ?? r.content ?? r.summary)}</p>
              )}
            </li>
          ))}
        </ul>
      )}
      {json !== null && typeof json === 'object' && (
        <div>
          <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">Parsed JSON</div>
          <pre className="max-h-64 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[11px] text-[var(--text-primary)]">
            {safeStringify(json)}
          </pre>
        </div>
      )}
      <button type="button" className={`${BTN_GHOST} !px-1.5 !py-1 text-[11px]`} onClick={() => setShowRaw((v) => !v)}>
        <FileJson className="h-3.5 w-3.5" />
        {showRaw ? 'Hide raw output JSON' : 'Show raw output JSON'}
      </button>
      {showRaw && (
        <pre className="max-h-72 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[11px] text-[var(--text-primary)]">
          {safeStringify(output)}
        </pre>
      )}
    </div>
  );
}

// =============================================================================
// Inspector primitives
// =============================================================================

interface BindTarget {
  el: HTMLInputElement | HTMLTextAreaElement;
  apply: (next: string) => void;
}

const BindContext = createContext<{ register: (t: BindTarget) => void } | null>(null);

function BindableText({
  value,
  onChange,
  multiline = false,
  rows = 3,
  mono = false,
  placeholder,
  className = '',
  type = 'text',
}: {
  value: string;
  onChange: (next: string) => void;
  multiline?: boolean;
  rows?: number;
  mono?: boolean;
  placeholder?: string;
  className?: string;
  type?: string;
}) {
  const ctx = useContext(BindContext);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const handleFocus = (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    ctx?.register({ el: e.currentTarget, apply: (v) => onChangeRef.current(v) });
  };
  const handleChange = (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange(e.target.value);
  const cls = `${mono ? FIELD_MONO : FIELD_INPUT} ${className}`;
  if (multiline) {
    return (
      <textarea
        value={value}
        onChange={handleChange}
        onFocus={handleFocus}
        rows={rows}
        spellCheck={!mono}
        placeholder={placeholder}
        className={`${cls} resize-y min-h-[64px]`}
      />
    );
  }
  return <input type={type} value={value} onChange={handleChange} onFocus={handleFocus} placeholder={placeholder} className={cls} />;
}

function Field({ label, hint, children, right }: { label: string; hint?: ReactNode; children: ReactNode; right?: ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold text-[var(--text-secondary)]">{label}</span>
        {right}
      </span>
      {children}
      {hint && <span className="mt-1 block text-[10.5px] leading-snug text-[var(--text-muted)]">{hint}</span>}
    </label>
  );
}

function Section({
  title,
  icon: Icon,
  children,
  defaultOpen = true,
  right,
  accent,
}: {
  title: string;
  icon: LucideIcon;
  children: ReactNode;
  defaultOpen?: boolean;
  right?: ReactNode;
  accent?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="border-b border-[var(--border-subtle)]">
      <div className="flex items-center gap-2 px-4 py-2.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex flex-1 min-w-0 items-center gap-2 text-left"
        >
          {open ? <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" /> : <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />}
          <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: accent || 'var(--accent)' }} />
          <span className="truncate text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">{title}</span>
        </button>
        {right}
      </div>
      {open && <div className="space-y-3 px-4 pb-4">{children}</div>}
    </section>
  );
}

function Toggle({ checked, onChange, label, description }: { checked: boolean; onChange: (v: boolean) => void; label: string; description?: string }) {
  return (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      className="flex w-full items-start gap-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-left transition-colors hover:border-[var(--border-strong)]"
    >
      <span
        className="relative mt-0.5 inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors"
        style={{ backgroundColor: checked ? 'var(--accent)' : 'var(--border-strong)' }}
      >
        <span className="absolute h-3 w-3 rounded-full bg-white shadow transition-all" style={{ left: checked ? 14 : 2 }} />
      </span>
      <span className="min-w-0">
        <span className="block text-xs font-semibold text-[var(--text-primary)]">{label}</span>
        {description && <span className="block text-[10.5px] leading-snug text-[var(--text-muted)]">{description}</span>}
      </span>
    </button>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: string; icon?: LucideIcon }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="flex w-full flex-wrap gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1">
      {options.map((o) => {
        const active = o.value === value;
        const Icon = o.icon;
        return (
          <button
            key={o.value}
            type="button"
            onClick={() => onChange(o.value)}
            className={`flex flex-1 min-w-[72px] items-center justify-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold transition-colors ${
              active
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            {Icon && <Icon className="h-3 w-3" />}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** JSON editor that keeps its own text buffer and only commits valid JSON. */
function JsonField({
  value,
  onCommit,
  rows = 5,
  placeholder,
}: {
  value: unknown;
  onCommit: (parsed: unknown) => void;
  rows?: number;
  placeholder?: string;
}) {
  const [text, setText] = useState(() => (value === undefined || value === null ? '' : safeStringify(value)));
  const [error, setError] = useState<string | null>(null);
  const ctx = useContext(BindContext);
  const commitText = (t: string) => {
    setText(t);
    if (!t.trim()) {
      setError(null);
      onCommit(undefined);
      return;
    }
    try {
      const parsed = JSON.parse(t);
      setError(null);
      onCommit(parsed);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Invalid JSON');
    }
  };
  return (
    <div>
      <textarea
        value={text}
        rows={rows}
        spellCheck={false}
        placeholder={placeholder}
        onFocus={(e) => ctx?.register({ el: e.currentTarget, apply: commitText })}
        onChange={(e) => commitText(e.target.value)}
        className={`${FIELD_MONO} resize-y ${error ? '!border-[var(--danger)]' : ''}`}
      />
      {error && <p className="mt-1 text-[10.5px] text-[var(--danger)]">JSON not saved: {error}</p>}
    </div>
  );
}

// =============================================================================
// Inspector
// =============================================================================

export interface WorkflowStepInspectorProps {
  node: WorkflowNodeSpec | null;
  nodes: WorkflowNodeSpec[];
  edges: WorkflowEdgeSpec[];
  workflowId: string | null;
  workflowName: string;
  defaults: WorkflowDefaults;
  providersCatalog: WorkflowProvidersCatalogResponse | null;
  dbConnections: WorkflowDbConnectionDto[];
  connectors: IngestionConnectorDto[];
  selectedProjectId: string;
  selectedWorkspaceId: string;
  activeRunDetail: TaskRunDetailResponse | null;
  onPatchNode: (key: string, patch: Partial<WorkflowNodeSpec>) => void;
  onPatchConfig: (key: string, patch: Record<string, unknown>) => void;
  onReplaceConfig: (key: string, config: Record<string, unknown>, nodePatch?: Partial<WorkflowNodeSpec>) => void;
  onRenameKey: (oldKey: string, newKey: string) => boolean;
  onDeleteNode: (key: string) => void;
  onDuplicateNode: (key: string) => void;
  onSelectNode: (key: string | null) => void;
  onClose: () => void;
  onOpenProvidersDrawer: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
}

interface TestState {
  loading: boolean;
  response: TestWorkflowStepResponse | null;
  error: string | null;
  at: number;
}

const AGENT_CARRY_KEYS = [
  'role',
  'system_prompt',
  'goal',
  'task',
  'expected_output',
  'json_schema',
  'temperature',
  'max_tokens',
  'timeout_seconds',
  'auto_inject_upstream',
  'execution_mode',
  'provider_id',
  'provider_kind',
  'model',
  'base_url',
  'cli_name',
  'custom_command',
  'custom_args',
];

const CONDITION_OPERATORS: { value: string; label: string; needsRight: boolean }[] = [
  { value: 'contains', label: 'contains', needsRight: true },
  { value: 'not_contains', label: 'does not contain', needsRight: true },
  { value: 'equals', label: 'equals', needsRight: true },
  { value: 'not_equals', label: 'does not equal', needsRight: true },
  { value: 'not_empty', label: 'is not empty', needsRight: false },
  { value: 'is_empty', label: 'is empty', needsRight: false },
  { value: 'gt', label: '> greater than (number)', needsRight: true },
  { value: 'lt', label: '< less than (number)', needsRight: true },
  { value: 'regex', label: 'matches regex', needsRight: true },
  { value: 'is_true', label: 'is truthy (true / yes / 1)', needsRight: false },
];

const BRAIN_MCP_TOOLS = [
  'memory_recall',
  'memory_resume',
  'memory_graph_query',
  'memory_list_timeline',
  'memory_store_turn',
  'memory_update_handoff',
  'memory_manage',
  'workspace_list',
  'workspace_sync_status',
  'code_graph_query',
  'code_get_file',
  'code_get_symbol',
  'code_get_source',
  'code_rename',
];

function collectAncestors(key: string, edges: WorkflowEdgeSpec[], nodes: WorkflowNodeSpec[]): { direct: string[]; transitive: string[] } {
  const parents = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!parents.has(e.to)) parents.set(e.to, new Set());
    parents.get(e.to)!.add(e.from);
  }
  for (const n of nodes) {
    for (const d of n.depends_on ?? []) {
      if (!parents.has(n.key)) parents.set(n.key, new Set());
      parents.get(n.key)!.add(d);
    }
  }
  const direct = Array.from(parents.get(key) ?? []);
  const seen = new Set<string>(direct);
  const queue = [...direct];
  while (queue.length) {
    const k = queue.shift()!;
    for (const p of parents.get(k) ?? []) {
      if (!seen.has(p) && p !== key) {
        seen.add(p);
        queue.push(p);
      }
    }
  }
  const transitive = Array.from(seen).filter((k) => !direct.includes(k));
  return { direct, transitive };
}

export function WorkflowStepInspector(props: WorkflowStepInspectorProps) {
  const {
    node,
    nodes,
    edges,
    defaults,
    providersCatalog,
    dbConnections,
    connectors,
    activeRunDetail,
    onPatchNode,
    onPatchConfig,
    onReplaceConfig,
    onRenameKey,
    onDeleteNode,
    onDuplicateNode,
    onSelectNode,
    onClose,
    onOpenProvidersDrawer,
    onNotify,
  } = props;

  const catalog = useMemo(() => readExecutorCatalog(providersCatalog), [providersCatalog]);
  const lastTarget = useRef<BindTarget | null>(null);
  const bindCtx = useMemo(() => ({ register: (t: BindTarget) => { lastTarget.current = t; } }), []);
  const [tab, setTab] = useState<'configure' | 'test' | 'run'>('configure');
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [mockTexts, setMockTexts] = useState<Record<string, string>>({});
  const [testPrompt, setTestPrompt] = useState('');
  const [testInput, setTestInput] = useState('{\n  "query": ""\n}');
  const [showMock, setShowMock] = useState(false);
  const [keyDraft, setKeyDraft] = useState('');
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const nodeKey = node?.key ?? '';
  useEffect(() => {
    setKeyDraft(nodeKey);
    lastTarget.current = null;
  }, [nodeKey]);

  const runNodesByKey = useMemo(() => {
    const m = new Map<string, TaskRunNodeDto>();
    for (const n of activeRunDetail?.nodes ?? []) m.set(n.node_key, n);
    return m;
  }, [activeRunDetail]);

  const ancestors = useMemo(
    () => (node ? collectAncestors(node.key, edges, nodes) : { direct: [], transitive: [] }),
    [node, edges, nodes],
  );

  const buildMockSeed = useCallback((): string => {
    if (!node) return '{}';
    const seed: Record<string, unknown> = {};
    for (const k of [...ancestors.direct, ...ancestors.transitive]) {
      const rn = runNodesByKey.get(k);
      if (rn?.output_data && Object.keys(rn.output_data).length > 0) {
        seed[k] = rn.output_data;
      } else {
        const up = nodes.find((n) => n.key === k);
        seed[k] = { output: `Sample output from "${up?.title || k}"`, summary: `Sample summary from ${k}` };
      }
    }
    return safeStringify(seed);
  }, [node, ancestors, runNodesByKey, nodes]);

  if (!node) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--bg-surface)]">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-[var(--accent)]" />
            <span className="text-sm font-semibold text-[var(--text-primary)]">Step Inspector</span>
          </div>
          <button type="button" className={BTN_GHOST} onClick={onClose} title="Collapse inspector">
            <PanelRightClose className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          <div className="rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] p-4 text-center">
            <Sparkles className="mx-auto h-6 w-6 text-[var(--accent)]" />
            <p className="mt-2 text-sm font-semibold text-[var(--text-primary)]">Select a step to configure it</p>
            <p className="mt-1 text-xs text-[var(--text-muted)]">
              Assign models or CLIs, define agent role / goal / task, bind upstream variables and test the step in isolation.
            </p>
          </div>
          {nodes.length > 0 && (
            <div>
              <div className="mb-2 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                Steps in this workflow ({nodes.length})
              </div>
              <ul className="space-y-1">
                {nodes.map((n, i) => {
                  const rn = runNodesByKey.get(n.key);
                  const color = stepColor(n.node_type);
                  return (
                    <li key={n.key}>
                      <button
                        type="button"
                        onClick={() => onSelectNode(n.key)}
                        className="flex w-full items-center gap-2 rounded-md border border-transparent px-2 py-1.5 text-left hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)]"
                      >
                        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md" style={{ backgroundColor: tint(color, 16), color }}>
                          <StepTypeIcon nodeType={n.node_type} className="h-3.5 w-3.5" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-semibold text-[var(--text-primary)]">{n.title || n.key}</span>
                          <span className="block truncate font-mono text-[10px] text-[var(--text-muted)]">
                            {i + 1}. {n.key}
                          </span>
                        </span>
                        {rn && <StatusBadge status={rn.status} />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <div className="rounded-lg border border-[var(--border-subtle)] p-3 text-[11px] leading-relaxed text-[var(--text-secondary)] space-y-1">
            <div className="font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <Info className="h-3.5 w-3.5 text-[var(--accent)]" /> Canvas shortcuts
            </div>
            <div>Drag steps from the palette or click to add after the selected step.</div>
            <div>Drag from a right port ● onto another step to wire it.</div>
            <div>Scroll to zoom · drag empty canvas or hold Space to pan.</div>
            <div>
              <span className="ui-kbd">Del</span> delete · <span className="ui-kbd">Ctrl</span>+<span className="ui-kbd">D</span> duplicate ·{' '}
              <span className="ui-kbd">Ctrl</span>+<span className="ui-kbd">S</span> save · <span className="ui-kbd">F</span> fit
            </div>
          </div>
        </div>
      </div>
    );
  }

  const config = node.config ?? {};
  const meta = getStepTypeMeta(node.node_type);
  const color = stepColor(node.node_type);
  const type = node.node_type;
  const isAi = AI_STEP_TYPES.has(type);
  const usesExecutor = stepUsesExecutor(node);
  const runNode = runNodesByKey.get(node.key) ?? null;
  const testState = tests[node.key];

  const s = (k: string, def = '') => cfgStr(config, k, def);
  const n = (k: string, def: number) => cfgNum(config, k, def);
  const b = (k: string, def: boolean) => cfgBool(config, k, def);
  const set = (patch: Record<string, unknown>) => onPatchConfig(node.key, patch);

  // ------------------------------------------------------------------ variables
  const pillsFor = (k: string): string[] => {
    const up = nodes.find((x) => x.key === k);
    const out = [`{{${k}.output}}`];
    const upMeta = up ? getStepTypeMeta(up.node_type) : null;
    for (const v of upMeta?.outputVariables ?? []) {
      const path = String(v.path || '').replace(/^\{\{|\}\}$/g, '');
      if (!path) continue;
      const full = path.startsWith(`${k}.`) ? `{{${path}}}` : `{{${k}.${path.replace(/^output\.?/, '') || 'output'}}}`;
      if (!out.includes(full)) out.push(full);
    }
    if (!out.includes(`{{${k}.summary}}`)) out.push(`{{${k}.summary}}`);
    return out;
  };

  const insertVariable = (token: string) => {
    const t = lastTarget.current;
    if (t && t.el.isConnected) {
      const el = t.el;
      const start = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? el.value.length;
      const next = el.value.slice(0, start) + token + el.value.slice(end);
      t.apply(next);
      requestAnimationFrame(() => {
        try {
          el.focus();
          const pos = start + token.length;
          el.setSelectionRange(pos, pos);
        } catch {
          // ignore
        }
      });
      return;
    }
    // No focused field: append to the step's primary text field and copy to clipboard.
    const primary: Record<string, string> = {
      crew_agent: 'task',
      agent_task: 'task',
      cli_agent: 'task',
      crew_synthesizer: 'task',
      db_query: 'sql',
      web_search: 'query',
      web_fetch: 'url',
      http_request: 'body',
      connector_fetch: 'query',
      graph_query: 'query',
      store_memory: 'content',
      shell_cmd: 'command',
      condition_router: 'left',
      parallel_map: 'items_source',
      transform_json: 'template',
      mcp_tool: 'tool_name',
    };
    const field = primary[type];
    try {
      void navigator.clipboard?.writeText(token);
    } catch {
      // ignore
    }
    if (field) {
      const cur = s(field);
      set({ [field]: cur ? `${cur}${cur.endsWith(' ') || cur.endsWith('\n') ? '' : ' '}${token}` : token });
      onNotify('info', `Inserted ${token} into "${field}" (also copied to clipboard).`);
    } else {
      onNotify('info', `Copied ${token} to clipboard.`);
    }
  };

  // ------------------------------------------------------------------ executor
  const mode = getExecutorMode(node);
  const setMode = (m: ExecutorMode) => {
    const base: Record<string, unknown> = {
      execution_mode: m,
      provider_id: undefined,
      provider_kind: undefined,
      base_url: undefined,
      cli_name: undefined,
      custom_command: undefined,
      custom_args: undefined,
    };
    if (type !== 'cli_agent') base.agent_type = type === 'agent_task' ? 'brain_graph_agent' : undefined;
    if (m === 'provider') {
      const p = catalog.providers.find((x) => x.enabled) ?? null;
      const env = catalog.envProviders.find((x) => x.configured) ?? null;
      if (p) {
        base.provider_id = p.id;
        base.model = s('model') || p.defaultModel || undefined;
      } else if (env) {
        base.provider_kind = env.kind;
        base.model = s('model') || env.defaultModel || undefined;
      } else {
        base.provider_kind = 'openai';
      }
    } else if (m === 'local') {
      const srv = catalog.localServers.find((x) => x.reachable) ?? catalog.localServers[0];
      base.provider_kind = srv?.kind || 'ollama';
      base.base_url = srv?.baseUrl || undefined;
      base.model = srv?.models[0] || s('model') || undefined;
    } else if (m === 'cli') {
      const cli = catalog.clis.find((c) => c.installed && c.name !== 'custom')?.name || 'claude';
      base.cli_name = cli;
      if (type !== 'cli_agent') base.agent_type = cli;
      base.model = undefined;
    } else {
      base.model = undefined;
    }
    set(base);
  };

  const providerSourceValue = s('provider_id') ? `db:${s('provider_id')}` : s('provider_kind') ? `env:${s('provider_kind')}` : '';
  const providerModels = (() => {
    if (s('provider_id')) return catalog.providers.find((p) => p.id === s('provider_id'))?.models ?? [];
    const kind = s('provider_kind');
    return catalog.envProviders.find((e) => e.kind === kind)?.models ?? [];
  })();
  const localServer = catalog.localServers.find((x) => x.kind === s('provider_kind', 'ollama'));

  const renderExecutor = () => {
    const modeOptions: { value: ExecutorMode; label: string; icon: LucideIcon }[] =
      type === 'cli_agent'
        ? [
            { value: 'default', label: 'Workflow Default', icon: Workflow },
            { value: 'cli', label: 'Agent CLI', icon: SquareTerminal },
          ]
        : [
            { value: 'default', label: 'Default', icon: Workflow },
            { value: 'provider', label: 'Cloud', icon: Cloud },
            { value: 'local', label: 'Local', icon: HardDrive },
            { value: 'cli', label: 'Agent CLI', icon: SquareTerminal },
          ];
    const modelListId = `models-${node.key}`;
    return (
      <Section
        title="Executor Assignment"
        icon={Cpu}
        accent={color}
        right={
          <button type="button" className={`${BTN_GHOST} !py-1 text-[10.5px]`} onClick={onOpenProvidersDrawer}>
            <Settings2 className="h-3 w-3" /> Manage Providers & CLIs
          </button>
        }
      >
        <Segmented value={mode} options={modeOptions} onChange={setMode} />
        {mode === 'default' && (
          <div className="rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
            Uses the workflow default executor: <span className="font-semibold text-[var(--text-primary)]">{describeWorkflowDefault(defaults, catalog)}</span>.
            Change it from the toolbar's executor selector.
          </div>
        )}
        {mode === 'provider' && (
          <>
            <Field label="Cloud / Custom Model Provider">
              <select
                className={FIELD_INPUT}
                value={providerSourceValue}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v.startsWith('db:')) {
                    const p = catalog.providers.find((x) => x.id === v.slice(3));
                    set({ provider_id: v.slice(3), provider_kind: undefined, model: p?.defaultModel || s('model') || undefined });
                  } else if (v.startsWith('env:')) {
                    const kind = v.slice(4);
                    const env = catalog.envProviders.find((x) => x.kind === kind);
                    set({ provider_id: undefined, provider_kind: kind, model: env?.defaultModel || undefined });
                  }
                }}
              >
                {!providerSourceValue && <option value="">Select a provider…</option>}
                {catalog.providers.length > 0 && (
                  <optgroup label="Saved providers">
                    {catalog.providers.map((p) => (
                      <option key={p.id} value={`db:${p.id}`}>
                        {p.name} ({kindLabel(p.kind)}){p.enabled ? '' : ' — disabled'}
                      </option>
                    ))}
                  </optgroup>
                )}
                <optgroup label="Server environment keys">
                  {(catalog.envProviders.length > 0
                    ? catalog.envProviders
                    : ['openai', 'anthropic', 'gemini', 'xai', 'openrouter', 'groq', 'deepseek'].map((k) => ({
                        kind: k,
                        label: kindLabel(k),
                        envVar: '',
                        configured: false,
                        models: [],
                        defaultModel: '',
                      }))
                  ).map((e) => (
                    <option key={e.kind} value={`env:${e.kind}`}>
                      {e.label}
                      {e.envVar ? ` · ${e.envVar}` : ''} {e.configured ? '✓' : '(not configured)'}
                    </option>
                  ))}
                </optgroup>
              </select>
            </Field>
            <Field label="Model ID" hint="Pick a discovered model or type any model string (e.g. claude-sonnet-4-5, gpt-4o, gemini-2.5-pro).">
              <BindableText value={s('model')} onChange={(v) => set({ model: v || undefined })} placeholder="provider default" />
              {providerModels.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {providerModels.slice(0, 12).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => set({ model: m })}
                      className={`rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors ${
                        s('model') === m
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              )}
            </Field>
          </>
        )}
        {mode === 'local' && (
          <>
            <Field label="Local Model Server">
              <div className="grid grid-cols-2 gap-1.5">
                {catalog.localServers.map((srv) => {
                  const active = s('provider_kind', 'ollama') === srv.kind;
                  return (
                    <button
                      key={srv.kind}
                      type="button"
                      onClick={() => set({ provider_kind: srv.kind, base_url: srv.baseUrl || undefined, model: srv.models[0] || s('model') || undefined })}
                      className={`flex items-center gap-2 rounded-md border px-2 py-1.5 text-left transition-colors ${
                        active ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]' : 'border-[var(--border-subtle)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <span className={`h-2 w-2 shrink-0 rounded-full ${srv.reachable ? 'bg-emerald-500' : 'bg-slate-400'}`} />
                      <span className="min-w-0">
                        <span className="block truncate text-[11.5px] font-semibold text-[var(--text-primary)]">{srv.label}</span>
                        <span className="block truncate text-[10px] text-[var(--text-muted)]">
                          {srv.reachable ? `${srv.models.length} model${srv.models.length === 1 ? '' : 's'}` : 'offline'}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </Field>
            <Field label="Model">
              <input
                list={modelListId}
                className={FIELD_INPUT}
                value={s('model')}
                onChange={(e) => set({ model: e.target.value || undefined })}
                placeholder="llama3.2, qwen2.5-coder:14b, …"
              />
              <datalist id={modelListId}>
                {(localServer?.models ?? []).map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </Field>
            <Field label="Base URL" hint="Override the server endpoint if it runs elsewhere.">
              <input className={FIELD_MONO} value={s('base_url', localServer?.baseUrl || '')} onChange={(e) => set({ base_url: e.target.value || undefined })} />
            </Field>
          </>
        )}
        {mode === 'cli' && (
          <>
            <Field label="Installed Agent CLI">
              <div className="grid grid-cols-2 gap-1.5">
                {catalog.clis.map((c) => {
                  const active = (s('cli_name') || s('agent_type')) === c.name;
                  return (
                    <button
                      key={c.name}
                      type="button"
                      title={c.path || (c.installed ? 'installed' : 'not detected on server PATH')}
                      onClick={() => set({ cli_name: c.name, ...(type !== 'cli_agent' ? { agent_type: c.name } : {}) })}
                      className={`flex items-center gap-2 rounded-md border px-2 py-1.5 text-left transition-colors ${
                        active ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]' : 'border-[var(--border-subtle)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <SquareTerminal className="h-3.5 w-3.5 shrink-0" style={{ color: c.installed ? '#10b981' : 'var(--text-muted)' }} />
                      <span className="min-w-0">
                        <span className="block truncate text-[11.5px] font-semibold text-[var(--text-primary)]">{c.label}</span>
                        <span className="block truncate text-[10px] text-[var(--text-muted)]">
                          {c.installed ? c.version || 'installed' : 'not detected'}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </Field>
            <Field label="Model (optional)" hint="Passed as --model / -m when the CLI supports it.">
              <BindableText value={s('model')} onChange={(v) => set({ model: v || undefined })} placeholder="CLI default" />
            </Field>
            {(s('cli_name') === 'custom' || s('cli_name') === 'agy') && (
              <>
                <Field label="Command" hint="Binary to execute (absolute path or on PATH).">
                  <input className={FIELD_MONO} value={s('custom_command')} onChange={(e) => set({ custom_command: e.target.value || undefined })} placeholder={s('cli_name') === 'agy' ? 'agy' : '/usr/local/bin/my-agent'} />
                </Field>
                <Field label="Arguments" hint="One per line. Use {{prompt}} where the full agent prompt goes (appended otherwise).">
                  <textarea
                    className={`${FIELD_MONO} resize-y`}
                    rows={3}
                    value={Array.isArray(config.custom_args) ? (config.custom_args as unknown[]).map(String).join('\n') : s('custom_args')}
                    onChange={(e) => set({ custom_args: e.target.value.split('\n').map((x) => x.trim()).filter(Boolean) })}
                    placeholder={'--headless\n{{prompt}}'}
                  />
                </Field>
              </>
            )}
          </>
        )}
      </Section>
    );
  };

  // ------------------------------------------------------------------ agent role, goal & task
  const renderAgentAnatomy = () => {
    const expected = s('expected_output', 'markdown') === 'json' ? 'json' : 'markdown';
    const taskValue = config.task !== undefined ? s('task') : s('prompt');
    const setTask = (v: string) => set(type === 'agent_task' ? { task: v, prompt: v } : { task: v });
    const activePreset = CREW_PERSONA_PRESETS.find((p) => p.role === s('role'));
    return (
      <Section title="Agent Role, Goal & Task" icon={Users} accent={color}>
        <div>
          <div className="mb-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">Persona preset</div>
          <div className="flex flex-wrap gap-1">
            {CREW_PERSONA_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                title={p.goal}
                onClick={() => {
                  set({ role: p.role, system_prompt: p.system_prompt, goal: p.goal, expected_output: p.expected_output });
                  onNotify('success', `Applied persona: ${p.name}`);
                }}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold transition-colors ${
                  activePreset?.id === p.id
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                }`}
              >
                {p.badge && <span>{p.badge}</span>}
                {p.name}
              </button>
            ))}
          </div>
        </div>
        <Field label="Agent Role">
          <BindableText value={s('role')} onChange={(v) => set({ role: v })} placeholder="e.g. Principal Software Architect" />
        </Field>
        <Field label="System Prompt / Backstory">
          <BindableText multiline rows={4} value={s('system_prompt')} onChange={(v) => set({ system_prompt: v })} placeholder="You are a meticulous… Always cite evidence…" />
        </Field>
        <Field label="Goal" hint="What does done / success look like?">
          <BindableText multiline rows={2} value={s('goal')} onChange={(v) => set({ goal: v })} placeholder="Produce a prioritized list of risks with remediation steps." />
        </Field>
        <Field label={type === 'crew_synthesizer' ? 'Synthesis Instructions' : 'Task Instructions'} hint="Click a variable pill above to bind upstream outputs.">
          <BindableText multiline rows={6} value={taskValue} onChange={setTask} placeholder="Analyze {{upstream.output}} and…" />
        </Field>
        {type === 'crew_synthesizer' && (
          <Field label="Judging Rubric" hint="How to compare, critique and merge parallel agent outputs.">
            <BindableText multiline rows={3} value={s('rubric')} onChange={(v) => set({ rubric: v || undefined })} placeholder="Score each answer on accuracy, evidence and actionability…" />
          </Field>
        )}
        {type !== 'cli_agent' && (
          <>
            <Field label="Expected Output Format">
              <Segmented
                value={expected}
                options={[
                  { value: 'markdown', label: 'Markdown / Text', icon: ScrollText },
                  { value: 'json', label: 'Structured JSON', icon: Braces },
                ]}
                onChange={(v) => set({ expected_output: v })}
              />
            </Field>
            {expected === 'json' && (
              <Field label="JSON schema / keys hint" hint="Downstream steps can read {{this_step.json.<key>}}.">
                <BindableText
                  multiline
                  mono
                  rows={4}
                  value={s('json_schema')}
                  onChange={(v) => set({ json_schema: v || undefined })}
                  placeholder={'{ "decision": "approve|reject", "risks": [string], "confidence": number }'}
                />
              </Field>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Field label={`Temperature · ${n('temperature', 0.3).toFixed(1)}`}>
                <input
                  type="range"
                  min={0}
                  max={2}
                  step={0.1}
                  value={n('temperature', 0.3)}
                  onChange={(e) => set({ temperature: Number(e.target.value) })}
                  className="w-full accent-[var(--accent)]"
                />
              </Field>
              <Field label="Max tokens">
                <input
                  type="number"
                  min={1}
                  className={FIELD_INPUT}
                  value={config.max_tokens === undefined ? '' : n('max_tokens', 0)}
                  placeholder="auto"
                  onChange={(e) => set({ max_tokens: e.target.value ? Number(e.target.value) : undefined })}
                />
              </Field>
            </div>
          </>
        )}
        <Field label="Timeout (seconds)">
          <input
            type="number"
            min={5}
            className={FIELD_INPUT}
            value={config.timeout_seconds === undefined ? '' : n('timeout_seconds', 120)}
            placeholder={type === 'cli_agent' ? '600' : '120'}
            onChange={(e) => set({ timeout_seconds: e.target.value ? Number(e.target.value) : undefined })}
          />
        </Field>
        <Toggle
          checked={b('auto_inject_upstream', true)}
          onChange={(v) => set({ auto_inject_upstream: v })}
          label="Auto-inject wired upstream outputs"
          description="Appends every connected upstream step's output to the prompt context."
        />
        {(type === 'agent_task' || type === 'crew_agent') && (
          <Toggle
            checked={b('include_brain_graph', type === 'agent_task')}
            onChange={(v) => set({ include_brain_graph: v })}
            label="Include Brain memory graph context"
            description="Adds relevant memories, entities and code-graph hits from the selected project."
          />
        )}
      </Section>
    );
  };

  // ------------------------------------------------------------------ type-specific
  const renderTypeConfig = (): ReactNode => {
    switch (type) {
      case 'db_query': {
        const connValue = s('connection_id') ? `conn:${s('connection_id')}` : s('inline_dsn') || s('db_kind') === 'postgres' || s('db_kind') === 'sqlite' ? 'inline' : 'brain';
        return (
          <Section title="Database Query" icon={Database} accent={color}>
            <Field label="Connection">
              <select
                className={FIELD_INPUT}
                value={connValue}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === 'brain') set({ db_kind: 'brain_postgres', connection_id: undefined, inline_dsn: undefined });
                  else if (v === 'inline') set({ db_kind: s('db_kind') === 'sqlite' ? 'sqlite' : 'postgres', connection_id: undefined });
                  else {
                    const c = dbConnections.find((x) => x.id === v.slice(5));
                    set({ connection_id: v.slice(5), db_kind: c?.db_kind || 'postgres', inline_dsn: undefined });
                  }
                }}
              >
                <option value="brain">Brain Postgres (Read-Only)</option>
                {dbConnections.length > 0 && (
                  <optgroup label="Saved connections">
                    {dbConnections.map((c) => (
                      <option key={c.id} value={`conn:${c.id}`}>
                        {c.name} · {c.db_kind}
                        {c.read_only ? ' (read-only)' : ''}
                      </option>
                    ))}
                  </optgroup>
                )}
                <option value="inline">Inline DSN…</option>
              </select>
            </Field>
            {connValue === 'inline' && (
              <div className="grid grid-cols-[110px_1fr] gap-2">
                <Field label="Engine">
                  <select className={FIELD_INPUT} value={s('db_kind', 'postgres')} onChange={(e) => set({ db_kind: e.target.value })}>
                    <option value="postgres">Postgres</option>
                    <option value="sqlite">SQLite</option>
                  </select>
                </Field>
                <Field label={s('db_kind') === 'sqlite' ? 'SQLite file path' : 'Postgres DSN'}>
                  <BindableText mono value={s('inline_dsn')} onChange={(v) => set({ inline_dsn: v || undefined })} placeholder={s('db_kind') === 'sqlite' ? '/data/app.db' : 'postgres://user:pass@host:5432/db'} />
                </Field>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Toggle checked={b('read_only', true)} onChange={(v) => set({ read_only: v })} label="Read-only" description="BEGIN READ ONLY txn" />
              <Field label="Max rows">
                <input type="number" min={1} max={10000} className={FIELD_INPUT} value={n('max_rows', 100)} onChange={(e) => set({ max_rows: Number(e.target.value) || 100 })} />
              </Field>
            </div>
            {!b('read_only', true) && (
              <p className="rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-1.5 text-[10.5px] text-[var(--danger)]">
                Writes enabled — requires an admin principal and can modify data.
              </p>
            )}
            <Field label="SQL Query" hint="Outputs {{this.rows}}, {{this.columns}}, {{this.row_count}}. Interpolation is applied before execution.">
              <BindableText multiline mono rows={8} value={s('sql')} onChange={(v) => set({ sql: v })} placeholder={'SELECT name, updated_at\nFROM workflows\nORDER BY updated_at DESC\nLIMIT 20'} />
            </Field>
          </Section>
        );
      }
      case 'web_search':
        return (
          <Section title="Web Search" icon={Search} accent={color}>
            <Field label="Search Engine">
              <select className={FIELD_INPUT} value={s('provider', 'auto')} onChange={(e) => set({ provider: e.target.value })}>
                <option value="auto">Auto (Zero-Key Fallback)</option>
                <option value="duckduckgo">DuckDuckGo (No Key)</option>
                <option value="tavily">Tavily</option>
                <option value="brave">Brave Search</option>
                <option value="searxng">SearXNG</option>
              </select>
            </Field>
            {s('provider') === 'searxng' && (
              <Field label="SearXNG URL">
                <input className={FIELD_MONO} value={s('searxng_url')} onChange={(e) => set({ searxng_url: e.target.value || undefined })} placeholder="http://127.0.0.1:8888" />
              </Field>
            )}
            {(s('provider') === 'tavily' || s('provider') === 'brave') && (
              <Field label="API key (optional)" hint={`Falls back to ${s('provider') === 'tavily' ? 'TAVILY_API_KEY' : 'BRAVE_API_KEY'} on the server.`}>
                <input type="password" className={FIELD_MONO} value={s('api_key')} onChange={(e) => set({ api_key: e.target.value || undefined })} placeholder="server env" />
              </Field>
            )}
            <Field label="Query">
              <BindableText value={s('query')} onChange={(v) => set({ query: v })} placeholder="latest {{input.query}} announcements" />
            </Field>
            <Field label={`Max results · ${n('max_results', 6)}`}>
              <input type="range" min={1} max={20} value={n('max_results', 6)} onChange={(e) => set({ max_results: Number(e.target.value) })} className="w-full accent-[var(--accent)]" />
            </Field>
          </Section>
        );
      case 'web_fetch':
        return (
          <Section title="Web Fetch" icon={Globe} accent={color}>
            <Field label="Target URL">
              <BindableText mono value={s('url')} onChange={(v) => set({ url: v })} placeholder="https://… or {{search.results.0.url}}" />
            </Field>
            <Field label="Max characters">
              <input type="number" min={500} step={500} className={FIELD_INPUT} value={n('max_chars', 16000)} onChange={(e) => set({ max_chars: Number(e.target.value) || 16000 })} />
            </Field>
          </Section>
        );
      case 'http_request': {
        const headers = config.headers && typeof config.headers === 'object' && !Array.isArray(config.headers) ? (config.headers as Record<string, unknown>) : {};
        const entries = Object.entries(headers);
        return (
          <Section title="HTTP Request" icon={Send} accent={color}>
            <div className="grid grid-cols-[96px_1fr] gap-2">
              <Field label="Method">
                <select className={FIELD_INPUT} value={s('method', 'GET')} onChange={(e) => set({ method: e.target.value })}>
                  {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
              </Field>
              <Field label="URL">
                <BindableText mono value={s('url')} onChange={(v) => set({ url: v })} placeholder="https://api.example.com/v1/…" />
              </Field>
            </div>
            <Field
              label="Headers"
              right={
                <button
                  type="button"
                  className={`${BTN_GHOST} !py-0.5 text-[10.5px]`}
                  onClick={() => {
                    let i = entries.length + 1;
                    while (`X-Header-${i}` in headers) i += 1;
                    set({ headers: { ...headers, [entries.length === 0 ? 'Content-Type' : `X-Header-${i}`]: entries.length === 0 ? 'application/json' : '' } });
                  }}
                >
                  <Plus className="h-3 w-3" /> Add
                </button>
              }
            >
              <div className="space-y-1.5">
                {entries.length === 0 && <p className="text-[10.5px] text-[var(--text-muted)]">No headers.</p>}
                {entries.map(([k, v], idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <input
                      className={`${FIELD_MONO} w-[40%]`}
                      value={k}
                      onChange={(e) => {
                        const next: Record<string, unknown> = {};
                        entries.forEach(([kk, vv], j) => {
                          next[j === idx ? e.target.value : kk] = vv;
                        });
                        set({ headers: next });
                      }}
                    />
                    <BindableText
                      mono
                      value={String(v ?? '')}
                      onChange={(val) => set({ headers: { ...headers, [k]: val } })}
                      placeholder="value / Bearer {{input.token}}"
                    />
                    <button
                      type="button"
                      className={BTN_GHOST}
                      onClick={() => {
                        const next = { ...headers };
                        delete next[k];
                        set({ headers: next });
                      }}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </Field>
            {s('method', 'GET') !== 'GET' && (
              <Field label="Request Body" hint="JSON or raw text — {{variables}} supported.">
                <BindableText multiline mono rows={6} value={s('body')} onChange={(v) => set({ body: v || undefined })} placeholder={'{\n  "text": "{{summarize.output}}"\n}'} />
              </Field>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Toggle checked={b('fail_on_error', true)} onChange={(v) => set({ fail_on_error: v })} label="Fail on HTTP ≥ 400" />
              <Field label="Timeout (s)">
                <input type="number" min={1} className={FIELD_INPUT} value={n('timeout_seconds', 30)} onChange={(e) => set({ timeout_seconds: Number(e.target.value) || 30 })} />
              </Field>
            </div>
          </Section>
        );
      }
      case 'mcp_tool': {
        const target = s('mcp_target') || (s('mcp_url') ? 'external' : 'local');
        return (
          <Section title="MCP Tool Call" icon={Plug} accent={color}>
            <Segmented
              value={target as 'local' | 'external'}
              options={[
                { value: 'local', label: 'Local Brain MCP', icon: Brain },
                { value: 'external', label: 'External MCP URL', icon: Link },
              ]}
              onChange={(v) => set({ mcp_target: v, ...(v === 'local' ? { mcp_url: undefined } : {}) })}
            />
            {target === 'external' && (
              <>
                <Field label="MCP Server URL">
                  <input className={FIELD_MONO} value={s('mcp_url')} onChange={(e) => set({ mcp_url: e.target.value || undefined })} placeholder="https://mcp.example.com/mcp" />
                </Field>
                <Field label="Bearer Token">
                  <input type="password" className={FIELD_MONO} value={s('bearer_token')} onChange={(e) => set({ bearer_token: e.target.value || undefined })} placeholder="optional" />
                </Field>
              </>
            )}
            <Field label="Tool Name">
              <input list={`mcp-tools-${node.key}`} className={FIELD_MONO} value={s('tool_name')} onChange={(e) => set({ tool_name: e.target.value })} placeholder="memory_recall" />
              <datalist id={`mcp-tools-${node.key}`}>
                {target === 'local' && BRAIN_MCP_TOOLS.map((t) => <option key={t} value={t} />)}
              </datalist>
            </Field>
            <Field label="Arguments (JSON)" hint="Strings inside may use {{variables}}.">
              <JsonField key={`${node.key}-args`} value={config.arguments ?? {}} onCommit={(v) => set({ arguments: v ?? {} })} rows={6} placeholder={'{ "query": "{{input.query}}", "limit": 10 }'} />
            </Field>
          </Section>
        );
      }
      case 'connector_fetch':
        return (
          <Section title="Connector Records" icon={Inbox} accent={color}>
            <Field label="Source filter">
              <Segmented
                value={(s('memory_type') || 'all') as string}
                options={[
                  { value: 'all', label: 'All' },
                  { value: 'email', label: 'Email', icon: Mail },
                  { value: 'plaud', label: 'Plaud Voice' },
                  { value: 'mcp', label: 'External MCP', icon: Plug },
                ]}
                onChange={(v) => set({ memory_type: v === 'all' ? undefined : v })}
              />
            </Field>
            <Field label="Connector">
              <select className={FIELD_INPUT} value={s('connector_id')} onChange={(e) => set({ connector_id: e.target.value || undefined })}>
                <option value="">Any connector</option>
                {connectors.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} · {c.connector_type}
                  </option>
                ))}
              </select>
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Topic">
                <BindableText value={s('topic')} onChange={(v) => set({ topic: v || undefined })} placeholder="any" />
              </Field>
              <Field label="Since (hours)">
                <input type="number" min={1} className={FIELD_INPUT} value={config.since_hours === undefined ? '' : n('since_hours', 24)} placeholder="all time" onChange={(e) => set({ since_hours: e.target.value ? Number(e.target.value) : undefined })} />
              </Field>
            </div>
            <Field label="Search keywords">
              <BindableText value={s('query')} onChange={(v) => set({ query: v || undefined })} placeholder="invoice, roadmap, {{input.query}}" />
            </Field>
            <Field label={`Limit · ${n('limit', 20)}`}>
              <input type="range" min={1} max={200} value={n('limit', 20)} onChange={(e) => set({ limit: Number(e.target.value) })} className="w-full accent-[var(--accent)]" />
            </Field>
          </Section>
        );
      case 'graph_query': {
        const hops = Math.min(3, Math.max(1, n('hops', 1)));
        const resultLimit = (value: number) => Math.min(100, Math.max(1, value));
        return (
          <Section title="Brain Graph Query" icon={Network} accent={color}>
            <Field label="Query">
              <BindableText value={s('query') || s('q')} onChange={(v) => set({ query: v })} placeholder="authentication flow" />
            </Field>
            <Field label={`Hops · ${hops}`}>
              <input type="range" min={1} max={3} value={hops} onChange={(e) => set({ hops: Number(e.target.value) })} className="w-full accent-[var(--accent)]" />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="File filter">
                <BindableText mono value={s('file_path')} onChange={(v) => set({ file_path: v || undefined })} placeholder="src/auth.rs" />
              </Field>
              <Field label="Symbol">
                <BindableText mono value={s('symbol_name')} onChange={(v) => set({ symbol_name: v || undefined })} placeholder="login_handler" />
              </Field>
            </div>
            <Field label="Limit">
              <input type="number" min={1} max={100} className={FIELD_INPUT} value={resultLimit(n('limit', 25))} onChange={(e) => set({ limit: resultLimit(Number(e.target.value) || 25) })} />
            </Field>
          </Section>
        );
      }
      case 'store_memory':
        return (
          <Section title="Store to Brain Memory" icon={Save} accent={color}>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Topic">
                <BindableText value={s('topic')} onChange={(v) => set({ topic: v || undefined })} placeholder="workflows" />
              </Field>
              <Field label="Source agent">
                <BindableText value={s('source_agent')} onChange={(v) => set({ source_agent: v || undefined })} placeholder="brain-workflow" />
              </Field>
            </div>
            <Field label="Thread title">
              <BindableText value={s('thread_title')} onChange={(v) => set({ thread_title: v || undefined })} placeholder="Daily brief {{input.date}}" />
            </Field>
            <Field label="Tags" hint="Comma separated.">
              <input
                className={FIELD_INPUT}
                value={Array.isArray(config.tags) ? (config.tags as unknown[]).map(String).join(', ') : s('tags')}
                onChange={(e) => set({ tags: e.target.value.split(',').map((t) => t.trim()).filter(Boolean) })}
                placeholder="workflow, automated"
              />
            </Field>
            <Field label="Content" hint="Defaults to the combined upstream outputs when empty.">
              <BindableText multiline rows={5} value={s('content')} onChange={(v) => set({ content: v || undefined })} placeholder="{{synthesize.output}}" />
            </Field>
          </Section>
        );
      case 'shell_cmd':
      case 'command':
        return (
          <Section title="Shell Command" icon={Terminal} accent={color}>
            <Field label="Interpreter">
              <Segmented
                value={(s('interpreter', 'sh') || 'sh') as string}
                options={[
                  { value: 'sh', label: 'sh -c' },
                  { value: 'python3', label: 'python3 -c' },
                  { value: 'node', label: 'node -e' },
                ]}
                onChange={(v) => set({ interpreter: v })}
              />
            </Field>
            <Field label="Script / Command" hint="Runs in the workspace dir with BRAIN_UPSTREAM_JSON set. Requires admin.">
              <BindableText multiline mono rows={8} value={s('command')} onChange={(v) => set({ command: v })} placeholder={s('interpreter') === 'python3' ? 'import os, json\nprint(json.loads(os.environ["BRAIN_UPSTREAM_JSON"]))' : 'git log --oneline -n 20'} />
            </Field>
            <Field label="Timeout (seconds)">
              <input type="number" min={1} className={FIELD_INPUT} value={n('timeout_seconds', 60)} onChange={(e) => set({ timeout_seconds: Number(e.target.value) || 60 })} />
            </Field>
          </Section>
        );
      case 'condition_router': {
        const op = CONDITION_OPERATORS.find((o) => o.value === s('operator', 'contains')) ?? CONDITION_OPERATORS[0];
        return (
          <Section title="Condition Router" icon={GitBranch} accent={color}>
            <Field label="Left value">
              <BindableText mono value={s('left')} onChange={(v) => set({ left: v })} placeholder="{{triage.output}}" />
            </Field>
            <Field label="Operator">
              <select className={FIELD_INPUT} value={op.value} onChange={(e) => set({ operator: e.target.value })}>
                {CONDITION_OPERATORS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </Field>
            {op.needsRight && (
              <Field label="Right value">
                <BindableText mono value={s('right')} onChange={(v) => set({ right: v })} placeholder="critical" />
              </Field>
            )}
            <div className="grid grid-cols-2 gap-2 text-[10.5px]">
              <div className="rounded-md border px-2 py-1.5" style={{ borderColor: 'rgba(16,185,129,0.35)', backgroundColor: 'rgba(16,185,129,0.08)' }}>
                <div className="font-bold text-emerald-500">● True port</div>
                <div className="text-[var(--text-secondary)]">Runs when the condition matches.</div>
              </div>
              <div className="rounded-md border px-2 py-1.5" style={{ borderColor: 'rgba(244,63,94,0.35)', backgroundColor: 'rgba(244,63,94,0.08)' }}>
                <div className="font-bold text-rose-500">● False port</div>
                <div className="text-[var(--text-secondary)]">Runs otherwise; the other branch is skipped.</div>
              </div>
            </div>
          </Section>
        );
      }
      case 'parallel_map': {
        const pm = s('mode', 'llm') || 'llm';
        return (
          <Section title="Parallel Map (Fan-out)" icon={Layers} accent={color}>
            <Field label="Items array source" hint="A JSON array or a binding like {{db_step.rows}} / {{search.results}}.">
              <BindableText mono value={s('items_source')} onChange={(v) => set({ items_source: v })} placeholder="{{db_step.rows}}" />
            </Field>
            <Field label={`Max items · ${n('max_items', 25)}`}>
              <input type="range" min={1} max={200} value={n('max_items', 25)} onChange={(e) => set({ max_items: Number(e.target.value) })} className="w-full accent-[var(--accent)]" />
            </Field>
            <Field label="Per-item mode">
              <Segmented
                value={pm as 'llm' | 'http' | 'template'}
                options={[
                  { value: 'llm', label: 'AI LLM Prompt', icon: Bot },
                  { value: 'http', label: 'HTTP Request', icon: Send },
                  { value: 'template', label: 'Template', icon: Braces },
                ]}
                onChange={(v) => set({ mode: v })}
              />
            </Field>
            {pm === 'llm' && (
              <Field label="Per-item prompt" hint="Use {{item}}, {{item.field}} and {{index}}.">
                <BindableText multiline rows={5} value={s('prompt')} onChange={(v) => set({ prompt: v })} placeholder="Classify this record and explain why: {{item}}" />
              </Field>
            )}
            {pm === 'http' && (
              <div className="grid grid-cols-[96px_1fr] gap-2">
                <Field label="Method">
                  <select className={FIELD_INPUT} value={s('method', 'GET')} onChange={(e) => set({ method: e.target.value })}>
                    {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </Field>
                <Field label="URL template">
                  <BindableText mono value={s('url')} onChange={(v) => set({ url: v })} placeholder="https://api.example.com/items/{{item.id}}" />
                </Field>
              </div>
            )}
            {(pm === 'template' || pm === 'http') && (
              <Field label={pm === 'http' ? 'Body template (optional)' : 'Per-item template'}>
                <BindableText multiline mono rows={4} value={s('template')} onChange={(v) => set({ template: v || undefined })} placeholder="- **{{item.name}}** ({{index}})" />
              </Field>
            )}
          </Section>
        );
      }
      case 'transform_json': {
        const tm = s('mode', 'template') || 'template';
        return (
          <Section title="Transform" icon={Braces} accent={color}>
            <Segmented
              value={tm as 'template' | 'extract_path' | 'parse_json'}
              options={[
                { value: 'template', label: 'Render Template', icon: ScrollText },
                { value: 'extract_path', label: 'Extract JSON Path', icon: Route },
                { value: 'parse_json', label: 'Parse JSON', icon: FileJson },
              ]}
              onChange={(v) => set({ mode: v })}
            />
            {tm === 'template' && (
              <Field label="Markdown / Text template">
                <BindableText multiline mono rows={8} value={s('template')} onChange={(v) => set({ template: v })} placeholder={'# Report\n\n{{analyst.output}}\n\nRows: {{db_step.row_count}}'} />
              </Field>
            )}
            {tm !== 'template' && (
              <Field label="Source" hint="Defaults to the first upstream step's output.">
                <BindableText mono value={s('source')} onChange={(v) => set({ source: v || undefined })} placeholder="{{agent1.output}}" />
              </Field>
            )}
            {tm === 'extract_path' && (
              <Field label="JSON path" hint="Dot path, e.g. results.0.url or json.decision">
                <BindableText mono value={s('path')} onChange={(v) => set({ path: v })} placeholder="json.decision" />
              </Field>
            )}
          </Section>
        );
      }
      default:
        return null;
    }
  };

  // ------------------------------------------------------------------ test runner
  const mockText = mockTexts[node.key] ?? null;
  const runTest = async () => {
    const key = node.key;
    let mock: Record<string, unknown> = {};
    const text = mockText ?? buildMockSeed();
    try {
      mock = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      onNotify('error', 'Sample upstream JSON is invalid.');
      setShowMock(true);
      return;
    }
    let input: Record<string, unknown> = {};
    try {
      input = testInput.trim() ? (JSON.parse(testInput) as Record<string, unknown>) : {};
    } catch {
      onNotify('error', 'Run input JSON is invalid.');
      return;
    }
    setTab('test');
    setTests((prev) => ({ ...prev, [key]: { loading: true, response: prev[key]?.response ?? null, error: null, at: Date.now() } }));
    const payload: TestWorkflowStepRequest = {
      node: { ...node, depends_on: [...ancestors.direct] },
      mock_upstream: mock,
      input,
      prompt: testPrompt || undefined,
      project_id: props.selectedProjectId || null,
      workspace_id: props.selectedWorkspaceId || null,
      default_provider_id: defaults.providerId || null,
      default_model: defaults.model || undefined,
      default_agent_cli: defaults.agentCli || undefined,
    };
    try {
      const res = await api.testWorkflowStep(payload);
      setTests((prev) => ({ ...prev, [key]: { loading: false, response: res, error: null, at: Date.now() } }));
      if (res.ok) onNotify('success', `Step "${node.title || key}" passed in ${formatDuration(res.duration_ms)}.`);
      else onNotify('error', `Step test failed: ${res.error || 'unknown error'}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setTests((prev) => ({ ...prev, [key]: { loading: false, response: null, error: msg, at: Date.now() } }));
      onNotify('error', `Step test failed: ${msg}`);
    }
  };

  const typeOptions = STEP_CATEGORIES.map((cat) => ({
    cat,
    types: Object.values(STEP_TYPE_CATALOG).filter((d) => d.category === cat.id),
  }));

  const changeType = (nextType: string) => {
    if (nextType === type) return;
    const nextMeta = getStepTypeMeta(nextType);
    const fresh: Record<string, unknown> = JSON.parse(JSON.stringify(nextMeta?.defaultConfig ?? {}));
    if (AI_STEP_TYPES.has(nextType) && isAi) {
      for (const k of AGENT_CARRY_KEYS) if (config[k] !== undefined) fresh[k] = config[k];
      if (nextType === 'agent_task' && fresh.task !== undefined) fresh.prompt = fresh.task;
    }
    const nodePatch: Partial<WorkflowNodeSpec> = { node_type: nextType };
    if (!node.title || node.title === meta?.label) nodePatch.title = nextMeta?.label || node.title;
    onReplaceConfig(node.key, fresh, nodePatch);
  };

  const commitKey = () => {
    const next = keyDraft.trim();
    if (!next || next === node.key) {
      setKeyDraft(node.key);
      return;
    }
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(next)) {
      onNotify('error', 'Step key must start with a letter and contain only letters, digits and underscores.');
      setKeyDraft(node.key);
      return;
    }
    if (!onRenameKey(node.key, next)) setKeyDraft(node.key);
  };

  const upstreamGroups = [
    ...ancestors.direct.map((k) => ({ key: k, direct: true })),
    ...ancestors.transitive.map((k) => ({ key: k, direct: false })),
  ];

  return (
    <BindContext.Provider value={bindCtx}>
      <div className="flex h-full min-h-0 flex-col bg-[var(--bg-surface)]">
        {/* Header */}
        <div className="shrink-0 border-b border-[var(--border-subtle)] px-4 pt-3 pb-2.5" style={{ background: `linear-gradient(180deg, ${tint(color, 8)}, transparent)` }}>
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border" style={{ backgroundColor: tint(color, 16), borderColor: tint(color, 36), color }}>
              <StepTypeIcon nodeType={type} className="h-[18px] w-[18px]" />
            </span>
            <div className="min-w-0 flex-1">
              <input
                value={node.title}
                onChange={(e) => onPatchNode(node.key, { title: e.target.value })}
                className="w-full min-w-0 rounded bg-transparent px-1 -mx-1 text-sm font-semibold text-[var(--text-primary)] outline-none hover:bg-[var(--bg-subtle)] focus:bg-[var(--bg-subtle)] focus:ring-2 focus:ring-[var(--accent-soft)]"
                placeholder="Step title"
              />
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] pl-1.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                  <Variable className="h-3 w-3 text-[var(--text-muted)]" />
                  <input
                    value={keyDraft}
                    onChange={(e) => setKeyDraft(e.target.value)}
                    onBlur={commitKey}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                      if (e.key === 'Escape') {
                        setKeyDraft(node.key);
                        (e.target as HTMLInputElement).blur();
                      }
                    }}
                    title="Step key (used in {{key.output}} bindings). Renaming updates bindings."
                    className="w-[120px] bg-transparent py-0.5 pr-1.5 outline-none"
                  />
                </span>
                <select
                  value={type}
                  onChange={(e) => changeType(e.target.value)}
                  className="rounded border px-1.5 py-0.5 text-[10.5px] font-semibold outline-none"
                  style={{ color, borderColor: tint(color, 36), backgroundColor: tint(color, 10) }}
                  title="Change step type"
                >
                  {typeOptions.map(({ cat, types }) => (
                    <optgroup key={cat.id} label={cat.label}>
                      {types.map((t) => (
                        <option key={t.type} value={t.type}>
                          {t.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                  {!STEP_TYPE_CATALOG[type] && <option value={type}>{type}</option>}
                </select>
                {runNode && <StatusBadge status={runNode.status} />}
              </div>
            </div>
            <div className="flex shrink-0 items-center">
              <button type="button" className={BTN_GHOST} onClick={() => onDuplicateNode(node.key)} title="Duplicate step (Ctrl+D)">
                <Copy className="h-3.5 w-3.5" />
              </button>
              <button type="button" className={`${BTN_GHOST} hover:!text-[var(--danger)]`} onClick={() => onDeleteNode(node.key)} title="Delete step (Del)">
                <Trash2 className="h-3.5 w-3.5" />
              </button>
              <button type="button" className={BTN_GHOST} onClick={onClose} title="Collapse inspector">
                <PanelRightClose className="h-4 w-4" />
              </button>
            </div>
          </div>
          {meta?.description && <p className="mt-2 line-clamp-2 text-[11px] leading-snug text-[var(--text-muted)]">{meta.description}</p>}
          <div className="mt-2.5 flex gap-1">
            {(
              [
                { id: 'configure', label: 'Configure', icon: SlidersHorizontal },
                { id: 'test', label: 'Test Step', icon: FlaskConical },
                { id: 'run', label: 'Last Run', icon: Activity },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  tab === t.id ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)] border border-[var(--border-subtle)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)] border border-transparent'
                }`}
              >
                <t.icon className="h-3 w-3" />
                {t.label}
                {t.id === 'test' && testState?.response && (
                  <span className={`h-1.5 w-1.5 rounded-full ${testState.response.ok ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                )}
                {t.id === 'run' && runNode && <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: STATUS_STYLES[statusTone(runNode.status)].fg }} />}
              </button>
            ))}
          </div>
        </div>

        {/* Variable binding bar */}
        {tab === 'configure' && (
          <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2">
            <div className="mb-1 flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
              <Variable className="h-3 w-3" /> Variables · click to insert at cursor
            </div>
            <div className="flex max-h-[104px] flex-wrap gap-1 overflow-y-auto pr-1">
              {upstreamGroups.length === 0 && (
                <span className="text-[10.5px] text-[var(--text-muted)]">Wire an upstream step into this one to bind its outputs.</span>
              )}
              {upstreamGroups.flatMap(({ key: k, direct }) => {
                const up = nodes.find((x) => x.key === k);
                const c = stepColor(up?.node_type || '');
                return pillsFor(k).map((p) => (
                  <button
                    key={`${k}-${p}`}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => insertVariable(p)}
                    title={`${up?.title || k}${direct ? ' (direct upstream)' : ' (ancestor)'}`}
                    className={`rounded-full border px-1.5 py-[1px] font-mono text-[10px] transition-colors hover:brightness-110 ${direct ? '' : 'opacity-75'}`}
                    style={{ color: c, borderColor: tint(c, 40), backgroundColor: tint(c, 10) }}
                  >
                    {p}
                  </button>
                ));
              })}
              {['{{prompt}}', '{{input.query}}', ...(type === 'parallel_map' ? ['{{item}}', '{{index}}', '{{item.name}}'] : [])].map((p) => (
                <button
                  key={p}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertVariable(p)}
                  className="rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-[1px] font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  {p}
                </button>
              ))}
            </div>
          </div>
        )}

        <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto">
          {tab === 'configure' && (
            <>
              {usesExecutor && renderExecutor()}
              {isAi && renderAgentAnatomy()}
              {renderTypeConfig()}
              {!isAi && !renderTypeConfig() && (
                <Section title="Raw Config" icon={Code} accent={color}>
                  <JsonField key={`${node.key}-raw`} value={config} onCommit={(v) => onReplaceConfig(node.key, (v as Record<string, unknown>) ?? {})} rows={10} />
                </Section>
              )}
              <Section title="Advanced · Raw JSON Config" icon={Code} accent={color} defaultOpen={false}>
                <JsonField key={`${node.key}-adv-${JSON.stringify(config).length}`} value={config} onCommit={(v) => onReplaceConfig(node.key, (v as Record<string, unknown>) ?? {})} rows={10} />
              </Section>
            </>
          )}

          {tab === 'test' && (
            <div className="space-y-3 p-4">
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 space-y-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                  <FlaskConical className="h-3.5 w-3.5 text-[var(--accent)]" /> Run this step in isolation
                </div>
                <p className="text-[10.5px] leading-snug text-[var(--text-muted)]">
                  Upstream outputs are mocked{runNodesByKey.size > 0 ? ' — seeded from the active run' : ' with sample values'}. Edit them to try different inputs.
                </p>
                <Field label="Run prompt ({{prompt}})">
                  <input className={FIELD_INPUT} value={testPrompt} onChange={(e) => setTestPrompt(e.target.value)} placeholder="optional" />
                </Field>
                <Field label="Run input JSON ({{input.*}})">
                  <textarea className={`${FIELD_MONO} resize-y`} rows={3} value={testInput} onChange={(e) => setTestInput(e.target.value)} spellCheck={false} />
                </Field>
                <button type="button" className={`${BTN_GHOST} !px-0`} onClick={() => setShowMock((v) => !v)}>
                  {showMock ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  Sample upstream outputs ({ancestors.direct.length + ancestors.transitive.length})
                </button>
                {showMock && (
                  <div className="space-y-1.5">
                    <textarea
                      className={`${FIELD_MONO} resize-y`}
                      rows={8}
                      spellCheck={false}
                      value={mockText ?? buildMockSeed()}
                      onChange={(e) => setMockTexts((prev) => ({ ...prev, [node.key]: e.target.value }))}
                    />
                    <button type="button" className={`${BTN_GHOST} text-[10.5px]`} onClick={() => setMockTexts((prev) => ({ ...prev, [node.key]: buildMockSeed() }))}>
                      Reset from {runNodesByKey.size > 0 ? 'active run' : 'samples'}
                    </button>
                  </div>
                )}
              </div>
              {testState?.loading && (
                <div className="flex items-center gap-2 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2.5 text-xs text-[var(--text-primary)]">
                  <LoaderCircle className="h-4 w-4 animate-spin text-[var(--accent)]" /> Executing step on the server…
                </div>
              )}
              {testState?.error && !testState.loading && (
                <div className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-2.5 text-xs text-[var(--danger)] break-words">{testState.error}</div>
              )}
              {testState?.response && !testState.loading && (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge status={testState.response.ok ? 'completed' : 'failed'} />
                    <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                      <Zap className="h-3 w-3" /> {formatDuration(testState.response.duration_ms)}
                    </span>
                    <span className="text-[10.5px] text-[var(--text-muted)]">{new Date(testState.at).toLocaleTimeString()}</span>
                    <button
                      type="button"
                      className={`${BTN_GHOST} ml-auto !py-0.5 text-[10.5px]`}
                      onClick={() => {
                        void navigator.clipboard?.writeText(safeStringify(testState.response?.output ?? {}));
                        onNotify('success', 'Output copied');
                      }}
                    >
                      <ClipboardCopy className="h-3 w-3" /> Copy
                    </button>
                  </div>
                  {testState.response.error && (
                    <div className="rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-2 text-[11.5px] text-[var(--danger)] break-words whitespace-pre-wrap">{testState.response.error}</div>
                  )}
                  <OutputView output={testState.response.output} />
                  {testState.response.logs && (
                    <details className="rounded-md border border-[var(--border-subtle)]">
                      <summary className="cursor-pointer px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">Logs</summary>
                      <pre className="max-h-60 overflow-auto whitespace-pre-wrap border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[10.5px] text-[var(--text-secondary)]">{testState.response.logs}</pre>
                    </details>
                  )}
                  {testState.response.resolved_config && (
                    <details className="rounded-md border border-[var(--border-subtle)]">
                      <summary className="cursor-pointer px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">Resolved config (after interpolation)</summary>
                      <pre className="max-h-60 overflow-auto border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[10.5px] text-[var(--text-secondary)]">{safeStringify(testState.response.resolved_config)}</pre>
                    </details>
                  )}
                </div>
              )}
              {!testState && (
                <p className="text-center text-[11px] text-[var(--text-muted)] py-4">No test run yet for this step.</p>
              )}
            </div>
          )}

          {tab === 'run' && (
            <div className="space-y-3 p-4">
              {!runNode && (
                <div className="rounded-lg border border-dashed border-[var(--border-strong)] p-4 text-center text-xs text-[var(--text-muted)]">
                  This step has no execution in the selected run yet. Run the workflow to see live output here.
                </div>
              )}
              {runNode && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge status={runNode.status} />
                    <span className="text-[11px] text-[var(--text-secondary)]">{formatDuration(runNodeDurationMs(runNode))}</span>
                    {runNode.graph_hits > 0 && <span className="ui-badge !text-[10px]">{runNode.graph_hits} graph hits</span>}
                  </div>
                  {runNode.error && (
                    <div className="rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-2 text-[11.5px] text-[var(--danger)] whitespace-pre-wrap break-words">{runNode.error}</div>
                  )}
                  <OutputView output={runNode.output_data} />
                  {runNode.input_data && Object.keys(runNode.input_data).length > 0 && (
                    <details className="rounded-md border border-[var(--border-subtle)]">
                      <summary className="cursor-pointer px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">Input data</summary>
                      <pre className="max-h-60 overflow-auto border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[10.5px] text-[var(--text-secondary)]">{safeStringify(runNode.input_data)}</pre>
                    </details>
                  )}
                  {runNode.logs && (
                    <details className="rounded-md border border-[var(--border-subtle)]" open>
                      <summary className="cursor-pointer px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">Logs</summary>
                      <pre className="max-h-60 overflow-auto whitespace-pre-wrap border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[10.5px] text-[var(--text-secondary)]">{runNode.logs}</pre>
                    </details>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Footer: test runner */}
        <div className="shrink-0 flex items-center gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
          <button type="button" className={`${BTN_PRIMARY} flex-1`} onClick={() => void runTest()} disabled={testState?.loading}>
            {testState?.loading ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
            {testState?.loading ? 'Testing…' : 'Test Step'}
          </button>
          {type === 'db_query' && b('read_only', true) && (
            <span className="inline-flex items-center gap-1 text-[10.5px] text-emerald-500" title="Read-only transaction">
              <ShieldCheck className="h-3.5 w-3.5" /> Safe
            </span>
          )}
        </div>
      </div>
    </BindContext.Provider>
  );
}

export default WorkflowStepInspector;
