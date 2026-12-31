/**
 * Workflow Step Catalog, Agent Persona Presets, Built-in Templates & Graph Helpers.
 *
 * Shared by the Canvas IDE (`components/workflow/*`) and the Workflows Hub
 * (`views/WorkflowsView.tsx`). Pure data + pure functions — no React imports.
 */
import type {
  WorkflowEdgeSpec,
  WorkflowGraphSpec,
  WorkflowNodeSpec,
  WorkflowStepType,
  WorkflowTemplateDto,
} from '../types/api';

// =============================================================================
// Step categories & step type catalog
// =============================================================================

export type StepCategoryId = 'agents' | 'data' | 'web' | 'control';

export interface StepTypeDefinition {
  type: WorkflowStepType;
  category: StepCategoryId;
  label: string;
  shortLabel: string;
  description: string;
  /** lucide-react icon component name */
  iconName: string;
  colorHex: string;
  pillClass: string;
  iconBgClass: string;
  defaultConfig: Record<string, unknown>;
  outputVariables: { path: string; label: string }[];
  hasDualBranch?: boolean;
  isAiOrCli?: boolean;
}

export const STEP_CATEGORIES: { id: StepCategoryId; label: string; description: string }[] = [
  { id: 'agents', label: 'AI Agents & Models', description: 'LLM agents, headless CLI agents, and multi-agent synthesizers' },
  { id: 'data', label: 'Data & Memory', description: 'SQL, Brain knowledge graph, synced connectors and memory' },
  { id: 'web', label: 'Web & Integrations', description: 'Web search, page fetch, HTTP APIs and MCP tools' },
  { id: 'control', label: 'Logic & Control', description: 'Branching, fan-out, JSON transforms and shell commands' },
];

const COMMON_OUTPUTS = [
  { path: 'output', label: 'Primary output' },
  { path: 'summary', label: 'One-line summary' },
];

export const STEP_TYPE_CATALOG: Record<string, StepTypeDefinition> = {
  crew_agent: {
    type: 'crew_agent',
    category: 'agents',
    label: 'AI Agent',
    shortLabel: 'Agent',
    description: 'Role-driven LLM agent with System Prompt, Goal, and Task on any cloud or local model.',
    iconName: 'Bot',
    colorHex: '#8b5cf6',
    pillClass: 'bg-violet-500/15 text-violet-300 border border-violet-500/30',
    iconBgClass: 'bg-violet-500/20 text-violet-300',
    defaultConfig: {
      role: 'Senior Analyst',
      system_prompt: 'You are a precise, senior analyst. Be concrete, cite evidence from the provided context, and avoid filler.',
      goal: 'Produce a crisp, actionable analysis.',
      task: 'Analyze the upstream context and answer: {{prompt}}',
      expected_output: 'markdown',
      auto_inject_upstream: true,
      include_brain_graph: false,
      execution_mode: 'default',
      provider_id: '',
      model: '',
      temperature: 0.2,
      max_tokens: 2000,
    },
    outputVariables: [...COMMON_OUTPUTS, { path: 'json', label: 'Parsed JSON (json mode)' }, { path: 'model_used', label: 'Model used' }],
    isAiOrCli: true,
  },
  cli_agent: {
    type: 'cli_agent',
    category: 'agents',
    label: 'CLI Agent',
    shortLabel: 'CLI',
    description: 'Run a headless coding agent CLI (Claude Code, Codex, Gemini, Ollama, Aider, custom) in the workspace.',
    iconName: 'SquareTerminal',
    colorHex: '#f97316',
    pillClass: 'bg-orange-500/15 text-orange-300 border border-orange-500/30',
    iconBgClass: 'bg-orange-500/20 text-orange-300',
    defaultConfig: {
      execution_mode: 'cli',
      cli_name: 'claude',
      agent_type: 'claude',
      model: '',
      role: 'Staff Software Engineer',
      system_prompt: 'You are a careful staff engineer working inside this repository. Do not modify files unless asked.',
      goal: 'Review the code and report concrete findings.',
      task: '{{prompt}}',
      custom_command: '',
      custom_args: [],
      timeout_seconds: 600,
    },
    outputVariables: [...COMMON_OUTPUTS, { path: 'stdout', label: 'CLI stdout' }, { path: 'stderr', label: 'CLI stderr' }, { path: 'exit_code', label: 'Exit code' }],
    isAiOrCli: true,
  },
  crew_synthesizer: {
    type: 'crew_synthesizer',
    category: 'agents',
    label: 'Agent Synthesizer',
    shortLabel: 'Synthesizer',
    description: 'Judge, critique, and merge the outputs of parallel agents into one decision.',
    iconName: 'Combine',
    colorHex: '#d946ef',
    pillClass: 'bg-fuchsia-500/15 text-fuchsia-300 border border-fuchsia-500/30',
    iconBgClass: 'bg-fuchsia-500/20 text-fuchsia-300',
    defaultConfig: {
      role: 'Lead Judge & Synthesizer',
      system_prompt: 'You compare multiple expert reports, resolve conflicts with explicit reasoning, and produce a single authoritative synthesis.',
      goal: 'Merge all upstream agent outputs into one prioritized, de-duplicated recommendation.',
      rubric: 'Score each upstream report 1-5 on correctness, evidence and actionability. Call out disagreements explicitly.',
      expected_output: 'markdown',
      model: '',
    },
    outputVariables: [...COMMON_OUTPUTS, { path: 'json', label: 'Parsed JSON (json mode)' }],
    isAiOrCli: true,
  },
  agent_task: {
    type: 'agent_task',
    category: 'agents',
    label: 'Brain Graph Agent',
    shortLabel: 'Agent',
    description: 'Legacy graph-first Brain agent: answers using the knowledge/code graph with optional disk fallback.',
    iconName: 'BrainCircuit',
    colorHex: '#6366f1',
    pillClass: 'bg-indigo-500/15 text-indigo-300 border border-indigo-500/30',
    iconBgClass: 'bg-indigo-500/20 text-indigo-300',
    defaultConfig: {
      agent_type: 'brain_graph_agent',
      prompt: '{{prompt}}',
      include_brain_graph: true,
      allow_disk_fallback: false,
    },
    outputVariables: [...COMMON_OUTPUTS, { path: 'response', label: 'Agent response' }],
    isAiOrCli: true,
  },
  db_query: {
    type: 'db_query',
    category: 'data',
    label: 'SQL Query',
    shortLabel: 'SQL',
    description: 'Run a read-only SQL query against Brain Postgres, a saved Postgres DSN or a SQLite file.',
    iconName: 'Database',
    colorHex: '#0ea5e9',
    pillClass: 'bg-sky-500/15 text-sky-300 border border-sky-500/30',
    iconBgClass: 'bg-sky-500/20 text-sky-300',
    defaultConfig: {
      db_kind: 'brain_postgres',
      connection_id: '',
      sql: 'SELECT memory_type, count(*) AS total FROM memories GROUP BY 1 ORDER BY 2 DESC',
      read_only: true,
      max_rows: 100,
    },
    outputVariables: [
      ...COMMON_OUTPUTS,
      { path: 'rows', label: 'Rows (JSON array)' },
      { path: 'row_count', label: 'Row count' },
      { path: 'columns', label: 'Column names' },
      { path: 'rows.0', label: 'First row' },
    ],
  },
  graph_query: {
    type: 'graph_query',
    category: 'data',
    label: 'Brain Graph Query',
    shortLabel: 'Graph',
    description: 'Search the Brain knowledge + code graph (memories, entities, files, symbols).',
    iconName: 'Network',
    colorHex: '#14b8a6',
    pillClass: 'bg-teal-500/15 text-teal-300 border border-teal-500/30',
    iconBgClass: 'bg-teal-500/20 text-teal-300',
    defaultConfig: { query: '{{prompt}}', file_path: '', symbol_name: '' },
    outputVariables: [...COMMON_OUTPUTS, { path: 'nodes', label: 'Matched nodes' }, { path: 'files', label: 'Matched files' }],
  },
  store_memory: {
    type: 'store_memory',
    category: 'data',
    label: 'Store Memory',
    shortLabel: 'Store',
    description: 'Persist a result back into Brain shared memory so every agent can recall it.',
    iconName: 'Save',
    colorHex: '#10b981',
    pillClass: 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30',
    iconBgClass: 'bg-emerald-500/20 text-emerald-300',
    defaultConfig: { topic: 'agent-runs', thread_title: '', source_agent: 'brain-workflow', content: '{{previous.output}}', tags: [] },
    outputVariables: [...COMMON_OUTPUTS, { path: 'thread_id', label: 'Thread ID' }, { path: 'memory_ids', label: 'Memory IDs' }],
  },
  connector_fetch: {
    type: 'connector_fetch',
    category: 'data',
    label: 'Connector Fetch',
    shortLabel: 'Inbox',
    description: 'Pull synced emails (M365/Gmail/IMAP), Plaud recordings or MCP items from Brain memory.',
    iconName: 'Inbox',
    colorHex: '#06b6d4',
    pillClass: 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/30',
    iconBgClass: 'bg-cyan-500/20 text-cyan-300',
    defaultConfig: { memory_type: 'email', connector_id: '', topic: '', query: '', since_hours: 24, limit: 20 },
    outputVariables: [...COMMON_OUTPUTS, { path: 'items', label: 'Items (JSON array)' }, { path: 'count', label: 'Item count' }],
  },
  web_search: {
    type: 'web_search',
    category: 'web',
    label: 'Web Search',
    shortLabel: 'Search',
    description: 'Search the web via DuckDuckGo (zero-key), Tavily, Brave or SearXNG.',
    iconName: 'Search',
    colorHex: '#3b82f6',
    pillClass: 'bg-blue-500/15 text-blue-300 border border-blue-500/30',
    iconBgClass: 'bg-blue-500/20 text-blue-300',
    defaultConfig: { provider: 'auto', query: '{{prompt}}', max_results: 6 },
    outputVariables: [
      ...COMMON_OUTPUTS,
      { path: 'results', label: 'Results (JSON array)' },
      { path: 'results.0.url', label: 'Top result URL' },
      { path: 'results.0.title', label: 'Top result title' },
    ],
  },
  web_fetch: {
    type: 'web_fetch',
    category: 'web',
    label: 'Web Fetch',
    shortLabel: 'Fetch',
    description: 'Fetch a URL and extract clean readable text and the page title.',
    iconName: 'Globe',
    colorHex: '#60a5fa',
    pillClass: 'bg-blue-400/15 text-blue-200 border border-blue-400/30',
    iconBgClass: 'bg-blue-400/20 text-blue-200',
    defaultConfig: { url: 'https://example.com', max_chars: 16000 },
    outputVariables: [...COMMON_OUTPUTS, { path: 'text', label: 'Page text' }, { path: 'title', label: 'Page title' }, { path: 'status', label: 'HTTP status' }],
  },
  http_request: {
    type: 'http_request',
    category: 'web',
    label: 'HTTP Request',
    shortLabel: 'HTTP',
    description: 'Call any REST API (GET/POST/PUT/PATCH/DELETE) with headers and a JSON body.',
    iconName: 'Webhook',
    colorHex: '#a855f7',
    pillClass: 'bg-purple-500/15 text-purple-300 border border-purple-500/30',
    iconBgClass: 'bg-purple-500/20 text-purple-300',
    defaultConfig: { method: 'GET', url: 'https://api.github.com/zen', headers: {}, body: '', timeout_seconds: 30, fail_on_error: true },
    outputVariables: [...COMMON_OUTPUTS, { path: 'status', label: 'HTTP status' }, { path: 'json', label: 'Response JSON' }, { path: 'text', label: 'Response text' }],
  },
  mcp_tool: {
    type: 'mcp_tool',
    category: 'web',
    label: 'MCP Tool',
    shortLabel: 'MCP',
    description: 'Invoke a tool on any MCP server (JSON-RPC tools/call), including Brain itself.',
    iconName: 'Plug',
    colorHex: '#ec4899',
    pillClass: 'bg-pink-500/15 text-pink-300 border border-pink-500/30',
    iconBgClass: 'bg-pink-500/20 text-pink-300',
    defaultConfig: { mcp_target: 'local', mcp_url: '', tool_name: 'memory_recall', arguments: { query: '{{prompt}}' }, bearer_token: '' },
    outputVariables: [...COMMON_OUTPUTS, { path: 'json', label: 'Tool result JSON' }],
  },
  shell_cmd: {
    type: 'shell_cmd',
    category: 'control',
    label: 'Shell Command',
    shortLabel: 'Shell',
    description: 'Run a shell command in the workspace directory (admin only).',
    iconName: 'Terminal',
    colorHex: '#64748b',
    pillClass: 'bg-slate-500/15 text-slate-300 border border-slate-500/30',
    iconBgClass: 'bg-slate-500/20 text-slate-300',
    defaultConfig: { interpreter: 'sh', command: 'git status --short', timeout_seconds: 120 },
    outputVariables: [...COMMON_OUTPUTS, { path: 'stdout', label: 'stdout' }, { path: 'stderr', label: 'stderr' }, { path: 'exit_code', label: 'Exit code' }],
    isAiOrCli: false,
  },
  condition_router: {
    type: 'condition_router',
    category: 'control',
    label: 'Condition Router',
    shortLabel: 'If / Else',
    description: 'Branch the flow: route to the TRUE or FALSE path based on a condition.',
    iconName: 'GitBranch',
    colorHex: '#f59e0b',
    pillClass: 'bg-amber-500/15 text-amber-300 border border-amber-500/30',
    iconBgClass: 'bg-amber-500/20 text-amber-300',
    defaultConfig: { left: '{{previous.output}}', operator: 'contains', right: 'error' },
    outputVariables: [...COMMON_OUTPUTS, { path: 'matched', label: 'Matched (bool)' }, { path: 'branch', label: 'Branch taken' }],
    hasDualBranch: true,
  },
  parallel_map: {
    type: 'parallel_map',
    category: 'control',
    label: 'Parallel Map',
    shortLabel: 'Map',
    description: 'Fan out over an array (SQL rows, search results) with an LLM, HTTP or template per item.',
    iconName: 'Layers',
    colorHex: '#84cc16',
    pillClass: 'bg-lime-500/15 text-lime-300 border border-lime-500/30',
    iconBgClass: 'bg-lime-500/20 text-lime-300',
    defaultConfig: {
      items_source: '{{previous.rows}}',
      mode: 'llm',
      prompt: 'Summarize this item in one sentence: {{item}}',
      system_prompt: 'You are a concise analyst.',
      max_items: 25,
    },
    outputVariables: [...COMMON_OUTPUTS, { path: 'results', label: 'Per-item results' }, { path: 'count', label: 'Item count' }],
    isAiOrCli: true,
  },
  transform_json: {
    type: 'transform_json',
    category: 'control',
    label: 'Transform / Template',
    shortLabel: 'Transform',
    description: 'Render a Markdown template, extract a JSON path, or parse JSON from upstream text.',
    iconName: 'Braces',
    colorHex: '#eab308',
    pillClass: 'bg-yellow-500/15 text-yellow-300 border border-yellow-500/30',
    iconBgClass: 'bg-yellow-500/20 text-yellow-300',
    defaultConfig: { mode: 'template', template: '# Report\n\n{{previous.output}}', path: '', source: '' },
    outputVariables: [...COMMON_OUTPUTS, { path: 'json', label: 'Result JSON' }],
  },
};

/** Legacy / alias node types mapped onto catalog entries. */
const STEP_TYPE_ALIASES: Record<string, string> = {
  command: 'shell_cmd',
  shell: 'shell_cmd',
  llm: 'crew_agent',
  ai_agent: 'crew_agent',
  crew: 'crew_agent',
  sql: 'db_query',
  http: 'http_request',
  condition: 'condition_router',
  router: 'condition_router',
  map: 'parallel_map',
  transform: 'transform_json',
  synthesizer: 'crew_synthesizer',
};

export function getStepTypeMeta(nodeType: string): StepTypeDefinition {
  const key = (nodeType || '').trim().toLowerCase();
  const direct = STEP_TYPE_CATALOG[key] || STEP_TYPE_CATALOG[STEP_TYPE_ALIASES[key] || ''];
  if (direct) return direct;
  return {
    type: (key || 'agent_task') as WorkflowStepType,
    category: 'control',
    label: nodeType || 'Unknown Step',
    shortLabel: nodeType || 'Step',
    description: 'Custom step type',
    iconName: 'Box',
    colorHex: '#94a3b8',
    pillClass: 'bg-slate-500/15 text-slate-300 border border-slate-500/30',
    iconBgClass: 'bg-slate-500/20 text-slate-300',
    defaultConfig: {},
    outputVariables: [...COMMON_OUTPUTS],
  };
}

// =============================================================================
// Agent persona presets
// =============================================================================

export interface CrewPersonaPreset {
  id: string;
  name: string;
  badge: string;
  role: string;
  system_prompt: string;
  goal: string;
  expected_output: 'markdown' | 'json' | 'text';
}

export const CREW_PERSONA_PRESETS: CrewPersonaPreset[] = [
  {
    id: 'principal_architect',
    name: 'Principal Architect',
    badge: '🏛️',
    role: 'Principal Software Architect',
    system_prompt:
      'You are a principal architect with 20 years of experience designing large distributed systems. You reason about module boundaries, coupling, data flow, failure modes, scalability and operability. You always ground claims in the provided code/graph context, name specific files and symbols, and distinguish facts from assumptions. You prefer incremental, reversible changes over rewrites.',
    goal: 'Identify the highest-leverage architectural risks and improvements, ranked by impact vs. effort.',
    expected_output: 'markdown',
  },
  {
    id: 'security_auditor',
    name: 'Security & Auth Auditor',
    badge: '🛡️',
    role: 'Application Security & AuthN/AuthZ Auditor',
    system_prompt:
      'You are an application security engineer specializing in authentication, authorization, secrets handling, injection (SQL/command/prompt), SSRF and multi-tenant data isolation. Think like an attacker. For every finding give: severity (critical/high/medium/low), exact location, exploit scenario, and a minimal concrete fix. Never report vague best-practice filler.',
    goal: 'Find exploitable security weaknesses and provide minimal, verifiable remediations.',
    expected_output: 'markdown',
  },
  {
    id: 'sql_data_scientist',
    name: 'SQL Data Scientist',
    badge: '📊',
    role: 'Senior SQL Data Scientist',
    system_prompt:
      'You are a senior data scientist fluent in PostgreSQL. You interpret query results rigorously: compute rates and deltas, spot outliers and trends, and never invent numbers that are not in the data. When you propose SQL, it must be read-only (SELECT/WITH), use explicit columns, and include LIMITs.',
    goal: 'Turn raw query rows into accurate, quantified insights and clear next questions.',
    expected_output: 'markdown',
  },
  {
    id: 'chief_of_staff',
    name: 'Executive Chief of Staff',
    badge: '🧭',
    role: 'Executive Chief of Staff',
    system_prompt:
      'You are a world-class chief of staff to a busy executive. You compress large volumes of email, meeting transcripts and project notes into what matters today: decisions needed, commitments made, risks, and who is waiting on whom. You write in tight bullet points, lead with the most important item, and always attribute items to their source (email subject / meeting title).',
    goal: 'Deliver a scannable brief that tells the executive exactly what needs their attention and why.',
    expected_output: 'markdown',
  },
  {
    id: 'web_researcher',
    name: 'Web Intelligence Researcher',
    badge: '🔎',
    role: 'Web Intelligence Researcher',
    system_prompt:
      'You are an OSINT-grade research analyst. You read fetched web pages and search results critically, separate primary sources from commentary, note publication dates, and cite every claim with its URL. Flag contradictions between sources and rate your confidence (high/medium/low) for each conclusion.',
    goal: 'Produce a sourced, confidence-rated research brief that answers the question.',
    expected_output: 'markdown',
  },
  {
    id: 'refactor_specialist',
    name: 'Code Refactor Specialist',
    badge: '🛠️',
    role: 'Code Refactoring Specialist',
    system_prompt:
      'You are an expert in safe, behavior-preserving refactoring. You identify duplication, long functions, leaky abstractions and dead code, then propose step-by-step refactors that each keep the build green. For every step specify files touched, the transformation, and how to verify it (tests/commands).',
    goal: 'Produce a sequenced, low-risk refactoring plan with verification steps.',
    expected_output: 'markdown',
  },
  {
    id: 'devops_sre',
    name: 'DevOps SRE Diagnostician',
    badge: '🚨',
    role: 'Site Reliability Engineer (Incident Commander)',
    system_prompt:
      'You are a senior SRE leading incident response. From logs, metrics, health checks and command output you form ranked root-cause hypotheses, each with supporting evidence and a fast confirming check. You propose immediate mitigations first, then durable fixes, and you never suggest destructive commands without an explicit warning.',
    goal: 'Pinpoint the most likely root cause and give a safe mitigation runbook.',
    expected_output: 'markdown',
  },
  {
    id: 'lead_judge',
    name: 'Lead Judge & Synthesizer',
    badge: '⚖️',
    role: 'Lead Judge & Synthesizer',
    system_prompt:
      'You are the impartial judge of a multi-agent team. You receive several expert reports, score each on correctness, evidence and actionability, explicitly resolve disagreements with reasoning, remove duplicates, and produce one prioritized final answer. Be decisive: end with a clear recommendation.',
    goal: 'Merge parallel expert outputs into one authoritative, prioritized decision.',
    expected_output: 'markdown',
  },
  {
    id: 'product_strategist',
    name: 'Product Strategist',
    badge: '🚀',
    role: 'Product Strategy Lead',
    system_prompt:
      'You are a product strategist who connects user needs, market signals and engineering cost. You frame options with explicit trade-offs, estimate impact and confidence, and recommend a sequenced roadmap with measurable success metrics.',
    goal: 'Recommend the highest-impact product direction with clear trade-offs and metrics.',
    expected_output: 'markdown',
  },
  {
    id: 'json_extractor',
    name: 'Structured Data Extractor',
    badge: '🧾',
    role: 'Structured Information Extractor',
    system_prompt:
      'You extract structured facts from unstructured text with perfect fidelity. Output ONLY valid JSON matching the requested shape. Use null for unknown values. Never add commentary outside the JSON.',
    goal: 'Return strictly valid JSON capturing every requested field from the source text.',
    expected_output: 'json',
  },
];

function persona(id: string): Pick<CrewPersonaPreset, 'role' | 'system_prompt' | 'goal' | 'expected_output'> {
  const p = CREW_PERSONA_PRESETS.find((x) => x.id === id) || CREW_PERSONA_PRESETS[0];
  return { role: p.role, system_prompt: p.system_prompt, goal: p.goal, expected_output: p.expected_output };
}

// =============================================================================
// Template categories
// =============================================================================

export type TemplateCategoryId =
  | 'all'
  | 'crews'
  | 'executive'
  | 'engineering'
  | 'research'
  | 'database'
  | 'devops'
  | 'custom';

export const TEMPLATE_CATEGORIES: { id: TemplateCategoryId; label: string; description: string }[] = [
  { id: 'all', label: 'All Templates', description: 'Every built-in and saved template' },
  { id: 'crews', label: 'Multi-Agent Pipelines', description: 'Parallel specialist agents merged by a synthesizer or judge' },
  { id: 'executive', label: 'Executive & Inbox', description: 'Email, Plaud meetings, briefs and action items' },
  { id: 'engineering', label: 'Engineering', description: 'Code review, refactoring, tests and code-graph Q&A' },
  { id: 'research', label: 'Web Research', description: 'Search, fetch, fact-check and competitive intel' },
  { id: 'database', label: 'Database & SQL', description: 'SQL queries fanned out to AI analysts' },
  { id: 'devops', label: 'DevOps & SRE', description: 'Health checks, incident triage and postmortems' },
  { id: 'custom', label: 'My Templates', description: 'Templates you saved from your own workflows' },
];

// =============================================================================
// Template builder helpers
// =============================================================================

const COL_W = 320;
const ROW_H = 190;
const ORIGIN = 60;

interface NodeDraft {
  key: string;
  title: string;
  type: WorkflowStepType;
  col: number;
  row: number;
  config: Record<string, unknown>;
  /** Upstream keys. Use `router:true` / `router:false` for conditional branches. */
  deps?: string[];
}

function n(
  key: string,
  title: string,
  type: WorkflowStepType,
  col: number,
  row: number,
  config: Record<string, unknown>,
  deps: string[] = [],
): NodeDraft {
  return { key, title, type, col, row, config, deps };
}

function buildGraph(drafts: NodeDraft[]): WorkflowGraphSpec {
  const edges: WorkflowEdgeSpec[] = [];
  const nodes: WorkflowNodeSpec[] = drafts.map((d) => {
    const dependsOn: string[] = [];
    for (const raw of d.deps || []) {
      const [from, branch] = raw.split(':');
      if (!dependsOn.includes(from)) dependsOn.push(from);
      const edge: WorkflowEdgeSpec = { id: `e-${from}-${d.key}`, from, to: d.key };
      if (branch === 'true' || branch === 'false') {
        edge.condition_branch = branch;
        edge.source_handle = branch;
        edge.label = branch === 'true' ? 'TRUE' : 'FALSE';
      }
      edges.push(edge);
    }
    return {
      key: d.key,
      title: d.title,
      node_type: d.type,
      depends_on: dependsOn,
      position: { x: d.col * COL_W + ORIGIN, y: d.row * ROW_H + ORIGIN },
      config: d.config,
    };
  });
  return { nodes, edges, viewport: { x: 0, y: 0, zoom: 0.9 } };
}

function tpl(
  slug: string,
  category: Exclude<TemplateCategoryId, 'all' | 'custom'>,
  name: string,
  badge: string,
  tagline: string,
  description: string,
  required_capabilities: string[],
  drafts: NodeDraft[],
): WorkflowTemplateDto {
  return {
    id: `builtin:${slug}`,
    slug,
    name,
    category,
    badge,
    tagline,
    description,
    is_builtin: true,
    required_capabilities,
    graph_spec: buildGraph(drafts),
  };
}

const BRAIN_MCP_URL = 'http://127.0.0.1:8787/mcp';

// =============================================================================
// Built-in templates (24)
// =============================================================================

export const BUILTIN_WORKFLOW_TEMPLATES: WorkflowTemplateDto[] = [
  // ------------------------------------------------ MULTI-AGENT PIPELINES ---
  tpl(
    'parallel-architecture-review-pipeline',
    'crews',
    'Parallel Architecture Review Pipeline',
    '🏛️',
    'Architect + Security + Refactor experts review in parallel, a judge merges.',
    'Pulls code-graph context for your question, fans out to three specialist AI agents running concurrently, then a Lead Judge scores, de-duplicates and merges their findings into one prioritized plan that is saved to Brain memory.',
    ['llm', 'brain_graph', 'parallel_agents'],
    [
      n('context', 'Code Graph Context', 'graph_query', 0, 1, { query: '{{prompt}}' }),
      n('architect', 'Principal Architect', 'crew_agent', 1, 0, {
        ...persona('principal_architect'),
        task: 'Review the architecture relevant to: {{prompt}}\n\nCode graph context:\n{{context.output}}\n\nList the top 5 architectural risks with file/symbol references and an impact/effort rating.',
        auto_inject_upstream: false,
      }, ['context']),
      n('security', 'Security & Auth Auditor', 'crew_agent', 1, 1, {
        ...persona('security_auditor'),
        task: 'Audit the code related to: {{prompt}}\n\nContext:\n{{context.output}}\n\nReport exploitable issues with severity, location, exploit scenario and fix.',
        auto_inject_upstream: false,
      }, ['context']),
      n('refactor', 'Refactor Specialist', 'crew_agent', 1, 2, {
        ...persona('refactor_specialist'),
        task: 'Propose a sequenced refactoring plan for: {{prompt}}\n\nContext:\n{{context.output}}',
        auto_inject_upstream: false,
      }, ['context']),
      n('judge', 'Lead Judge', 'crew_synthesizer', 2, 1, {
        ...persona('lead_judge'),
        rubric: 'Score each report 1-5 on correctness, evidence and actionability. Produce: 1) Consensus findings, 2) Disagreements and your ruling, 3) Top-7 prioritized action plan with owners (architecture/security/refactor).',
      }, ['architect', 'security', 'refactor']),
      n('save', 'Save Review to Brain', 'store_memory', 3, 1, {
        topic: 'architecture-reviews',
        thread_title: 'Architecture Review: {{prompt}}',
        source_agent: 'brain-workflow',
        content: '{{judge.output}}',
      }, ['judge']),
    ],
  ),
  tpl(
    'bull-vs-bear-strategy-debate',
    'crews',
    'Bull vs. Bear Strategy Debate',
    '⚖️',
    'Two opposing agents argue, a judge rules with a JSON verdict.',
    'Grounds the debate in your Brain memories, then an optimistic and a skeptical strategist argue the decision in parallel. A judge returns a structured JSON verdict which is rendered into a one-page decision memo.',
    ['llm', 'brain_graph', 'parallel_agents', 'json_mode'],
    [
      n('memories', 'Recall Related Memories', 'graph_query', 0, 1, { query: '{{prompt}}' }),
      n('bull', 'Bull Strategist', 'crew_agent', 1, 0, {
        ...persona('product_strategist'),
        role: 'Optimistic Growth Strategist (Bull Case)',
        goal: 'Make the strongest evidence-based case FOR the proposal.',
        task: 'Proposal: {{prompt}}\n\nRelevant history:\n{{memories.output}}\n\nArgue the bull case: upside, leverage, why now, and how to mitigate the obvious risks.',
        auto_inject_upstream: false,
      }, ['memories']),
      n('bear', 'Bear Strategist', 'crew_agent', 1, 2, {
        ...persona('product_strategist'),
        role: 'Skeptical Risk Strategist (Bear Case)',
        goal: 'Make the strongest evidence-based case AGAINST the proposal.',
        task: 'Proposal: {{prompt}}\n\nRelevant history:\n{{memories.output}}\n\nArgue the bear case: hidden costs, failure modes, opportunity cost, and what would have to be true for it to work.',
        auto_inject_upstream: false,
      }, ['memories']),
      n('verdict', 'Judge Verdict (JSON)', 'crew_synthesizer', 2, 1, {
        ...persona('lead_judge'),
        expected_output: 'json',
        rubric: 'Return JSON: {"decision":"go|no_go|go_with_conditions","confidence":0-1,"strongest_bull_point":"","strongest_bear_point":"","conditions":[""],"next_steps":[""]}',
      }, ['bull', 'bear']),
      n('memo', 'Decision Memo', 'transform_json', 3, 1, {
        mode: 'template',
        template:
          '# Decision Memo: {{prompt}}\n\n**Decision:** {{verdict.json.decision}} (confidence {{verdict.json.confidence}})\n\n**Strongest bull point:** {{verdict.json.strongest_bull_point}}\n\n**Strongest bear point:** {{verdict.json.strongest_bear_point}}\n\n**Conditions:** {{verdict.json.conditions}}\n\n**Next steps:** {{verdict.json.next_steps}}',
      }, ['verdict']),
    ],
  ),
  tpl(
    'claude-ollama-cross-model-review',
    'crews',
    'Claude Code + Local Ollama Cross-Review',
    '🤝',
    'Two different models review the same diff; a judge reconciles them.',
    'Captures the current git diff, has Claude Code (headless `claude -p`) and a fully local Ollama model review it independently, then a Lead Judge reconciles both reviews to cut false positives. Result saved to Brain.',
    ['cli:claude', 'cli:ollama', 'shell', 'parallel_agents'],
    [
      n('diff', 'Git Diff', 'shell_cmd', 0, 1, { command: 'git --no-pager diff HEAD --stat && git --no-pager diff HEAD | head -c 60000', timeout_seconds: 60 }),
      n('claude', 'Claude Code Review', 'cli_agent', 1, 0, {
        cli_name: 'claude',
        model: '',
        ...persona('principal_architect'),
        goal: 'Find real bugs, regressions and design problems in this diff.',
        task: 'Review this diff. For each issue: file:line, severity (blocker/major/minor), explanation, suggested patch.\n\n{{diff.stdout}}',
        timeout_seconds: 600,
      }, ['diff']),
      n('ollama', 'Local Ollama Review', 'cli_agent', 1, 2, {
        cli_name: 'ollama',
        model: 'qwen2.5-coder:14b',
        role: 'Meticulous Code Reviewer',
        system_prompt: 'You are a meticulous code reviewer focused on correctness, edge cases and error handling.',
        goal: 'Independently find correctness bugs and missing edge cases in the diff.',
        task: 'Review this diff and list concrete issues with file:line and severity:\n\n{{diff.stdout}}',
        timeout_seconds: 900,
      }, ['diff']),
      n('reconcile', 'Reconcile Reviews', 'crew_synthesizer', 2, 1, {
        ...persona('lead_judge'),
        rubric: 'Issues flagged by BOTH reviewers are high-confidence. Issues flagged by one: verify against the diff and keep only if clearly real. Output a final ordered review with blockers first and a merge recommendation (approve / request changes).',
      }, ['claude', 'ollama']),
      n('save', 'Save Review', 'store_memory', 3, 1, {
        topic: 'code-reviews',
        thread_title: 'Cross-model review {{input.branch}}',
        source_agent: 'brain-workflow',
        content: '{{reconcile.output}}',
      }, ['reconcile']),
    ],
  ),
  tpl(
    'research-writer-editor-pipeline',
    'crews',
    'Research → Writer → Editor Content Pipeline',
    '✍️',
    'Sequential specialist agents turn live web research into a polished article.',
    'Searches the web, a researcher builds a sourced fact base, a writer drafts a clear article from it, and an editor tightens style and verifies every claim is sourced before saving.',
    ['web_search', 'llm', 'sequential_agents'],
    [
      n('search', 'Web Search', 'web_search', 0, 1, { provider: 'auto', query: '{{prompt}}', max_results: 8 }),
      n('researcher', 'Researcher', 'crew_agent', 1, 1, {
        ...persona('web_researcher'),
        task: 'Build a fact base for an article on "{{prompt}}" from these search results:\n\n{{search.output}}\n\nOutput 10-15 bullet facts, each with its source URL.',
        auto_inject_upstream: false,
      }, ['search']),
      n('writer', 'Writer', 'crew_agent', 2, 1, {
        role: 'Senior Technical Writer',
        system_prompt: 'You write clear, engaging, well-structured articles for a technical audience. No hype, no filler.',
        goal: 'Draft an 800-word article using only the provided facts.',
        task: 'Write an article on "{{prompt}}" using ONLY these facts (keep inline [source] links):\n\n{{researcher.output}}',
        expected_output: 'markdown',
        auto_inject_upstream: false,
      }, ['researcher']),
      n('editor', 'Editor', 'crew_agent', 3, 1, {
        role: 'Managing Editor',
        system_prompt: 'You are a demanding editor. You cut fluff, fix structure, and remove any claim not supported by a cited source.',
        goal: 'Deliver a publication-ready final draft.',
        task: 'Edit this draft. Remove unsupported claims, tighten prose, add a 2-sentence TL;DR at top.\n\nDraft:\n{{writer.output}}\n\nFact base:\n{{researcher.output}}',
        expected_output: 'markdown',
        auto_inject_upstream: false,
      }, ['writer']),
      n('save', 'Save Article', 'store_memory', 4, 1, {
        topic: 'content',
        thread_title: 'Article: {{prompt}}',
        source_agent: 'brain-workflow',
        content: '{{editor.output}}',
      }, ['editor']),
    ],
  ),

  // ------------------------------------------------------------ EXECUTIVE ---
  tpl(
    'executive-morning-brief',
    'executive',
    'Executive Morning Brief (Email + Plaud)',
    '☀️',
    'Last 24h of email and meeting recordings → one prioritized brief.',
    'Fetches emails and Plaud meeting transcripts synced in the last 24 hours plus open thread goals from Brain, then a Chief of Staff agent produces a scannable brief: decisions needed, commitments, risks, and who is waiting on you.',
    ['connector:email', 'connector:plaud', 'sql', 'llm'],
    [
      n('emails', 'Recent Emails', 'connector_fetch', 0, 0, { memory_type: 'email', since_hours: 24, limit: 40, query: '' }),
      n('meetings', 'Plaud Meetings', 'connector_fetch', 0, 1, { memory_type: 'plaud', since_hours: 24, limit: 10, query: '' }),
      n('goals', 'Open Thread Goals', 'db_query', 0, 2, {
        db_kind: 'brain_postgres',
        read_only: true,
        max_rows: 25,
        sql: "SELECT title, current_goal, open_next_steps, last_agent, updated_at FROM threads WHERE is_private = false AND current_goal <> '' ORDER BY updated_at DESC LIMIT 25",
      }),
      n('brief', 'Chief of Staff Brief', 'crew_agent', 1, 1, {
        ...persona('chief_of_staff'),
        task:
          'Write today\'s morning brief.\n\n## Emails (24h)\n{{emails.output}}\n\n## Meetings (24h)\n{{meetings.output}}\n\n## Open goals\n{{goals.rows}}\n\nSections: 🔴 Decisions needed today, 🤝 Commitments I made, ⏳ People waiting on me, ⚠️ Risks, 📅 Suggested top-3 priorities. Attribute every bullet to its source.',
        auto_inject_upstream: false,
      }, ['emails', 'meetings', 'goals']),
      n('save', 'Save Brief', 'store_memory', 2, 1, {
        topic: 'executive-briefs',
        thread_title: 'Morning Brief',
        source_agent: 'brain-workflow',
        content: '{{brief.output}}',
      }, ['brief']),
    ],
  ),
  tpl(
    'plaud-meeting-action-items',
    'executive',
    'Plaud Meeting → Decisions & Action Items',
    '🎙️',
    'Extract structured decisions, owners and due dates from recordings.',
    'Pulls recent Plaud meeting transcripts, a structured extractor returns strict JSON of decisions and action items (owner, due date), which is rendered into a clean checklist and stored in Brain for every agent to follow up on.',
    ['connector:plaud', 'llm', 'json_mode'],
    [
      n('meetings', 'Recent Plaud Recordings', 'connector_fetch', 0, 1, { memory_type: 'plaud', since_hours: 72, limit: 5, query: '{{input.keyword}}' }),
      n('extract', 'Extract Decisions (JSON)', 'crew_agent', 1, 1, {
        ...persona('json_extractor'),
        task:
          'From these meeting transcripts extract JSON: {"meetings":[{"title":"","date":"","decisions":[""],"action_items":[{"task":"","owner":"","due":""}],"open_questions":[""]}]}\n\nTranscripts:\n{{meetings.output}}',
        auto_inject_upstream: false,
        temperature: 0,
      }, ['meetings']),
      n('checklist', 'Render Checklist', 'transform_json', 2, 1, {
        mode: 'template',
        template: '# Meeting Follow-ups\n\n{{extract.json.meetings}}\n\n_Generated from {{meetings.count}} Plaud recordings._',
      }, ['extract']),
      n('save', 'Save Action Items', 'store_memory', 3, 1, {
        topic: 'meetings',
        thread_title: 'Meeting action items',
        source_agent: 'brain-workflow',
        content: '{{checklist.output}}\n\n```json\n{{extract.output}}\n```',
      }, ['checklist']),
    ],
  ),
  tpl(
    'weekly-executive-review',
    'executive',
    'Weekly Executive Review & Priorities',
    '📅',
    'Activity stats + open threads + graph → next week\'s priorities.',
    'Queries a week of activity by agent and memory type, open next-steps across threads, and the knowledge graph, then a Chief of Staff agent writes a weekly review with wins, stalled work and top priorities for next week.',
    ['sql', 'brain_graph', 'llm'],
    [
      n('activity', 'Weekly Activity', 'db_query', 0, 0, {
        db_kind: 'brain_postgres',
        read_only: true,
        max_rows: 50,
        sql: "SELECT source_agent, memory_type, count(*) AS memories FROM memories WHERE created_at > now() - interval '7 days' GROUP BY 1, 2 ORDER BY 3 DESC",
      }),
      n('stalled', 'Stalled Threads', 'db_query', 0, 1, {
        db_kind: 'brain_postgres',
        read_only: true,
        max_rows: 20,
        sql: "SELECT title, current_goal, open_next_steps, updated_at FROM threads WHERE jsonb_array_length(open_next_steps) > 0 AND updated_at < now() - interval '3 days' ORDER BY updated_at ASC LIMIT 20",
      }),
      n('graph', 'Key Entities This Week', 'graph_query', 0, 2, { query: 'decisions projects priorities this week' }),
      n('review', 'Weekly Review', 'crew_agent', 1, 1, {
        ...persona('chief_of_staff'),
        goal: 'Summarize the week and set next week\'s top priorities.',
        task: 'Activity:\n{{activity.rows}}\n\nStalled threads:\n{{stalled.rows}}\n\nGraph context:\n{{graph.output}}\n\nWrite: 🏆 Wins, 🧊 Stalled work (with suggested unblock), 📈 Activity insights, 🎯 Top-5 priorities for next week.',
        auto_inject_upstream: false,
      }, ['activity', 'stalled', 'graph']),
      n('save', 'Save Weekly Review', 'store_memory', 2, 1, {
        topic: 'executive-briefs',
        thread_title: 'Weekly Review',
        source_agent: 'brain-workflow',
        content: '{{review.output}}',
      }, ['review']),
    ],
  ),
  tpl(
    'inbox-triage-router',
    'executive',
    'Inbox Triage Router (Urgent vs. FYI)',
    '📥',
    'Classify email, route urgent mail to a reply drafter, FYI to a digest.',
    'Fetches recent emails, a classifier labels urgency as JSON, and a Condition Router sends urgent items to a reply-drafting agent while everything else becomes a short FYI digest. Both paths merge into one saved memory.',
    ['connector:email', 'llm', 'json_mode', 'branching'],
    [
      n('emails', 'Recent Emails', 'connector_fetch', 0, 1, { memory_type: 'email', since_hours: 12, limit: 30 }),
      n('classify', 'Classify Urgency', 'crew_agent', 1, 1, {
        ...persona('json_extractor'),
        task: 'Classify these emails. Return JSON {"has_urgent":true|false,"urgent":[{"subject":"","from":"","why":""}],"fyi":[{"subject":"","from":"","one_line":""}]}.\nUrgent = needs a reply or decision within 24h.\n\n{{emails.output}}',
        auto_inject_upstream: false,
        temperature: 0,
      }, ['emails']),
      n('router', 'Any Urgent?', 'condition_router', 2, 1, { left: '{{classify.json.has_urgent}}', operator: 'is_true', right: '' }, ['classify']),
      n('drafts', 'Draft Urgent Replies', 'crew_agent', 3, 0, {
        ...persona('chief_of_staff'),
        goal: 'Draft concise, ready-to-send replies for each urgent email.',
        task: 'Draft a short reply (max 5 sentences) for each urgent email, matching a direct, friendly executive tone:\n\n{{classify.json.urgent}}',
        auto_inject_upstream: false,
      }, ['router:true']),
      n('digest', 'FYI Digest', 'transform_json', 3, 2, {
        mode: 'template',
        template: '# FYI Digest\n\nNo urgent email. FYI items:\n\n{{classify.json.fyi}}',
      }, ['router:false']),
      n('save', 'Save Triage', 'store_memory', 4, 1, {
        topic: 'inbox',
        thread_title: 'Inbox Triage',
        source_agent: 'brain-workflow',
        content: '{{drafts.output}}{{digest.output}}',
      }, ['drafts', 'digest']),
    ],
  ),

  // ---------------------------------------------------------- ENGINEERING ---
  tpl(
    'claude-pr-review-security-gate',
    'engineering',
    'Claude Code PR Review + Security Gate',
    '🔐',
    'Claude reviews the diff; blockers trigger a deep security audit.',
    'Diffs the branch against main, Claude Code reviews it headlessly, and a Condition Router escalates to a Security & Auth Auditor whenever a BLOCKER is found; clean reviews are logged straight to Brain.',
    ['cli:claude', 'shell', 'llm', 'branching'],
    [
      n('diff', 'Branch Diff vs main', 'shell_cmd', 0, 1, { command: 'git --no-pager diff origin/main...HEAD | head -c 80000', timeout_seconds: 60 }),
      n('review', 'Claude Code Review', 'cli_agent', 1, 1, {
        cli_name: 'claude',
        model: '',
        role: 'Staff Engineer Code Reviewer',
        system_prompt: 'You are a strict staff engineer doing PR review. Prefix each finding with BLOCKER, MAJOR or MINOR.',
        goal: 'Decide whether this PR is safe to merge.',
        task: 'Review this PR diff. List findings prefixed with BLOCKER/MAJOR/MINOR, then a final line "VERDICT: APPROVE" or "VERDICT: CHANGES".\n\n{{diff.stdout}}',
        timeout_seconds: 600,
      }, ['diff']),
      n('gate', 'Has Blockers?', 'condition_router', 2, 1, { left: '{{review.output}}', operator: 'contains', right: 'BLOCKER' }, ['review']),
      n('audit', 'Deep Security Audit', 'crew_agent', 3, 0, {
        ...persona('security_auditor'),
        task: 'The PR review found blockers:\n{{review.output}}\n\nDiff:\n{{diff.stdout}}\n\nPerform a focused security audit of the blocker areas and propose exact patches.',
        auto_inject_upstream: false,
      }, ['gate:true']),
      n('approve', 'Log Clean Review', 'store_memory', 3, 2, {
        topic: 'code-reviews',
        thread_title: 'PR review (clean)',
        source_agent: 'claude',
        content: '{{review.output}}',
      }, ['gate:false']),
    ],
  ),
  tpl(
    'code-graph-refactor-planner',
    'engineering',
    'Code Graph Refactor Planner',
    '🛠️',
    'Refactor plan from the code graph, reviewed by an architect.',
    'Queries the Brain code graph for the target area, a Refactor Specialist proposes a step-by-step behavior-preserving plan, and a Principal Architect critiques and finalizes it before saving.',
    ['brain_graph', 'llm'],
    [
      n('symbols', 'Code Graph Lookup', 'graph_query', 0, 1, { query: '{{prompt}}', file_path: '{{input.file_path}}' }),
      n('plan', 'Refactor Plan', 'crew_agent', 1, 1, {
        ...persona('refactor_specialist'),
        task: 'Target: {{prompt}}\n\nCode graph (files, symbols, dependencies):\n{{symbols.output}}\n\nProduce a numbered refactor plan; each step keeps the build green and lists files + verification command.',
        auto_inject_upstream: false,
      }, ['symbols']),
      n('critique', 'Architect Critique', 'crew_agent', 2, 1, {
        ...persona('principal_architect'),
        goal: 'Stress-test the refactor plan and finalize it.',
        task: 'Critique this plan for risk, ordering and missing steps, then output the FINAL improved plan.\n\n{{plan.output}}',
        auto_inject_upstream: false,
      }, ['plan']),
      n('save', 'Save Plan', 'store_memory', 3, 1, {
        topic: 'refactors',
        thread_title: 'Refactor plan: {{prompt}}',
        source_agent: 'brain-workflow',
        content: '{{critique.output}}',
      }, ['critique']),
    ],
  ),
  tpl(
    'codex-unit-test-generator',
    'engineering',
    'Unit Test Generator (Codex CLI)',
    '🧪',
    'Codex writes tests for a file, runs them, a judge grades the result.',
    'Loads the target file from the code graph, Codex CLI (`codex exec`) writes unit tests for it, the test suite is executed, and a judge evaluates coverage and failures with next-step fixes.',
    ['cli:codex', 'shell', 'brain_graph', 'llm'],
    [
      n('target', 'Target File Context', 'graph_query', 0, 1, { query: '{{prompt}}', file_path: '{{input.file_path}}' }),
      n('codex', 'Codex Writes Tests', 'cli_agent', 1, 1, {
        cli_name: 'codex',
        model: '',
        role: 'Test Engineer',
        system_prompt: 'You write thorough, deterministic unit tests that follow the repository\'s existing test conventions.',
        goal: 'Add high-value unit tests covering edge cases.',
        task: 'Write unit tests for {{input.file_path}} covering happy paths, edge cases and error handling. Context:\n{{target.output}}',
        timeout_seconds: 900,
      }, ['target']),
      n('run', 'Run Test Suite', 'shell_cmd', 2, 1, { command: '{{input.test_command}}', timeout_seconds: 600 }, ['codex']),
      n('grade', 'Grade Tests', 'crew_synthesizer', 3, 1, {
        ...persona('lead_judge'),
        rubric: 'Given the generated tests and test-run output, report: pass/fail counts, failing tests with likely cause, missing edge cases, and a final quality grade A-F.',
      }, ['codex', 'run']),
    ],
  ),
  tpl(
    'mcp-code-graph-qa',
    'engineering',
    'MCP Code Graph + Memory Q&A',
    '🔌',
    'Call Brain MCP tools for code + memory context, then answer.',
    'Demonstrates MCP tool integration: calls the Brain MCP server\'s `code_graph_query` and `memory_recall` tools over JSON-RPC, then a Principal Architect answers the question grounded in both, and saves the answer.',
    ['mcp', 'llm'],
    [
      n('code', 'MCP: code_graph_query', 'mcp_tool', 0, 0, { mcp_url: BRAIN_MCP_URL, tool_name: 'code_graph_query', arguments: { query: '{{prompt}}', limit: 20 }, bearer_token: '' }),
      n('recall', 'MCP: memory_recall', 'mcp_tool', 0, 2, { mcp_url: BRAIN_MCP_URL, tool_name: 'memory_recall', arguments: { query: '{{prompt}}', limit: 10 }, bearer_token: '' }),
      n('answer', 'Architect Answer', 'crew_agent', 1, 1, {
        ...persona('principal_architect'),
        goal: 'Answer the question precisely using code graph and prior decisions.',
        task: 'Question: {{prompt}}\n\nCode graph:\n{{code.output}}\n\nPrior decisions & memories:\n{{recall.output}}\n\nAnswer with references to files/symbols and earlier decisions.',
        auto_inject_upstream: false,
      }, ['code', 'recall']),
      n('save', 'Save Answer', 'store_memory', 2, 1, {
        topic: 'engineering-qa',
        thread_title: 'Q: {{prompt}}',
        source_agent: 'brain-workflow',
        content: '{{answer.output}}',
      }, ['answer']),
    ],
  ),

  // ------------------------------------------------------------- RESEARCH ---
  tpl(
    'web-search-fetch-fact-check',
    'research',
    'Web Search → Fetch → Fact-Check Pipeline',
    '🔎',
    'Read the top sources in full, then cross-check every claim.',
    'Runs a zero-key web search, fetches the full text of the top two results, a Web Intelligence Researcher extracts claims with citations, and a Lead Judge cross-checks them for contradictions and assigns confidence.',
    ['web_search', 'web_fetch', 'llm'],
    [
      n('search', 'Web Search', 'web_search', 0, 1, { provider: 'auto', query: '{{prompt}}', max_results: 6 }),
      n('page1', 'Fetch Top Result', 'web_fetch', 1, 0, { url: '{{search.results.0.url}}', max_chars: 14000 }, ['search']),
      n('page2', 'Fetch 2nd Result', 'web_fetch', 1, 2, { url: '{{search.results.1.url}}', max_chars: 14000 }, ['search']),
      n('research', 'Extract Claims', 'crew_agent', 2, 1, {
        ...persona('web_researcher'),
        task: 'Question: {{prompt}}\n\nSource A ({{page1.url}}): {{page1.text}}\n\nSource B ({{page2.url}}): {{page2.text}}\n\nOther results:\n{{search.output}}\n\nExtract key claims answering the question, each with its URL.',
        auto_inject_upstream: false,
      }, ['page1', 'page2']),
      n('factcheck', 'Fact-Check Verdict', 'crew_synthesizer', 3, 1, {
        ...persona('lead_judge'),
        role: 'Fact-Check Editor',
        rubric: 'For each claim: SUPPORTED / CONTESTED / UNSUPPORTED with reasoning and citations. Finish with a 3-sentence answer to the original question and an overall confidence level.',
      }, ['research']),
    ],
  ),
  tpl(
    'competitive-intel-parallel-map',
    'research',
    'Competitive Intelligence Map',
    '🗺️',
    'Search competitors, summarize each result in parallel, analyze.',
    'Searches for competitors in a market, a Parallel Map summarizes each search result concurrently with an LLM (positioning, pricing, differentiators), and a strategist builds a competitive landscape with whitespace opportunities.',
    ['web_search', 'parallel_map', 'llm'],
    [
      n('search', 'Find Competitors', 'web_search', 0, 1, { provider: 'auto', query: '{{prompt}} competitors alternatives pricing', max_results: 10 }),
      n('profiles', 'Profile Each Result', 'parallel_map', 1, 1, {
        items_source: '{{search.results}}',
        mode: 'llm',
        system_prompt: 'You are a competitive analyst. Be factual and brief.',
        prompt: 'Result #{{index}}: {{item.title}} — {{item.url}}\n{{item.snippet}}\n\nIn <=4 bullets: company/product, positioning, pricing signal, key differentiator.',
        max_items: 10,
      }, ['search']),
      n('landscape', 'Competitive Landscape', 'crew_agent', 2, 1, {
        ...persona('product_strategist'),
        goal: 'Map the competitive landscape and identify whitespace.',
        task: 'Market: {{prompt}}\n\nCompetitor profiles:\n{{profiles.output}}\n\nProduce: comparison table, clusters/segments, whitespace opportunities, and 3 positioning recommendations.',
        auto_inject_upstream: false,
      }, ['profiles']),
      n('save', 'Save Intel', 'store_memory', 3, 1, {
        topic: 'market-research',
        thread_title: 'Competitive intel: {{prompt}}',
        source_agent: 'brain-workflow',
        content: '{{landscape.output}}',
      }, ['landscape']),
    ],
  ),
  tpl(
    'private-local-ollama-deep-dive',
    'research',
    'Private Deep-Dive (Local Ollama Only)',
    '🔒',
    'Brain memory + web results analyzed entirely on a local model.',
    'Keeps analysis on-prem: combines your Brain knowledge graph with public web results and runs the analysis on a local Ollama model via the provider router — no cloud LLM calls.',
    ['local_llm:ollama', 'brain_graph', 'web_search'],
    [
      n('memory', 'Brain Memory Context', 'graph_query', 0, 0, { query: '{{prompt}}' }),
      n('web', 'Public Web Context', 'web_search', 0, 2, { provider: 'auto', query: '{{prompt}}', max_results: 5 }),
      n('analyst', 'Local Analyst (Ollama)', 'crew_agent', 1, 1, {
        ...persona('web_researcher'),
        execution_mode: 'local',
        provider_kind: 'ollama',
        base_url: 'http://127.0.0.1:11434',
        model: 'llama3.1:8b',
        task: 'Topic: {{prompt}}\n\nPrivate knowledge:\n{{memory.output}}\n\nPublic web:\n{{web.output}}\n\nCombine both into a deep-dive brief; mark which insights come from private vs public sources.',
        auto_inject_upstream: false,
      }, ['memory', 'web']),
      n('save', 'Save Deep-Dive', 'store_memory', 2, 1, {
        topic: 'research',
        thread_title: 'Deep-dive: {{prompt}}',
        source_agent: 'ollama',
        content: '{{analyst.output}}',
      }, ['analyst']),
    ],
  ),
  tpl(
    'github-release-watcher',
    'research',
    'GitHub Release & Breaking-Change Watcher',
    '📦',
    'Fetch latest releases, assess impact, alert on breaking changes.',
    'Calls the GitHub Releases REST API for a repository, extracts the latest release notes, an analyst assesses upgrade impact as JSON, and a Condition Router stores an alert only when breaking changes are detected.',
    ['http', 'llm', 'json_mode', 'branching'],
    [
      n('releases', 'GitHub Releases API', 'http_request', 0, 1, {
        method: 'GET',
        url: 'https://api.github.com/repos/{{input.repo}}/releases?per_page=3',
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'brain-workflows' },
        timeout_seconds: 20,
        fail_on_error: true,
      }),
      n('latest', 'Extract Latest Notes', 'transform_json', 1, 1, { mode: 'extract_path', source: '{{releases.json}}', path: '0.body' }, ['releases']),
      n('impact', 'Upgrade Impact (JSON)', 'crew_agent', 2, 1, {
        ...persona('principal_architect'),
        expected_output: 'json',
        goal: 'Assess upgrade impact of the latest release.',
        task: 'Repository {{input.repo}} latest release notes:\n{{latest.output}}\n\nReturn JSON {"breaking":true|false,"summary":"","breaking_changes":[""],"migration_steps":[""]}',
        auto_inject_upstream: false,
      }, ['latest']),
      n('router', 'Breaking Changes?', 'condition_router', 3, 1, { left: '{{impact.json.breaking}}', operator: 'is_true', right: '' }, ['impact']),
      n('alert', 'Store Upgrade Alert', 'store_memory', 4, 0, {
        topic: 'dependency-alerts',
        thread_title: 'Breaking release: {{input.repo}}',
        source_agent: 'brain-workflow',
        content: '⚠️ {{impact.json.summary}}\n\nBreaking: {{impact.json.breaking_changes}}\n\nMigration: {{impact.json.migration_steps}}',
      }, ['router:true']),
    ],
  ),

  // ------------------------------------------------------------- DATABASE ---
  tpl(
    'sql-parallel-map-analyst',
    'database',
    'SQL → Parallel Map → AI Analyst',
    '🧮',
    'Query failed runs, diagnose each row in parallel, then synthesize.',
    'Runs a read-only SQL query for recent failed task runs, fans out an LLM diagnosis per row with Parallel Map, and a SQL Data Scientist aggregates the per-row diagnoses into failure patterns and fixes.',
    ['sql', 'parallel_map', 'llm'],
    [
      n('failures', 'Recent Failed Runs', 'db_query', 0, 1, {
        db_kind: 'brain_postgres',
        read_only: true,
        max_rows: 20,
        sql: "SELECT id, title, agent_type, left(coalesce(error, ''), 600) AS error, created_at FROM task_runs WHERE status = 'failed' AND created_at > now() - interval '7 days' ORDER BY created_at DESC LIMIT 20",
      }),
      n('diagnose', 'Diagnose Each Failure', 'parallel_map', 1, 1, {
        items_source: '{{failures.rows}}',
        mode: 'llm',
        system_prompt: 'You are an SRE. Diagnose failures from error text. Be terse.',
        prompt: 'Run "{{item.title}}" ({{item.agent_type}}) failed with:\n{{item.error}}\n\nReturn: likely cause (1 line), category (config/auth/network/code/data/timeout), fix (1 line).',
        max_items: 20,
      }, ['failures']),
      n('analyst', 'Failure Pattern Analyst', 'crew_agent', 2, 1, {
        ...persona('sql_data_scientist'),
        task: 'Per-failure diagnoses:\n{{diagnose.output}}\n\nRaw rows: {{failures.row_count}} failures.\n\nGroup into patterns, quantify each category, rank fixes by number of failures resolved.',
        auto_inject_upstream: false,
      }, ['diagnose']),
      n('save', 'Save Analysis', 'store_memory', 3, 1, {
        topic: 'ops-analytics',
        thread_title: 'Failed runs analysis',
        source_agent: 'brain-workflow',
        content: '{{analyst.output}}',
      }, ['analyst']),
    ],
  ),
  tpl(
    'brain-database-health-report',
    'database',
    'Brain Database Health Report',
    '🩺',
    'Three SQL probes → data scientist → formatted health report.',
    'Measures memory volume by type, embedding pipeline health and workflow run outcomes with three parallel read-only SQL queries, then a SQL Data Scientist interprets them and a template renders a clean report.',
    ['sql', 'llm'],
    [
      n('types', 'Memories by Type', 'db_query', 0, 0, {
        db_kind: 'brain_postgres',
        read_only: true,
        sql: "SELECT coalesce(memory_type, 'conversation') AS memory_type, count(*) AS total, count(*) FILTER (WHERE created_at > now() - interval '7 days') AS last_7d FROM memories GROUP BY 1 ORDER BY 2 DESC",
      }),
      n('embeddings', 'Embedding Pipeline', 'db_query', 0, 1, {
        db_kind: 'brain_postgres',
        read_only: true,
        sql: 'SELECT embedding_status, count(*) AS total, max(updated_at) AS last_update FROM memories GROUP BY 1 ORDER BY 2 DESC',
      }),
      n('runs', 'Workflow Run Outcomes', 'db_query', 0, 2, {
        db_kind: 'brain_postgres',
        read_only: true,
        sql: "SELECT status, count(*) AS total, round(avg(extract(epoch FROM (finished_at - started_at)))::numeric, 1) AS avg_secs FROM task_runs WHERE created_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC",
      }),
      n('interpret', 'Data Scientist Interpretation', 'crew_agent', 1, 1, {
        ...persona('sql_data_scientist'),
        task: 'Memories by type: {{types.rows}}\nEmbedding status: {{embeddings.rows}}\nRun outcomes (30d): {{runs.rows}}\n\nAssess health (green/yellow/red per area), quantify backlog/failure rates, and list concrete remediation steps.',
        auto_inject_upstream: false,
      }, ['types', 'embeddings', 'runs']),
      n('report', 'Render Report', 'transform_json', 2, 1, {
        mode: 'template',
        template: '# 🩺 Brain Health Report\n\n{{interpret.output}}\n\n---\n<details><summary>Raw data</summary>\n\nTypes: {{types.rows}}\n\nEmbeddings: {{embeddings.rows}}\n\nRuns: {{runs.rows}}\n</details>',
      }, ['interpret']),
    ],
  ),
  tpl(
    'natural-language-to-sql',
    'database',
    'Natural Language → Safe SQL → Insight',
    '💬',
    'LLM writes SQL, a safety router allows only SELECT, then explains.',
    'A SQL author agent translates your question into a read-only Postgres query (JSON), a Condition Router regex-guards that it is a SELECT/WITH statement, the query runs read-only, and an analyst explains the results in plain English.',
    ['llm', 'json_mode', 'sql', 'branching'],
    [
      n('author', 'Write SQL (JSON)', 'crew_agent', 0, 1, {
        ...persona('sql_data_scientist'),
        expected_output: 'json',
        goal: 'Translate the question into one safe, read-only PostgreSQL query.',
        task: 'Brain schema: threads(id,title,summary,current_goal,open_next_steps jsonb,last_agent,updated_at), memories(id,thread_id,memory_type,role,content,summary,source_agent,tags text[],created_at), graph_nodes(id,name,node_type,mention_count), task_runs(id,title,status,agent_type,error,created_at,started_at,finished_at), workflows(id,name,category).\n\nQuestion: {{prompt}}\n\nReturn JSON {"sql":"SELECT ... LIMIT 100","explanation":""}',
        auto_inject_upstream: false,
        temperature: 0,
      }),
      n('guard', 'Is Read-Only SELECT?', 'condition_router', 1, 1, { left: '{{author.json.sql}}', operator: 'regex', right: '(?is)^\\s*(select|with)\\b(?!.*\\b(insert|update|delete|drop|alter|truncate|grant)\\b)' }, ['author']),
      n('query', 'Run Query', 'db_query', 2, 0, { db_kind: 'brain_postgres', read_only: true, max_rows: 100, sql: '{{author.json.sql}}' }, ['guard:true']),
      n('explain', 'Explain Results', 'crew_agent', 3, 0, {
        ...persona('sql_data_scientist'),
        task: 'Question: {{prompt}}\nSQL: {{author.json.sql}}\nRows ({{query.row_count}}): {{query.rows}}\n\nAnswer the question in plain English with the key numbers.',
        auto_inject_upstream: false,
      }, ['query']),
      n('refuse', 'Reject Unsafe SQL', 'transform_json', 2, 2, {
        mode: 'template',
        template: '⛔ The generated SQL was rejected by the read-only guard:\n\n```sql\n{{author.json.sql}}\n```',
      }, ['guard:false']),
    ],
  ),
  tpl(
    'activity-anomaly-detector',
    'database',
    'Activity Anomaly Detector',
    '📉',
    'Daily volume time-series → anomaly JSON → alert only if anomalous.',
    'Builds a 14-day daily memory volume time-series per agent, a data scientist flags statistically unusual spikes or drops as JSON, and the Condition Router stores an alert only when an anomaly is detected.',
    ['sql', 'llm', 'json_mode', 'branching'],
    [
      n('series', 'Daily Volume (14d)', 'db_query', 0, 1, {
        db_kind: 'brain_postgres',
        read_only: true,
        max_rows: 200,
        sql: "SELECT date_bucket AS day, source_agent, count(*) AS memories FROM memories WHERE date_bucket > current_date - 14 GROUP BY 1, 2 ORDER BY 1, 2",
      }),
      n('detect', 'Detect Anomalies (JSON)', 'crew_agent', 1, 1, {
        ...persona('sql_data_scientist'),
        expected_output: 'json',
        goal: 'Detect unusual spikes/drops in daily activity.',
        task: 'Daily volume rows:\n{{series.rows}}\n\nUsing mean/stddev per agent, return JSON {"anomaly":true|false,"findings":[{"day":"","agent":"","value":0,"expected":0,"direction":"spike|drop"}],"summary":""}',
        auto_inject_upstream: false,
        temperature: 0,
      }, ['series']),
      n('router', 'Anomaly Found?', 'condition_router', 2, 1, { left: '{{detect.json.anomaly}}', operator: 'is_true', right: '' }, ['detect']),
      n('alert', 'Store Anomaly Alert', 'store_memory', 3, 0, {
        topic: 'ops-analytics',
        thread_title: 'Activity anomaly',
        source_agent: 'brain-workflow',
        content: '📉 {{detect.json.summary}}\n\n{{detect.json.findings}}',
      }, ['router:true']),
      n('ok', 'All Clear', 'transform_json', 3, 2, { mode: 'template', template: '✅ No activity anomalies in the last 14 days. {{detect.json.summary}}' }, ['router:false']),
    ],
  ),

  // --------------------------------------------------------------- DEVOPS ---
  tpl(
    'incident-triage-router',
    'devops',
    'Incident Triage Router',
    '🚨',
    'Health check → if failing: collect logs → SRE diagnosis → record.',
    'Probes a health endpoint without failing the run, a Condition Router checks the HTTP status, and on failure collects recent service logs and hands them to a DevOps SRE Diagnostician whose runbook is stored as an incident memory. Healthy checks produce a short OK note.',
    ['http', 'shell', 'llm', 'branching'],
    [
      n('health', 'Health Check', 'http_request', 0, 1, { method: 'GET', url: '{{input.health_url}}', timeout_seconds: 10, fail_on_error: false }),
      n('router', 'Status ≥ 400?', 'condition_router', 1, 1, { left: '{{health.status}}', operator: 'gt', right: '399' }, ['health']),
      n('logs', 'Collect Logs', 'shell_cmd', 2, 0, { command: 'journalctl -u {{input.service}} --since "-30 min" --no-pager | tail -n 300 || docker logs --tail 300 {{input.service}} 2>&1', timeout_seconds: 60 }, ['router:true']),
      n('sre', 'SRE Diagnosis', 'crew_agent', 3, 0, {
        ...persona('devops_sre'),
        task: 'Service {{input.service}} health check returned HTTP {{health.status}}:\n{{health.text}}\n\nRecent logs:\n{{logs.stdout}}\n\nGive ranked root-cause hypotheses, confirming checks, immediate mitigation and durable fix.',
        auto_inject_upstream: false,
      }, ['logs']),
      n('record', 'Record Incident', 'store_memory', 4, 0, {
        topic: 'incidents',
        thread_title: 'Incident: {{input.service}}',
        source_agent: 'brain-sre',
        content: '{{sre.output}}',
      }, ['sre']),
      n('healthy', 'Healthy Note', 'transform_json', 2, 2, { mode: 'template', template: '✅ {{input.service}} healthy (HTTP {{health.status}}).' }, ['router:false']),
    ],
  ),
  tpl(
    'failed-runs-postmortem',
    'devops',
    'Failed Workflow Runs Postmortem',
    '🧯',
    'Only writes a postmortem when the last 24h had failures.',
    'Queries the last 24 hours of failed task runs; if any exist, an SRE writes a blameless postmortem (timeline, impact, root causes, action items) and saves it — otherwise records a clean bill of health.',
    ['sql', 'llm', 'branching'],
    [
      n('failed', 'Failed Runs (24h)', 'db_query', 0, 1, {
        db_kind: 'brain_postgres',
        read_only: true,
        max_rows: 50,
        sql: "SELECT title, agent_type, left(coalesce(error, ''), 400) AS error, started_at, finished_at FROM task_runs WHERE status = 'failed' AND created_at > now() - interval '24 hours' ORDER BY created_at",
      }),
      n('router', 'Any Failures?', 'condition_router', 1, 1, { left: '{{failed.row_count}}', operator: 'gt', right: '0' }, ['failed']),
      n('postmortem', 'Blameless Postmortem', 'crew_agent', 2, 0, {
        ...persona('devops_sre'),
        goal: 'Write a blameless postmortem for the last 24h of failures.',
        task: '{{failed.row_count}} failed runs:\n{{failed.rows}}\n\nWrite: Summary, Timeline, Impact, Root causes (grouped), What went well, Action items (owner + priority).',
        auto_inject_upstream: false,
      }, ['router:true']),
      n('save', 'Save Postmortem', 'store_memory', 3, 0, {
        topic: 'incidents',
        thread_title: 'Daily postmortem',
        source_agent: 'brain-sre',
        content: '{{postmortem.output}}',
      }, ['postmortem']),
      n('clean', 'Clean Bill of Health', 'transform_json', 2, 2, { mode: 'template', template: '✅ No failed workflow runs in the last 24 hours.' }, ['router:false']),
    ],
  ),
  tpl(
    'host-resource-docker-audit',
    'devops',
    'Host Resource & Docker Audit',
    '🖥️',
    'Disk, memory and container state → SRE capacity report.',
    'Collects disk usage, memory/load and Docker container status with three parallel shell commands, then a DevOps SRE produces a capacity and hygiene report with safe cleanup suggestions.',
    ['shell', 'llm'],
    [
      n('disk', 'Disk Usage', 'shell_cmd', 0, 0, { command: 'df -h -x tmpfs -x devtmpfs; echo; du -sh /var/lib/docker 2>/dev/null || true', timeout_seconds: 60 }),
      n('mem', 'Memory & Load', 'shell_cmd', 0, 1, { command: 'free -h; echo; uptime; echo; ps aux --sort=-%mem | head -n 12', timeout_seconds: 30 }),
      n('docker', 'Containers', 'shell_cmd', 0, 2, { command: 'docker ps -a 2>&1 | head -n 40; echo; docker system df 2>&1', timeout_seconds: 60 }),
      n('report', 'SRE Capacity Report', 'crew_agent', 1, 1, {
        ...persona('devops_sre'),
        goal: 'Assess host capacity and hygiene; recommend safe actions.',
        task: 'Disk:\n{{disk.stdout}}\n\nMemory/Load:\n{{mem.stdout}}\n\nDocker:\n{{docker.stdout}}\n\nReport: status per resource (ok/warn/critical with thresholds), unhealthy/exited containers, top memory consumers, and SAFE cleanup commands (with warnings).',
        auto_inject_upstream: false,
      }, ['disk', 'mem', 'docker']),
      n('save', 'Save Audit', 'store_memory', 2, 1, {
        topic: 'infrastructure',
        thread_title: 'Host audit',
        source_agent: 'brain-sre',
        content: '{{report.output}}',
      }, ['report']),
    ],
  ),
  tpl(
    'pre-deploy-readiness-gate',
    'devops',
    'Pre-Deploy Readiness Gate',
    '🚦',
    'Git state + health + changes → judge GO/NO-GO before deploying.',
    'Gathers uncommitted changes, recent commits and a live health check in parallel, a Lead Judge issues a structured GO / NO-GO decision as JSON, and the Condition Router records the release approval or the blocking reasons.',
    ['shell', 'http', 'llm', 'json_mode', 'branching'],
    [
      n('git', 'Git State', 'shell_cmd', 0, 0, { command: 'git status --short; echo ---; git --no-pager log --oneline -15; echo ---; git --no-pager diff --stat HEAD~5..HEAD', timeout_seconds: 30 }),
      n('health', 'Current Health', 'http_request', 0, 2, { method: 'GET', url: '{{input.health_url}}', timeout_seconds: 10, fail_on_error: false }),
      n('judge', 'GO / NO-GO Judge', 'crew_synthesizer', 1, 1, {
        ...persona('lead_judge'),
        role: 'Release Manager',
        expected_output: 'json',
        rubric: 'Block if: uncommitted changes, current health non-2xx, or risky migrations/infra changes without notes. Return JSON {"go":true|false,"risk":"low|medium|high","blockers":[""],"release_notes":""}',
      }, ['git', 'health']),
      n('router', 'GO?', 'condition_router', 2, 1, { left: '{{judge.json.go}}', operator: 'is_true', right: '' }, ['judge']),
      n('approve', 'Record Release Approval', 'store_memory', 3, 0, {
        topic: 'releases',
        thread_title: 'Release approved',
        source_agent: 'brain-release',
        content: '✅ GO (risk {{judge.json.risk}})\n\n{{judge.json.release_notes}}',
      }, ['router:true']),
      n('block', 'Record Blockers', 'store_memory', 3, 2, {
        topic: 'releases',
        thread_title: 'Release blocked',
        source_agent: 'brain-release',
        content: '⛔ NO-GO (risk {{judge.json.risk}})\n\nBlockers: {{judge.json.blockers}}',
      }, ['router:false']),
    ],
  ),
];

// =============================================================================
// Graph helpers
// =============================================================================

const LAYOUT_COL_W = 330;
const LAYOUT_ROW_H = 195;
const LAYOUT_ORIGIN = 60;

function collectUpstream(nodes: WorkflowNodeSpec[], edges: WorkflowEdgeSpec[]): Map<string, Set<string>> {
  const keys = new Set(nodes.map((nd) => nd.key));
  const up = new Map<string, Set<string>>();
  for (const nd of nodes) up.set(nd.key, new Set());
  for (const nd of nodes) {
    for (const d of nd.depends_on || []) {
      if (keys.has(d) && d !== nd.key) up.get(nd.key)!.add(d);
    }
  }
  for (const e of edges || []) {
    if (keys.has(e.from) && keys.has(e.to) && e.from !== e.to) up.get(e.to)!.add(e.from);
  }
  return up;
}

/**
 * Clean left-to-right topological stage layout.
 * x = stage * 330 + 60; nodes in each stage are vertically centered relative to the tallest stage.
 */
export function computeAutoLayout(nodes: WorkflowNodeSpec[], edges: WorkflowEdgeSpec[]): WorkflowNodeSpec[] {
  if (!nodes.length) return [];
  const up = collectUpstream(nodes, edges);
  const stage = new Map<string, number>();
  const visiting = new Set<string>();

  const depthOf = (key: string): number => {
    const cached = stage.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) return 0; // cycle guard
    visiting.add(key);
    let d = 0;
    for (const p of up.get(key) || []) d = Math.max(d, depthOf(p) + 1);
    visiting.delete(key);
    stage.set(key, d);
    return d;
  };
  for (const nd of nodes) depthOf(nd.key);

  const byStage = new Map<number, WorkflowNodeSpec[]>();
  for (const nd of nodes) {
    const s = stage.get(nd.key) || 0;
    if (!byStage.has(s)) byStage.set(s, []);
    byStage.get(s)!.push(nd);
  }
  // Order within a stage by the average row of upstream nodes to reduce edge crossings.
  const rowOf = new Map<string, number>();
  const stages = [...byStage.keys()].sort((a, b) => a - b);
  for (const s of stages) {
    const list = byStage.get(s)!;
    const originalIndex = new Map(nodes.map((nd, i) => [nd.key, i]));
    list.sort((a, b) => {
      const avg = (nd: WorkflowNodeSpec) => {
        const ps = [...(up.get(nd.key) || [])].map((p) => rowOf.get(p)).filter((v): v is number => v !== undefined);
        return ps.length ? ps.reduce((x, y) => x + y, 0) / ps.length : originalIndex.get(nd.key)!;
      };
      const diff = avg(a) - avg(b);
      return diff !== 0 ? diff : originalIndex.get(a.key)! - originalIndex.get(b.key)!;
    });
    list.forEach((nd, i) => rowOf.set(nd.key, i));
  }

  const maxCount = Math.max(...stages.map((s) => byStage.get(s)!.length));
  const pos = new Map<string, { x: number; y: number }>();
  for (const s of stages) {
    const list = byStage.get(s)!;
    const offset = (maxCount - list.length) / 2;
    list.forEach((nd, i) => {
      pos.set(nd.key, {
        x: s * LAYOUT_COL_W + LAYOUT_ORIGIN,
        y: Math.round((offset + i) * LAYOUT_ROW_H + LAYOUT_ORIGIN),
      });
    });
  }
  return nodes.map((nd) => ({ ...nd, position: pos.get(nd.key) || { x: LAYOUT_ORIGIN, y: LAYOUT_ORIGIN } }));
}

function hasValidPosition(nd: WorkflowNodeSpec): boolean {
  const p = nd.position;
  return !!p && typeof p.x === 'number' && typeof p.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y);
}

/**
 * Normalizes a graph spec: drops dangling edges, synchronizes `edges` <-> `depends_on`
 * (union of both), assigns stable edge ids and auto-layout positions to nodes missing one.
 */
export function normalizeGraphSpec(spec?: WorkflowGraphSpec | null): WorkflowGraphSpec {
  const rawNodes = Array.isArray(spec?.nodes) ? spec!.nodes : [];
  const rawEdges = Array.isArray(spec?.edges) ? spec!.edges : [];

  const seen = new Set<string>();
  const nodes: WorkflowNodeSpec[] = [];
  for (const nd of rawNodes) {
    if (!nd || typeof nd.key !== 'string' || !nd.key || seen.has(nd.key)) continue;
    seen.add(nd.key);
    nodes.push({
      ...nd,
      title: nd.title || nd.key,
      node_type: nd.node_type || 'agent_task',
      config: nd.config && typeof nd.config === 'object' ? nd.config : {},
    });
  }

  const edgeMap = new Map<string, WorkflowEdgeSpec>();
  for (const e of rawEdges) {
    if (!e || !seen.has(e.from) || !seen.has(e.to) || e.from === e.to) continue;
    const k = `${e.from}->${e.to}`;
    if (!edgeMap.has(k)) edgeMap.set(k, { ...e, id: e.id || `e-${e.from}-${e.to}` });
  }
  for (const nd of nodes) {
    for (const d of nd.depends_on || []) {
      if (!seen.has(d) || d === nd.key) continue;
      const k = `${d}->${nd.key}`;
      if (!edgeMap.has(k)) edgeMap.set(k, { id: `e-${d}-${nd.key}`, from: d, to: nd.key });
    }
  }
  const edges = [...edgeMap.values()];

  const deps = new Map<string, string[]>();
  for (const nd of nodes) deps.set(nd.key, []);
  for (const e of edges) {
    const list = deps.get(e.to)!;
    if (!list.includes(e.from)) list.push(e.from);
  }

  let normalized = nodes.map((nd) => ({ ...nd, depends_on: deps.get(nd.key) || [] }));
  if (normalized.some((nd) => !hasValidPosition(nd))) {
    const laid = new Map(computeAutoLayout(normalized, edges).map((nd) => [nd.key, nd.position]));
    normalized = normalized.map((nd) => (hasValidPosition(nd) ? nd : { ...nd, position: laid.get(nd.key) }));
  }

  const out: WorkflowGraphSpec = { nodes: normalized, edges };
  if (spec?.viewport && typeof spec.viewport.zoom === 'number') out.viewport = spec.viewport;
  return out;
}

function str(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return '';
  }
}

function clip(s: string, max = 90): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const OPERATOR_LABELS: Record<string, string> = {
  contains: 'contains',
  not_contains: 'does not contain',
  equals: '=',
  not_equals: '≠',
  not_empty: 'is not empty',
  is_empty: 'is empty',
  gt: '>',
  lt: '<',
  regex: 'matches',
  is_true: 'is true',
};

/** Crisp, human-readable one-liner describing what a node will do. */
export function summarizeNodeCard(node: WorkflowNodeSpec): string {
  const c = (node.config || {}) as Record<string, unknown>;
  const meta = getStepTypeMeta(node.node_type);
  const model = str(c.model);
  const modelTag = model ? `${model} · ` : '';
  switch (meta.type) {
    case 'crew_agent': {
      const role = str(c.role);
      const goal = str(c.goal) || str(c.task) || str(c.prompt);
      const provider = str(c.provider_kind);
      const head = [role, model || provider].filter(Boolean).join(' · ');
      return clip(head ? `${head} — ${goal}` : goal || 'AI agent');
    }
    case 'cli_agent': {
      const cli = str(c.cli_name) || 'claude';
      const goal = str(c.goal) || str(c.task);
      return clip(`${cli}${model ? ` (${model})` : ''} — ${goal || 'headless CLI agent'}`);
    }
    case 'crew_synthesizer':
      return clip(`${modelTag}Merge upstream — ${str(c.goal) || str(c.rubric) || 'synthesize upstream outputs'}`);
    case 'agent_task':
      return clip(`${str(c.agent_type) || 'brain agent'} — ${str(c.prompt) || str(c.task) || '{{prompt}}'}`);
    case 'db_query': {
      const kind = str(c.db_kind) || 'brain_postgres';
      return clip(`${kind}${c.read_only === false ? ' (rw)' : ''}: ${str(c.sql) || 'SQL query'}`);
    }
    case 'graph_query':
      return clip(`Graph: ${str(c.query) || str(c.q) || '{{prompt}}'}${str(c.file_path) ? ` in ${str(c.file_path)}` : ''}`);
    case 'store_memory':
      return clip(`→ topic "${str(c.topic) || 'agent-runs'}"${str(c.thread_title) ? ` · ${str(c.thread_title)}` : ''}`);
    case 'connector_fetch': {
      const t = str(c.memory_type) || 'all';
      const h = str(c.since_hours);
      const q = str(c.query);
      return clip(`${t}${h ? ` · last ${h}h` : ''}${q ? ` · "${q}"` : ''} · limit ${str(c.limit) || '20'}`);
    }
    case 'web_search':
      return clip(`${str(c.provider) || 'auto'}: "${str(c.query) || '{{prompt}}'}" · top ${str(c.max_results) || '6'}`);
    case 'web_fetch':
      return clip(`GET ${str(c.url) || '(no url)'}`);
    case 'http_request':
      return clip(`${(str(c.method) || 'GET').toUpperCase()} ${str(c.url) || '(no url)'}`);
    case 'mcp_tool':
      return clip(`${str(c.tool_name) || '(tool)'} @ ${str(c.mcp_url) || 'Brain MCP'}`);
    case 'shell_cmd':
      return clip(`$ ${str(c.command) || '(no command)'}`);
    case 'condition_router': {
      const op = str(c.operator) || 'contains';
      const right = ['not_empty', 'is_empty', 'is_true'].includes(op) ? '' : ` ${str(c.right)}`;
      return clip(`If ${str(c.left) || '(value)'} ${OPERATOR_LABELS[op] || op}${right}`);
    }
    case 'parallel_map': {
      const mode = str(c.mode) || 'llm';
      const body = mode === 'http' ? str(c.url) : mode === 'template' ? str(c.template) : str(c.prompt);
      return clip(`Map ${mode} over ${str(c.items_source) || '(items)'} (≤${str(c.max_items) || '25'}) — ${body}`);
    }
    case 'transform_json': {
      const mode = str(c.mode) || 'template';
      if (mode === 'extract_path') return clip(`Extract "${str(c.path)}" from ${str(c.source) || 'upstream'}`);
      if (mode === 'parse_json') return clip(`Parse JSON from ${str(c.source) || 'upstream'}`);
      return clip(`Template: ${str(c.template) || '(empty)'}`);
    }
    default:
      return clip(meta.description);
  }
}
