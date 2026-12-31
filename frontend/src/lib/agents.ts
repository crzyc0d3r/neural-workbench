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
    bg: 'bg-cyan-500/12',
    border: 'border-cyan-400/30',
    text: 'text-cyan-300',
    dot: 'bg-cyan-400',
    hex: '#22d3ee',
  },
  chatgpt: {
    id: 'chatgpt',
    label: 'ChatGPT',
    shortLabel: 'GPT',
    bg: 'bg-emerald-500/12',
    border: 'border-emerald-400/30',
    text: 'text-emerald-300',
    dot: 'bg-emerald-400',
    hex: '#34d399',
  },
  grok: {
    id: 'grok',
    label: 'Grok',
    shortLabel: 'GRK',
    bg: 'bg-amber-500/12',
    border: 'border-amber-400/30',
    text: 'text-amber-300',
    dot: 'bg-amber-400',
    hex: '#fbbf24',
  },
  claude: {
    id: 'claude',
    label: 'Claude',
    shortLabel: 'CLD',
    bg: 'bg-violet-500/12',
    border: 'border-violet-400/30',
    text: 'text-violet-300',
    dot: 'bg-violet-400',
    hex: '#a78bfa',
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    shortLabel: 'CC',
    bg: 'bg-violet-500/12',
    border: 'border-violet-400/30',
    text: 'text-violet-300',
    dot: 'bg-violet-400',
    hex: '#a78bfa',
  },
  'claude-desktop': {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    shortLabel: 'CD',
    bg: 'bg-purple-500/12',
    border: 'border-purple-400/30',
    text: 'text-purple-300',
    dot: 'bg-purple-400',
    hex: '#c084fc',
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    shortLabel: 'CUR',
    bg: 'bg-indigo-500/12',
    border: 'border-indigo-400/30',
    text: 'text-indigo-300',
    dot: 'bg-indigo-400',
    hex: '#818cf8',
  },
  windsurf: {
    id: 'windsurf',
    label: 'Windsurf',
    shortLabel: 'WSF',
    bg: 'bg-teal-500/12',
    border: 'border-teal-400/30',
    text: 'text-teal-300',
    dot: 'bg-teal-400',
    hex: '#2dd4bf',
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    shortLabel: 'CDX',
    bg: 'bg-lime-500/12',
    border: 'border-lime-400/30',
    text: 'text-lime-300',
    dot: 'bg-lime-400',
    hex: '#a3e635',
  },
  'gemini-cli': {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    shortLabel: 'GEM',
    bg: 'bg-sky-500/12',
    border: 'border-sky-400/30',
    text: 'text-sky-300',
    dot: 'bg-sky-400',
    hex: '#38bdf8',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini',
    shortLabel: 'GEM',
    bg: 'bg-sky-500/12',
    border: 'border-sky-400/30',
    text: 'text-sky-300',
    dot: 'bg-sky-400',
    hex: '#38bdf8',
  },
  unknown: {
    id: 'unknown',
    label: 'Unknown',
    shortLabel: 'UNK',
    bg: 'bg-slate-500/15',
    border: 'border-slate-500/30',
    text: 'text-slate-300',
    dot: 'bg-slate-400',
    hex: '#94a3b8',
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
  'windsurf',
  'codex',
  'gemini-cli',
] as const;

export function getAgentMeta(agent?: string | null): AgentMeta {
  const key = (agent || 'unknown').trim().toLowerCase();
  if (AGENT_MAP[key]) return AGENT_MAP[key];
  if (key.includes('antigravity') || key.includes('agy')) return AGENT_MAP.antigravity;
  if (key.includes('chatgpt') || key.includes('openai') || key.includes('gpt')) return AGENT_MAP.chatgpt;
  if (key.includes('grok') || key.includes('xai')) return AGENT_MAP.grok;
  if (key.includes('claude')) {
    if (key.includes('code')) return AGENT_MAP['claude-code'];
    if (key.includes('desktop')) return AGENT_MAP['claude-desktop'];
    return AGENT_MAP.claude;
  }
  if (key.includes('cursor')) return AGENT_MAP.cursor;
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
    color: '#6366f1',
    bg: 'bg-indigo-500/15',
    border: 'border-indigo-400/35',
    text: 'text-indigo-300',
  },
  entity: {
    type: 'entity',
    label: 'Entity',
    color: '#22d3ee',
    bg: 'bg-cyan-500/15',
    border: 'border-cyan-400/35',
    text: 'text-cyan-300',
  },
  project: {
    type: 'project',
    label: 'Project',
    color: '#34d399',
    bg: 'bg-emerald-500/15',
    border: 'border-emerald-400/35',
    text: 'text-emerald-300',
  },
  decision: {
    type: 'decision',
    label: 'Decision',
    color: '#fbbf24',
    bg: 'bg-amber-500/15',
    border: 'border-amber-400/35',
    text: 'text-amber-300',
  },
  person: {
    type: 'person',
    label: 'Person',
    color: '#f472b6',
    bg: 'bg-pink-500/15',
    border: 'border-pink-400/35',
    text: 'text-pink-300',
  },
  concept: {
    type: 'concept',
    label: 'Concept',
    color: '#a78bfa',
    bg: 'bg-violet-500/15',
    border: 'border-violet-400/35',
    text: 'text-violet-300',
  },
  tool: {
    type: 'tool',
    label: 'Tool',
    color: '#fb923c',
    bg: 'bg-orange-500/15',
    border: 'border-orange-400/35',
    text: 'text-orange-300',
  },
  service: {
    type: 'service',
    label: 'Service',
    color: '#fb7185',
    bg: 'bg-rose-500/15',
    border: 'border-rose-400/35',
    text: 'text-rose-300',
  },
  agent: {
    type: 'agent',
    label: 'Agent',
    color: '#38bdf8',
    bg: 'bg-sky-500/15',
    border: 'border-sky-400/35',
    text: 'text-sky-300',
  },
  thread: {
    type: 'thread',
    label: 'Thread',
    color: '#2dd4bf',
    bg: 'bg-teal-500/15',
    border: 'border-teal-400/35',
    text: 'text-teal-300',
  },
  date: {
    type: 'date',
    label: 'Date',
    color: '#94a3b8',
    bg: 'bg-slate-500/15',
    border: 'border-slate-400/35',
    text: 'text-slate-300',
  },
  code_file: {
    type: 'code_file',
    label: 'Code File',
    color: '#06b6d4',
    bg: 'bg-cyan-500/15',
    border: 'border-cyan-400/35',
    text: 'text-cyan-300',
  },
  code_symbol: {
    type: 'code_symbol',
    label: 'Code Symbol',
    color: '#a3e635',
    bg: 'bg-lime-500/15',
    border: 'border-lime-400/35',
    text: 'text-lime-300',
  },
  workspace: {
    type: 'workspace',
    label: 'Workspace',
    color: '#10b981',
    bg: 'bg-emerald-500/15',
    border: 'border-emerald-400/35',
    text: 'text-emerald-300',
  },
  task_run: {
    type: 'task_run',
    label: 'Task Run',
    color: '#f59e0b',
    bg: 'bg-amber-500/15',
    border: 'border-amber-400/35',
    text: 'text-amber-300',
  },
  email: {
    type: 'email',
    label: 'Email',
    color: '#60a5fa',
    bg: 'bg-blue-500/15',
    border: 'border-blue-400/35',
    text: 'text-blue-300',
  },
  plaud: {
    type: 'plaud',
    label: 'Plaud',
    color: '#e879f9',
    bg: 'bg-fuchsia-500/15',
    border: 'border-fuchsia-400/35',
    text: 'text-fuchsia-300',
  },
  mcp_source: {
    type: 'mcp_source',
    label: 'MCP Source',
    color: '#c084fc',
    bg: 'bg-purple-500/15',
    border: 'border-purple-400/35',
    text: 'text-purple-300',
  },
};

export const ALL_NODE_TYPES = Object.keys(NODE_TYPE_STYLES);

export function getNodeTypeStyle(nodeType?: string | null): NodeTypeStyle {
  const key = (nodeType || 'entity').toLowerCase();
  return (
    NODE_TYPE_STYLES[key] || {
      type: key,
      label: key.charAt(0).toUpperCase() + key.slice(1),
      color: '#94a3b8',
      bg: 'bg-slate-500/15',
      border: 'border-slate-500/35',
      text: 'text-slate-300',
    }
  );
}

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
