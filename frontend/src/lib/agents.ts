import type { WorkspaceId } from '../types/api';

export interface AgentMeta {
  id: string;
  label: string;
  shortLabel: string;
  bg: string;
  border: string;
  text: string;
  dot: string;
  hex: string;
}

const AGENT_MAP: Record<string, AgentMeta> = {
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    shortLabel: 'AGY',
    bg: 'bg-sky-50 dark:bg-sky-500/14',
    border: 'border-sky-200 dark:border-sky-400/30',
    text: 'text-sky-700 dark:text-sky-300',
    dot: 'bg-sky-500 dark:bg-sky-400',
    hex: '#0284c7',
  },
  chatgpt: {
    id: 'chatgpt',
    label: 'ChatGPT',
    shortLabel: 'GPT',
    bg: 'bg-emerald-50 dark:bg-emerald-500/14',
    border: 'border-emerald-200 dark:border-emerald-400/30',
    text: 'text-emerald-700 dark:text-emerald-300',
    dot: 'bg-emerald-500 dark:bg-emerald-400',
    hex: '#059669',
  },
  grok: {
    id: 'grok',
    label: 'Grok',
    shortLabel: 'GRK',
    bg: 'bg-amber-50 dark:bg-amber-500/14',
    border: 'border-amber-200 dark:border-amber-400/30',
    text: 'text-amber-800 dark:text-amber-300',
    dot: 'bg-amber-500 dark:bg-amber-400',
    hex: '#d97706',
  },
  claude: {
    id: 'claude',
    label: 'Claude',
    shortLabel: 'CLD',
    bg: 'bg-violet-50 dark:bg-violet-500/14',
    border: 'border-violet-200 dark:border-violet-400/30',
    text: 'text-violet-700 dark:text-violet-300',
    dot: 'bg-violet-500 dark:bg-violet-400',
    hex: '#7c3aed',
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    shortLabel: 'CC',
    bg: 'bg-violet-50 dark:bg-violet-500/14',
    border: 'border-violet-200 dark:border-violet-400/30',
    text: 'text-violet-700 dark:text-violet-300',
    dot: 'bg-violet-500 dark:bg-violet-400',
    hex: '#7c3aed',
  },
  'claude-desktop': {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    shortLabel: 'CD',
    bg: 'bg-purple-50 dark:bg-purple-500/14',
    border: 'border-purple-200 dark:border-purple-400/30',
    text: 'text-purple-700 dark:text-purple-300',
    dot: 'bg-purple-500 dark:bg-purple-400',
    hex: '#9333ea',
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    shortLabel: 'CUR',
    bg: 'bg-indigo-50 dark:bg-indigo-500/14',
    border: 'border-indigo-200 dark:border-indigo-400/30',
    text: 'text-indigo-700 dark:text-indigo-300',
    dot: 'bg-indigo-500 dark:bg-indigo-400',
    hex: '#4f46e5',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    shortLabel: 'OPC',
    bg: 'bg-cyan-50 dark:bg-cyan-500/14',
    border: 'border-cyan-200 dark:border-cyan-400/30',
    text: 'text-cyan-700 dark:text-cyan-300',
    dot: 'bg-cyan-500 dark:bg-cyan-400',
    hex: '#0891b2',
  },
  copilot: {
    id: 'copilot',
    label: 'GitHub Copilot',
    shortLabel: 'CPL',
    bg: 'bg-emerald-50 dark:bg-emerald-500/14',
    border: 'border-emerald-200 dark:border-emerald-400/30',
    text: 'text-emerald-700 dark:text-emerald-300',
    dot: 'bg-emerald-600 dark:bg-emerald-400',
    hex: '#10b981',
  },
  windsurf: {
    id: 'windsurf',
    label: 'Windsurf',
    shortLabel: 'WSF',
    bg: 'bg-teal-50 dark:bg-teal-500/14',
    border: 'border-teal-200 dark:border-teal-400/30',
    text: 'text-teal-700 dark:text-teal-300',
    dot: 'bg-teal-500 dark:bg-teal-400',
    hex: '#0d9488',
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    shortLabel: 'CDX',
    bg: 'bg-lime-50 dark:bg-lime-500/14',
    border: 'border-lime-300 dark:border-lime-400/30',
    text: 'text-lime-800 dark:text-lime-300',
    dot: 'bg-lime-600 dark:bg-lime-400',
    hex: '#65a30d',
  },
  'gemini-cli': {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    shortLabel: 'GEM',
    bg: 'bg-blue-50 dark:bg-blue-500/14',
    border: 'border-blue-200 dark:border-blue-400/30',
    text: 'text-blue-700 dark:text-blue-300',
    dot: 'bg-blue-500 dark:bg-blue-400',
    hex: '#2563eb',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini',
    shortLabel: 'GEM',
    bg: 'bg-blue-50 dark:bg-blue-500/14',
    border: 'border-blue-200 dark:border-blue-400/30',
    text: 'text-blue-700 dark:text-blue-300',
    dot: 'bg-blue-500 dark:bg-blue-400',
    hex: '#2563eb',
  },
  'm365-email': {
    id: 'm365-email',
    label: 'M365 Outlook',
    shortLabel: 'M365',
    bg: 'bg-blue-50 dark:bg-blue-500/15',
    border: 'border-blue-200 dark:border-blue-400/35',
    text: 'text-blue-800 dark:text-blue-200',
    dot: 'bg-blue-600 dark:bg-blue-400',
    hex: '#0078d4',
  },
  gmail: {
    id: 'gmail',
    label: 'Gmail',
    shortLabel: 'GML',
    bg: 'bg-rose-50 dark:bg-rose-500/14',
    border: 'border-rose-200 dark:border-rose-400/30',
    text: 'text-rose-700 dark:text-rose-300',
    dot: 'bg-rose-500 dark:bg-rose-400',
    hex: '#e11d48',
  },
  plaud: {
    id: 'plaud',
    label: 'Plaud Note',
    shortLabel: 'PLD',
    bg: 'bg-fuchsia-50 dark:bg-fuchsia-500/14',
    border: 'border-fuchsia-200 dark:border-fuchsia-400/30',
    text: 'text-fuchsia-700 dark:text-fuchsia-300',
    dot: 'bg-fuchsia-500 dark:bg-fuchsia-400',
    hex: '#c026d3',
  },
  system: {
    id: 'system',
    label: 'System',
    shortLabel: 'SYS',
    bg: 'bg-slate-100 dark:bg-zinc-500/15',
    border: 'border-slate-200 dark:border-zinc-500/30',
    text: 'text-slate-700 dark:text-zinc-300',
    dot: 'bg-slate-500 dark:bg-zinc-400',
    hex: '#64748b',
  },
  unknown: {
    id: 'unknown',
    label: 'Unknown',
    shortLabel: 'UNK',
    bg: 'bg-slate-100 dark:bg-zinc-500/15',
    border: 'border-slate-200 dark:border-zinc-500/30',
    text: 'text-slate-700 dark:text-zinc-300',
    dot: 'bg-slate-400 dark:bg-zinc-400',
    hex: '#64748b',
  },
};

export const KNOWN_AGENTS = [
  'antigravity',
  'chatgpt',
  'grok',
  'claude',
  'claude-code',
  'claude-desktop',
  'cursor',
  'opencode',
  'windsurf',
  'codex',
  'gemini-cli',
  'copilot',
  'm365-email',
] as const;

export function getAgentMeta(agent?: string | null): AgentMeta {
  const key = (agent || 'unknown').trim().toLowerCase();
  if (AGENT_MAP[key]) return AGENT_MAP[key];
  if (key.includes('m365') || key.includes('outlook') || key.includes('office')) {
    return AGENT_MAP['m365-email'];
  }
  if (key.includes('gmail')) return AGENT_MAP.gmail;
  if (key.includes('imap') || key.includes('email') || key.includes('mail')) {
    return {
      ...AGENT_MAP['m365-email'],
      id: key,
      label: 'Email',
      shortLabel: 'EML',
    };
  }
  if (key.includes('plaud')) return AGENT_MAP.plaud;
  if (key.includes('antigravity') || key.includes('agy')) return AGENT_MAP.antigravity;
  if (key.includes('chatgpt') || key.includes('openai') || key.includes('gpt')) return AGENT_MAP.chatgpt;
  if (key.includes('grok') || key.includes('xai')) return AGENT_MAP.grok;
  if (key.includes('claude')) {
    if (key.includes('code')) return AGENT_MAP['claude-code'];
    if (key.includes('desktop')) return AGENT_MAP['claude-desktop'];
    return AGENT_MAP.claude;
  }
  if (key.includes('cursor')) return AGENT_MAP.cursor;
  if (key.includes('opencode')) return AGENT_MAP.opencode;
  if (key.includes('copilot')) return AGENT_MAP.copilot;
  if (key.includes('windsurf')) return AGENT_MAP.windsurf;
  if (key.includes('codex')) return AGENT_MAP.codex;
  if (key.includes('gemini')) return AGENT_MAP['gemini-cli'];
  return {
    ...AGENT_MAP.unknown,
    id: key || 'unknown',
    label: agent && agent.trim() ? agent.trim() : 'Unknown',
    shortLabel: (agent || 'UNK').slice(0, 3).toUpperCase(),
  };
}

export interface NodeTypeStyle {
  type: string;
  label: string;
  color: string;
  bg: string;
  border: string;
  text: string;
}

export const NODE_TYPE_STYLES: Record<string, NodeTypeStyle> = {
  topic: {
    type: 'topic',
    label: 'Topic',
    color: '#4f46e5',
    bg: 'bg-indigo-50 dark:bg-indigo-500/15',
    border: 'border-indigo-200 dark:border-indigo-400/35',
    text: 'text-indigo-700 dark:text-indigo-300',
  },
  entity: {
    type: 'entity',
    label: 'Entity',
    color: '#0284c7',
    bg: 'bg-sky-50 dark:bg-sky-500/15',
    border: 'border-sky-200 dark:border-sky-400/35',
    text: 'text-sky-700 dark:text-sky-300',
  },
  project: {
    type: 'project',
    label: 'Project',
    color: '#059669',
    bg: 'bg-emerald-50 dark:bg-emerald-500/15',
    border: 'border-emerald-200 dark:border-emerald-400/35',
    text: 'text-emerald-700 dark:text-emerald-300',
  },
  decision: {
    type: 'decision',
    label: 'Decision',
    color: '#d97706',
    bg: 'bg-amber-50 dark:bg-amber-500/15',
    border: 'border-amber-200 dark:border-amber-400/35',
    text: 'text-amber-800 dark:text-amber-300',
  },
  person: {
    type: 'person',
    label: 'Person',
    color: '#db2777',
    bg: 'bg-pink-50 dark:bg-pink-500/15',
    border: 'border-pink-200 dark:border-pink-400/35',
    text: 'text-pink-700 dark:text-pink-300',
  },
  concept: {
    type: 'concept',
    label: 'Concept',
    color: '#7c3aed',
    bg: 'bg-violet-50 dark:bg-violet-500/15',
    border: 'border-violet-200 dark:border-violet-400/35',
    text: 'text-violet-700 dark:text-violet-300',
  },
  tool: {
    type: 'tool',
    label: 'Tool',
    color: '#ea580c',
    bg: 'bg-orange-50 dark:bg-orange-500/15',
    border: 'border-orange-200 dark:border-orange-400/35',
    text: 'text-orange-700 dark:text-orange-300',
  },
  service: {
    type: 'service',
    label: 'Service',
    color: '#e11d48',
    bg: 'bg-rose-50 dark:bg-rose-500/15',
    border: 'border-rose-200 dark:border-rose-400/35',
    text: 'text-rose-700 dark:text-rose-300',
  },
  agent: {
    type: 'agent',
    label: 'Agent',
    color: '#2563eb',
    bg: 'bg-blue-50 dark:bg-blue-500/15',
    border: 'border-blue-200 dark:border-blue-400/35',
    text: 'text-blue-700 dark:text-blue-300',
  },
  thread: {
    type: 'thread',
    label: 'Thread',
    color: '#0d9488',
    bg: 'bg-teal-50 dark:bg-teal-500/15',
    border: 'border-teal-200 dark:border-teal-400/35',
    text: 'text-teal-700 dark:text-teal-300',
  },
  date: {
    type: 'date',
    label: 'Date',
    color: '#64748b',
    bg: 'bg-slate-100 dark:bg-zinc-500/15',
    border: 'border-slate-200 dark:border-zinc-400/35',
    text: 'text-slate-700 dark:text-zinc-300',
  },
  code_file: {
    type: 'code_file',
    label: 'Code File',
    color: '#0891b2',
    bg: 'bg-cyan-50 dark:bg-cyan-500/15',
    border: 'border-cyan-200 dark:border-cyan-400/35',
    text: 'text-cyan-700 dark:text-cyan-300',
  },
  code_symbol: {
    type: 'code_symbol',
    label: 'Code Symbol',
    color: '#65a30d',
    bg: 'bg-lime-50 dark:bg-lime-500/15',
    border: 'border-lime-300 dark:border-lime-400/35',
    text: 'text-lime-800 dark:text-lime-300',
  },
  workspace: {
    type: 'workspace',
    label: 'Workspace',
    color: '#059669',
    bg: 'bg-emerald-50 dark:bg-emerald-500/15',
    border: 'border-emerald-200 dark:border-emerald-400/35',
    text: 'text-emerald-700 dark:text-emerald-300',
  },
  task_run: {
    type: 'task_run',
    label: 'Task Run',
    color: '#d97706',
    bg: 'bg-amber-50 dark:bg-amber-500/15',
    border: 'border-amber-200 dark:border-amber-400/35',
    text: 'text-amber-800 dark:text-amber-300',
  },
  email: {
    type: 'email',
    label: 'Email',
    color: '#0078d4',
    bg: 'bg-blue-50 dark:bg-blue-500/15',
    border: 'border-blue-200 dark:border-blue-400/35',
    text: 'text-blue-700 dark:text-blue-300',
  },
  plaud: {
    type: 'plaud',
    label: 'Plaud',
    color: '#c026d3',
    bg: 'bg-fuchsia-50 dark:bg-fuchsia-500/15',
    border: 'border-fuchsia-200 dark:border-fuchsia-400/35',
    text: 'text-fuchsia-700 dark:text-fuchsia-300',
  },
  mcp_source: {
    type: 'mcp_source',
    label: 'MCP Source',
    color: '#9333ea',
    bg: 'bg-purple-50 dark:bg-purple-500/15',
    border: 'border-purple-200 dark:border-purple-400/35',
    text: 'text-purple-700 dark:text-purple-300',
  },
};

export const ALL_NODE_TYPES = Object.keys(NODE_TYPE_STYLES);

export function getNodeTypeStyle(nodeType?: string | null): NodeTypeStyle {
  const key = (nodeType || 'entity').toLowerCase();
  return (
    NODE_TYPE_STYLES[key] || {
      type: key,
      label: key.charAt(0).toUpperCase() + key.slice(1),
      color: '#64748b',
      bg: 'bg-slate-100 dark:bg-zinc-500/15',
      border: 'border-slate-200 dark:border-zinc-500/35',
      text: 'text-slate-700 dark:text-zinc-300',
    }
  );
}

export interface WorkspaceSectionMeta {
  id: WorkspaceId;
  group: 'Overview' | 'Memory' | 'Build & Automate' | 'Integrations';
  title: string;
  subtitle: string;
}

export const WORKSPACE_META: Record<WorkspaceId, WorkspaceSectionMeta> = {
  dashboard: {
    id: 'dashboard',
    group: 'Overview',
    title: 'Dashboard',
    subtitle: 'Executive digest, active goals, recent decisions & connected feeds',
  },
  search: {
    id: 'search',
    group: 'Overview',
    title: 'Search',
    subtitle: 'Hybrid semantic, keyword & knowledge graph retrieval',
  },
  threads: {
    id: 'threads',
    group: 'Memory',
    title: 'Conversations',
    subtitle: 'Cross-agent threads, rolling handoff briefs & turn streams',
  },
  timeline: {
    id: 'timeline',
    group: 'Memory',
    title: 'Timeline',
    subtitle: 'Activity calendar & chronological topic history',
  },
  graph: {
    id: 'graph',
    group: 'Memory',
    title: 'Knowledge Graph',
    subtitle: 'Interactive entity, decision & code dependency map',
  },
  projects: {
    id: 'projects',
    group: 'Build & Automate',
    title: 'Workspaces & Code',
    subtitle: 'Projects, multi-machine code snapshots & AST symbol index',
  },
  workflows: {
    id: 'workflows',
    group: 'Build & Automate',
    title: 'Workflows & Agents',
    subtitle: 'Visual TaskGraph pipelines, remote agent runs & schedules',
  },
  connectors: {
    id: 'connectors',
    group: 'Integrations',
    title: 'Email & Connectors',
    subtitle: 'Microsoft 365 OAuth, Gmail, IMAP, Plaud & MCP ingestion',
  },
  'import-export': {
    id: 'import-export',
    group: 'Integrations',
    title: 'Import & Backup',
    subtitle: 'Import ChatGPT, Claude, Grok or Markdown & export snapshots',
  },
  analytics: {
    id: 'analytics',
    group: 'Integrations',
    title: 'Analytics',
    subtitle: 'Usage breakdown, embedding health & live WebSocket events',
  },
  setup: {
    id: 'setup',
    group: 'Integrations',
    title: 'Agent Setup',
    subtitle: 'One-click MCP configs, CLI installers & API keys for 11 agents',
  },
};

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function formatDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatNumber(n?: number | null): string {
  if (n === undefined || n === null || Number.isNaN(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}
