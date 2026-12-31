import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpDown,
  BookmarkPlus,
  Bot,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  FolderGit2,
  History,
  LayoutGrid,
  Loader2,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  SquareCheck,
  Terminal,
  Trash2,
  Workflow,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatDateTime, formatRelativeTime } from '../lib/agents';
import {
  BUILTIN_WORKFLOW_TEMPLATES,
  TEMPLATE_CATEGORIES,
  getStepTypeMeta,
  normalizeGraphSpec,
  type TemplateCategoryId,
} from '../lib/workflowCatalog';
import { WorkflowCanvasIde } from '../components/workflow/WorkflowCanvasIde';
import {
  PipelineChain,
  StepTypeIcon,
  TemplateGalleryModal,
  prettyCapability,
} from '../components/workflow/TemplateGalleryModal';
import { ProviderSettingsDrawer, type ProviderDrawerTab } from '../components/workflow/ProviderSettingsDrawer';
import type {
  IngestionConnectorDto,
  ProjectDto,
  ScheduledTaskDto,
  TaskRunDetailResponse,
  TaskRunDto,
  WorkflowDbConnectionDto,
  WorkflowDto,
  WorkflowGraphSpec,
  WorkflowProvidersCatalogResponse,
  WorkflowTemplateDto,
  WorkspaceDto,
} from '../types/api';

export interface WorkflowsViewProps {
  refreshSignal: number;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated?: () => void;
  onOpenProjects?: () => void;
}

type ViewMode = 'library' | 'canvas';
type SortMode = 'updated' | 'alpha' | 'steps';
type LibraryCategory = 'all' | 'crews' | 'executive' | 'engineering' | 'research' | 'database' | 'devops' | 'general';
type SchedulesTab = 'schedules' | 'agent' | 'history';

interface CanvasDraft {
  workflowId: string | null;
  name: string;
  description: string;
  category: string;
  defaultProviderId: string;
  defaultModel: string;
  defaultAgentCli: string;
  graphSpec: WorkflowGraphSpec;
  projectId: string;
  workspaceId: string;
}

interface ConfirmState {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
  altLabel?: string;
  onAlt?: () => Promise<void> | void;
}

interface TemplateDraft {
  name: string;
  tagline: string;
  description: string;
  category: string;
  graphSpec: WorkflowGraphSpec;
}

const LIBRARY_CATEGORIES: { id: LibraryCategory; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'crews', label: 'Multi-Agent Crews' },
  { id: 'executive', label: 'Executive' },
  { id: 'engineering', label: 'Engineering' },
  { id: 'research', label: 'Research' },
  { id: 'database', label: 'Database' },
  { id: 'devops', label: 'DevOps' },
  { id: 'general', label: 'General' },
];

const CATEGORY_LABEL: Record<string, string> = {
  crews: 'Multi-Agent Crew',
  executive: 'Executive',
  engineering: 'Engineering',
  research: 'Research',
  database: 'Database',
  devops: 'DevOps',
  general: 'General',
};

const KNOWN_CATEGORIES = new Set(['crews', 'executive', 'engineering', 'research', 'database', 'devops', 'general']);

// =============================================================================
// Helpers
// =============================================================================

function errMsg(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function cloneSpec(spec: WorkflowGraphSpec | null | undefined): WorkflowGraphSpec {
  const raw = spec && Array.isArray(spec.nodes) ? spec : { nodes: [], edges: [] };
  const copy = JSON.parse(JSON.stringify(raw)) as WorkflowGraphSpec;
  try {
    return normalizeGraphSpec(copy);
  } catch {
    return { nodes: copy.nodes || [], edges: copy.edges || [] };
  }
}

function nodeTypes(spec?: WorkflowGraphSpec | null): Set<string> {
  return new Set((spec?.nodes || []).map((n) => String(n.node_type || '')));
}

function inferCategory(spec?: WorkflowGraphSpec | null): LibraryCategory {
  const t = nodeTypes(spec);
  if (t.has('crew_agent') || t.has('crew_synthesizer')) return 'crews';
  if (t.has('db_query')) return 'database';
  if (t.has('connector_fetch')) return 'executive';
  if (t.has('web_search') || t.has('web_fetch')) return 'research';
  if (t.has('shell_cmd') || t.has('http_request')) return 'devops';
  if (t.has('cli_agent')) return 'engineering';
  return 'general';
}

function workflowCategory(wf: WorkflowDto): LibraryCategory {
  const explicit = (wf.category || '').trim().toLowerCase();
  if (explicit && explicit !== 'general' && KNOWN_CATEGORIES.has(explicit)) return explicit as LibraryCategory;
  return inferCategory(wf.graph_spec);
}

function deriveCapabilities(spec: WorkflowGraphSpec): string[] {
  const t = nodeTypes(spec);
  const caps: string[] = [];
  if (t.has('crew_agent') || t.has('crew_synthesizer') || t.has('agent_task')) caps.push('crew_multi_agent');
  if (t.has('cli_agent')) caps.push('agent_cli');
  if (t.has('db_query')) caps.push('database_sql');
  if (t.has('web_search') || t.has('web_fetch')) caps.push('web_search');
  if (t.has('http_request')) caps.push('http');
  if (t.has('condition_router') || t.has('parallel_map')) caps.push('conditional_fanout');
  if (t.has('connector_fetch')) caps.push('connectors');
  if (t.has('mcp_tool')) caps.push('mcp');
  if (t.has('shell_cmd')) caps.push('shell');
  if (t.has('graph_query') || t.has('store_memory')) caps.push('brain_memory');
  return caps;
}

function slugify(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'workflow'
  );
}

interface ExecutorPill {
  kind: 'cli' | 'model' | 'provider';
  label: string;
}

function collectExecutors(wf: WorkflowDto): ExecutorPill[] {
  const seen = new Set<string>();
  const out: ExecutorPill[] = [];
  const push = (kind: ExecutorPill['kind'], label: unknown) => {
    if (typeof label !== 'string') return;
    const clean = label.trim();
    if (!clean || clean === 'brain_graph_agent' || clean === 'default') return;
    const key = `${kind}:${clean}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, label: clean });
  };
  push('cli', wf.default_agent_cli);
  push('model', wf.default_model);
  for (const n of wf.graph_spec?.nodes || []) {
    const c = n.config || {};
    const mode = typeof c.execution_mode === 'string' ? c.execution_mode : '';
    if (n.node_type === 'cli_agent' || mode === 'cli') push('cli', c.cli_name || c.agent_type);
    else if (n.node_type === 'agent_task' && typeof c.agent_type === 'string' && c.agent_type !== 'brain_graph_agent') push('cli', c.agent_type);
    if (mode === 'local' || mode === 'provider') {
      if (typeof c.model !== 'string' || !c.model) push('provider', c.provider_kind);
    }
    push('model', c.model);
  }
  return out;
}

function statusPillClasses(status: string): string {
  switch (status) {
    case 'completed':
      return 'bg-[var(--success-soft)] border-[var(--success-border)] text-[var(--success)]';
    case 'running':
    case 'ready':
    case 'queued':
      return 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)]';
    case 'failed':
      return 'bg-[var(--danger-soft)] border-[var(--danger-border)] text-[var(--danger)]';
    case 'cancelled':
    case 'skipped':
      return 'bg-[var(--warning-soft)] border-[var(--warning-border)] text-[var(--warning)]';
    default:
      return 'bg-[var(--bg-subtle)] border-[var(--border-subtle)] text-[var(--text-muted)]';
  }
}

function StatusBadge({ status }: { status: string }) {
  const live = status === 'running' || status === 'queued';
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium capitalize ${statusPillClasses(status)}`}>
      {live ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : status === 'completed' ? (
        <CheckCircle2 className="h-3 w-3" />
      ) : status === 'failed' ? (
        <XCircle className="h-3 w-3" />
      ) : null}
      {status}
    </span>
  );
}

function formatDurationBetween(start?: string | null, end?: string | null): string {
  if (!start) return '—';
  const s = new Date(start).getTime();
  const e = end ? new Date(end).getTime() : Date.now();
  if (Number.isNaN(s) || Number.isNaN(e) || e < s) return '—';
  const ms = e - s;
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

function describeScheduleHuman(sched: ScheduledTaskDto): string {
  if (sched.schedule_kind === 'interval') {
    const secs = sched.interval_seconds || 0;
    if (secs === 900) return 'Every 15 minutes';
    if (secs === 3600) return 'Every hour';
    if (secs % 3600 === 0 && secs > 0) return `Every ${secs / 3600} hours`;
    if (secs % 60 === 0 && secs > 0) return `Every ${secs / 60} minutes`;
    return `Every ${secs} seconds`;
  }
  if (sched.schedule_kind === 'cron') {
    const expr = (sched.cron_expr || '').trim();
    if (expr === '0 8 * * *') return 'Daily at 8:00 AM UTC';
    if (expr === '0 9 * * 1-5') return 'Weekdays at 9:00 AM UTC';
    if (expr === '0 * * * *') return 'Every hour';
    return `Cron ${expr || '(UTC)'}`;
  }
  if (sched.schedule_kind === 'once') return sched.run_at ? `Once · ${formatDateTime(sched.run_at)}` : 'One-time run';
  return sched.schedule_kind;
}

function makeStarterSpec(): WorkflowGraphSpec {
  let defaults: Record<string, unknown> = {};
  try {
    defaults = { ...(getStepTypeMeta('crew_agent')?.defaultConfig || {}) };
  } catch {
    defaults = {};
  }
  return {
    nodes: [
      {
        key: 'crew_analyst',
        title: 'Crew Analyst',
        node_type: 'crew_agent',
        depends_on: [],
        position: { x: 120, y: 160 },
        config: {
          ...defaults,
          execution_mode: (defaults.execution_mode as string) || 'default',
          role: (defaults.role as string) || 'Senior Research Analyst',
          goal: (defaults.goal as string) || 'Produce a crisp, actionable answer grounded in Brain memory and the indexed codebase.',
          task: (defaults.task as string) || 'Analyze {{prompt}} and summarize the key findings, risks, and next steps.',
        },
      },
    ],
    edges: [],
  };
}

function useNow(intervalMs = 30_000) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setTick((x) => x + 1), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
}

// =============================================================================
// Main View
// =============================================================================

export function WorkflowsView({ refreshSignal, onNotify, onDataMutated, onOpenProjects }: WorkflowsViewProps) {
  useNow();
  const [mode, setMode] = useState<ViewMode>('library');
  const [loading, setLoading] = useState(true);

  // Core data
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowDto[]>([]);
  const [schedules, setSchedules] = useState<ScheduledTaskDto[]>([]);
  const [runs, setRuns] = useState<TaskRunDto[]>([]);
  const [connectors, setConnectors] = useState<IngestionConnectorDto[]>([]);
  const [customTemplates, setCustomTemplates] = useState<WorkflowTemplateDto[]>([]);
  const [dbConnections, setDbConnections] = useState<WorkflowDbConnectionDto[]>([]);
  const [providersCatalog, setProvidersCatalog] = useState<WorkflowProvidersCatalogResponse | null>(null);
  const [providersLoading, setProvidersLoading] = useState(false);

  // Scope filters ('' = all)
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState('');

  // Library filters
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<LibraryCategory>('all');
  const [sortMode, setSortMode] = useState<SortMode>('updated');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busyCardIds, setBusyCardIds] = useState<Set<string>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);

  // Canvas draft
  const [draft, setDraft] = useState<CanvasDraft>(() => ({
    workflowId: null,
    name: 'Untitled Crew Workflow',
    description: '',
    category: 'crews',
    defaultProviderId: '',
    defaultModel: '',
    defaultAgentCli: '',
    graphSpec: makeStarterSpec(),
    projectId: '',
    workspaceId: '',
  }));
  const [isDirty, setIsDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [activeRunId, setActiveRunId] = useState('');
  const [activeRunDetail, setActiveRunDetail] = useState<TaskRunDetailResponse | null>(null);

  // Overlays
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [galleryCategory, setGalleryCategory] = useState<TemplateCategoryId>('all');
  const [providersOpen, setProvidersOpen] = useState(false);
  const [providersTab, setProvidersTab] = useState<ProviderDrawerTab>('cloud');
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [schedulesTab, setSchedulesTab] = useState<SchedulesTab>('schedules');
  const [schedulePresetWorkflowId, setSchedulePresetWorkflowId] = useState('');
  const [templateDraft, setTemplateDraft] = useState<TemplateDraft | null>(null);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const searchRef = useRef<HTMLInputElement | null>(null);

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  const loadCore = useCallback(async () => {
    const results = await Promise.allSettled([
      api.listProjects(),
      api.listWorkspaces(),
      api.listWorkflows(),
      api.listSchedules(),
      api.listRuns({ limit: 80 }),
      api.listConnectors(),
      api.listCustomWorkflowTemplates(),
      api.listWorkflowDbConnections(),
    ]);
    const val = <T,>(r: PromiseSettledResult<T>, fallback: T): T => (r.status === 'fulfilled' ? r.value : fallback);
    setProjects(val(results[0], [] as ProjectDto[]));
    setWorkspaces(val(results[1], [] as WorkspaceDto[]));
    if (results[2].status === 'fulfilled') setWorkflows(results[2].value);
    else onNotify('error', errMsg(results[2].reason, 'Failed to load workflows'));
    setSchedules(val(results[3], [] as ScheduledTaskDto[]));
    setRuns(val(results[4], [] as TaskRunDto[]));
    setConnectors(val(results[5], [] as IngestionConnectorDto[]));
    setCustomTemplates(val(results[6], [] as WorkflowTemplateDto[]));
    setDbConnections(val(results[7], [] as WorkflowDbConnectionDto[]));
    setLoading(false);
  }, [onNotify]);

  const loadProviders = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const [catalog, conns] = await Promise.all([
        api.getWorkflowProvidersCatalog(),
        api.listWorkflowDbConnections().catch(() => null),
      ]);
      setProvidersCatalog(catalog);
      if (conns) setDbConnections(conns);
    } catch {
      // Providers endpoint optional — keep last known catalog
    } finally {
      setProvidersLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCore();
  }, [loadCore, refreshSignal]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  const refreshRuns = useCallback(async () => {
    try {
      setRuns(await api.listRuns({ limit: 80 }));
    } catch {
      // transient
    }
  }, []);

  const loadRunDetail = useCallback(async (runId: string) => {
    if (!runId) {
      setActiveRunDetail(null);
      return null;
    }
    try {
      const detail = await api.getRun(runId);
      setActiveRunDetail(detail);
      return detail;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    void loadRunDetail(activeRunId);
  }, [activeRunId, loadRunDetail, refreshSignal]);

  const activeRunLive =
    activeRunDetail?.run.status === 'running' || activeRunDetail?.run.status === 'queued';
  const anyRunLive = runs.some((r) => r.status === 'running' || r.status === 'queued');

  // Live polling so canvas nodes animate while a run executes (WS refreshSignal also triggers reloads).
  useEffect(() => {
    if (!activeRunLive && !anyRunLive) return;
    const timer = window.setInterval(() => {
      if (activeRunId && activeRunLive) void loadRunDetail(activeRunId);
      void refreshRuns();
    }, activeRunLive ? 1200 : 2500);
    return () => window.clearInterval(timer);
  }, [activeRunLive, anyRunLive, activeRunId, loadRunDetail, refreshRuns]);

  // ---------------------------------------------------------------------------
  // Derived
  // ---------------------------------------------------------------------------

  const scopedWorkspaces = useMemo(
    () => (selectedProjectId ? workspaces.filter((w) => w.project_id === selectedProjectId) : workspaces),
    [workspaces, selectedProjectId],
  );

  const latestRunByWorkflow = useMemo(() => {
    const map = new Map<string, TaskRunDto>();
    for (const r of runs) {
      if (!r.workflow_id) continue;
      const prev = map.get(r.workflow_id);
      if (!prev || new Date(r.created_at).getTime() > new Date(prev.created_at).getTime()) map.set(r.workflow_id, r);
    }
    return map;
  }, [runs]);

  const scheduledWorkflowIds = useMemo(
    () => new Set(schedules.filter((s) => s.enabled && s.workflow_id).map((s) => s.workflow_id as string)),
    [schedules],
  );

  const scopedWorkflows = useMemo(
    () =>
      workflows.filter(
        (wf) =>
          (!selectedProjectId || !wf.project_id || wf.project_id === selectedProjectId) &&
          (!selectedWorkspaceId || !wf.workspace_id || wf.workspace_id === selectedWorkspaceId),
      ),
    [workflows, selectedProjectId, selectedWorkspaceId],
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = { all: scopedWorkflows.length };
    for (const wf of scopedWorkflows) {
      const c = workflowCategory(wf);
      counts[c] = (counts[c] || 0) + 1;
    }
    return counts;
  }, [scopedWorkflows]);

  const visibleWorkflows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = scopedWorkflows.filter((wf) => {
      if (categoryFilter !== 'all' && workflowCategory(wf) !== categoryFilter) return false;
      if (!q) return true;
      const hay = [
        wf.name,
        wf.description,
        wf.category || '',
        CATEGORY_LABEL[workflowCategory(wf)] || '',
        ...(wf.tags || []),
        ...(wf.graph_spec?.nodes || []).map((n) => `${n.title} ${n.node_type}`),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
    const sorted = [...list];
    if (sortMode === 'alpha') sorted.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortMode === 'steps') sorted.sort((a, b) => (b.graph_spec?.nodes?.length || 0) - (a.graph_spec?.nodes?.length || 0));
    else sorted.sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
    return sorted;
  }, [scopedWorkflows, search, categoryFilter, sortMode]);

  const liveRunCount = runs.filter((r) => r.status === 'running' || r.status === 'queued').length;
  const activeScheduleCount = schedules.filter((s) => s.enabled).length;
  const templateCount = (BUILTIN_WORKFLOW_TEMPLATES?.length || 0) + customTemplates.length;
  const builtinCount = BUILTIN_WORKFLOW_TEMPLATES?.length || 0;
  const installedCliCount = (providersCatalog?.detected_clis || []).filter((c) => c.installed).length;
  const localModelCount = (providersCatalog?.local_servers || [])
    .filter((s) => s.reachable)
    .reduce((acc, s) => acc + (s.models?.length || 0), 0);
  const runs24h = useMemo(() => {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    const recent = runs.filter((r) => new Date(r.created_at).getTime() >= cutoff);
    const done = recent.filter((r) => r.status === 'completed' || r.status === 'failed');
    const ok = done.filter((r) => r.status === 'completed').length;
    return { count: recent.length, successRate: done.length ? Math.round((ok / done.length) * 100) : null };
  }, [runs]);

  // ---------------------------------------------------------------------------
  // Canvas lifecycle
  // ---------------------------------------------------------------------------

  const guardDirty = useCallback(
    (action: () => void, saveFirst?: () => Promise<boolean>) => {
      if (mode !== 'canvas' || !isDirty) {
        action();
        return;
      }
      setConfirm({
        title: 'Unsaved changes',
        message: 'This workflow has unsaved changes on the canvas. Save them before continuing?',
        confirmLabel: 'Discard changes',
        danger: true,
        onConfirm: () => {
          setIsDirty(false);
          action();
        },
        altLabel: saveFirst ? 'Save & continue' : undefined,
        onAlt: saveFirst
          ? async () => {
              const ok = await saveFirst();
              if (ok) action();
            }
          : undefined,
      });
    },
    [mode, isDirty],
  );

  const openWorkflowInCanvas = useCallback(
    (wf: WorkflowDto, runId?: string) => {
      setDraft({
        workflowId: wf.id,
        name: wf.name,
        description: wf.description || '',
        category: wf.category || workflowCategory(wf),
        defaultProviderId: wf.default_provider_id || '',
        defaultModel: wf.default_model || '',
        defaultAgentCli: wf.default_agent_cli || '',
        graphSpec: cloneSpec(wf.graph_spec),
        projectId: wf.project_id || selectedProjectId,
        workspaceId: wf.workspace_id || selectedWorkspaceId,
      });
      setIsDirty(false);
      const latest = runId || latestRunByWorkflow.get(wf.id)?.id || '';
      setActiveRunDetail(null);
      setActiveRunId(latest);
      setSelectMode(false);
      setMode('canvas');
    },
    [latestRunByWorkflow, selectedProjectId, selectedWorkspaceId],
  );

  const startNewWorkflow = useCallback(() => {
    setDraft({
      workflowId: null,
      name: 'Untitled Crew Workflow',
      description: '',
      category: 'crews',
      defaultProviderId: '',
      defaultModel: '',
      defaultAgentCli: '',
      graphSpec: makeStarterSpec(),
      projectId: selectedProjectId,
      workspaceId: selectedWorkspaceId,
    });
    setIsDirty(true);
    setActiveRunId('');
    setActiveRunDetail(null);
    setGalleryOpen(false);
    setSelectMode(false);
    setMode('canvas');
  }, [selectedProjectId, selectedWorkspaceId]);

  const startBlankCanvas = useCallback(() => {
    setDraft({
      workflowId: null,
      name: 'Untitled Workflow',
      description: '',
      category: 'general',
      defaultProviderId: '',
      defaultModel: '',
      defaultAgentCli: '',
      graphSpec: { nodes: [], edges: [] },
      projectId: selectedProjectId,
      workspaceId: selectedWorkspaceId,
    });
    setIsDirty(true);
    setActiveRunId('');
    setActiveRunDetail(null);
    setGalleryOpen(false);
    setMode('canvas');
  }, [selectedProjectId, selectedWorkspaceId]);

  const loadTemplateIntoCanvas = useCallback(
    (tpl: WorkflowTemplateDto) => {
      const apply = () => {
        setDraft({
          workflowId: null,
          name: tpl.name,
          description: tpl.description || tpl.tagline || '',
          category: KNOWN_CATEGORIES.has(tpl.category) ? tpl.category : 'general',
          defaultProviderId: '',
          defaultModel: '',
          defaultAgentCli: '',
          graphSpec: cloneSpec(tpl.graph_spec),
          projectId: selectedProjectId,
          workspaceId: selectedWorkspaceId,
        });
        setIsDirty(true);
        setActiveRunId('');
        setActiveRunDetail(null);
        setGalleryOpen(false);
        setSelectMode(false);
        setMode('canvas');
        onNotify('info', `Loaded "${tpl.name}" into the canvas — save to keep it.`);
      };
      guardDirty(apply);
    },
    [guardDirty, onNotify, selectedProjectId, selectedWorkspaceId],
  );

  const upsertWorkflowLocal = (saved: WorkflowDto) =>
    setWorkflows((prev) => [saved, ...prev.filter((w) => w.id !== saved.id)]);

  const persistDraft = useCallback(
    async (asCopy = false): Promise<WorkflowDto | null> => {
      const cleanName = draft.name.trim() || 'Untitled Workflow';
      setSaving(true);
      try {
        let saved: WorkflowDto;
        if (draft.workflowId && !asCopy) {
          saved = await api.updateWorkflow(draft.workflowId, {
            name: cleanName,
            description: draft.description.trim(),
            project_id: draft.projectId || null,
            workspace_id: draft.workspaceId || null,
            graph_spec: draft.graphSpec,
            category: draft.category || 'general',
            default_provider_id: draft.defaultProviderId || null,
            default_model: draft.defaultModel,
            default_agent_cli: draft.defaultAgentCli,
          });
          onNotify('success', `Saved "${saved.name}".`);
        } else {
          saved = await api.createWorkflow({
            name: asCopy ? `${cleanName} (Copy)` : cleanName,
            description: draft.description.trim() || undefined,
            project_id: draft.projectId || undefined,
            workspace_id: draft.workspaceId || undefined,
            graph_spec: draft.graphSpec,
            category: draft.category || 'general',
            default_provider_id: draft.defaultProviderId || undefined,
            default_model: draft.defaultModel || undefined,
            default_agent_cli: draft.defaultAgentCli || undefined,
          });
          onNotify('success', asCopy ? `Saved a copy as "${saved.name}".` : `Created workflow "${saved.name}".`);
        }
        setDraft((d) => ({ ...d, workflowId: saved.id, name: saved.name }));
        setIsDirty(false);
        upsertWorkflowLocal(saved);
        onDataMutated?.();
        return saved;
      } catch (err) {
        onNotify('error', errMsg(err, 'Failed to save workflow'));
        return null;
      } finally {
        setSaving(false);
      }
    },
    [draft, onNotify, onDataMutated],
  );

  const handleRunDraft = useCallback(async () => {
    if ((draft.graphSpec.nodes || []).length === 0) {
      onNotify('info', 'Add at least one step to the canvas before running.');
      return;
    }
    setRunning(true);
    try {
      let targetId = draft.workflowId;
      if (!targetId || isDirty) {
        const saved = await persistDraft(false);
        if (!saved) return;
        targetId = saved.id;
      }
      const run = await api.runWorkflow(targetId, {
        project_id: draft.projectId || undefined,
        workspace_id: draft.workspaceId || undefined,
      });
      onNotify('success', `Started run "${run.title || draft.name}".`);
      setActiveRunDetail(null);
      setActiveRunId(run.id);
      await Promise.all([loadRunDetail(run.id), refreshRuns()]);
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to run workflow'));
    } finally {
      setRunning(false);
    }
  }, [draft, isDirty, persistDraft, onNotify, loadRunDetail, refreshRuns]);

  const handleCancelRun = useCallback(
    async (runId: string) => {
      try {
        await api.cancelRun(runId);
        onNotify('info', 'Run cancellation requested.');
        await Promise.all([loadRunDetail(runId), refreshRuns()]);
      } catch (err) {
        onNotify('error', errMsg(err, 'Failed to cancel run'));
      }
    },
    [onNotify, loadRunDetail, refreshRuns],
  );

  const handleSelectRun = useCallback(
    async (runId: string) => {
      setActiveRunId(runId);
      await loadRunDetail(runId);
    },
    [loadRunDetail],
  );

  const handleOpenScheduleFromCanvas = useCallback(async () => {
    let targetId = draft.workflowId;
    if (!targetId || isDirty) {
      const saved = await persistDraft(false);
      if (!saved) return;
      targetId = saved.id;
    }
    setSchedulePresetWorkflowId(targetId);
    setSchedulesTab('schedules');
    setSchedulesOpen(true);
  }, [draft.workflowId, isDirty, persistDraft]);

  const backToLibrary = useCallback(() => {
    guardDirty(
      () => setMode('library'),
      async () => Boolean(await persistDraft(false)),
    );
  }, [guardDirty, persistDraft]);

  // ---------------------------------------------------------------------------
  // Library card actions
  // ---------------------------------------------------------------------------

  const setCardBusy = (id: string, busy: boolean) =>
    setBusyCardIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });

  const handleRunFromCard = async (wf: WorkflowDto) => {
    setCardBusy(wf.id, true);
    try {
      const run = await api.runWorkflow(wf.id, {
        project_id: wf.project_id || selectedProjectId || undefined,
        workspace_id: wf.workspace_id || selectedWorkspaceId || undefined,
      });
      onNotify('success', `Started "${wf.name}". Open the canvas to watch it live.`);
      setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)]);
      void refreshRuns();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to run workflow'));
    } finally {
      setCardBusy(wf.id, false);
    }
  };

  const handleDuplicate = async (wf: WorkflowDto) => {
    setCardBusy(wf.id, true);
    try {
      const copy = await api.createWorkflow({
        name: `${wf.name} (Copy)`,
        description: wf.description || undefined,
        project_id: wf.project_id || undefined,
        workspace_id: wf.workspace_id || undefined,
        graph_spec: JSON.parse(JSON.stringify(wf.graph_spec || { nodes: [], edges: [] })),
        category: wf.category || undefined,
        tags: wf.tags,
        default_provider_id: wf.default_provider_id || undefined,
        default_model: wf.default_model || undefined,
        default_agent_cli: wf.default_agent_cli || undefined,
      });
      upsertWorkflowLocal(copy);
      onNotify('success', `Duplicated as "${copy.name}".`);
      onDataMutated?.();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to duplicate workflow'));
    } finally {
      setCardBusy(wf.id, false);
    }
  };

  const requestDelete = (wf: WorkflowDto) => {
    setConfirm({
      title: 'Delete workflow?',
      message: (
        <>
          <span className="font-medium text-[var(--text-primary)]">“{wf.name}”</span> will be permanently deleted. Past
          run history is kept.
        </>
      ),
      confirmLabel: 'Delete workflow',
      danger: true,
      onConfirm: async () => {
        try {
          await api.deleteWorkflow(wf.id);
          setWorkflows((prev) => prev.filter((w) => w.id !== wf.id));
          setSelectedIds((prev) => {
            const next = new Set(prev);
            next.delete(wf.id);
            return next;
          });
          onNotify('info', `Deleted "${wf.name}".`);
          onDataMutated?.();
        } catch (err) {
          onNotify('error', errMsg(err, 'Failed to delete workflow'));
        }
      },
    });
  };

  const requestBulkDelete = () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setConfirm({
      title: `Delete ${ids.length} workflow${ids.length === 1 ? '' : 's'}?`,
      message: 'The selected workflows will be permanently deleted. This cannot be undone.',
      confirmLabel: `Delete ${ids.length}`,
      danger: true,
      onConfirm: async () => {
        setBulkDeleting(true);
        try {
          const res = await api.bulkDeleteWorkflows(ids);
          const removed = new Set(ids);
          setWorkflows((prev) => prev.filter((w) => !removed.has(w.id)));
          setSelectedIds(new Set());
          setSelectMode(false);
          onNotify('success', `Deleted ${res?.deleted_count ?? ids.length} workflow${ids.length === 1 ? '' : 's'}.`);
          onDataMutated?.();
        } catch (err) {
          onNotify('error', errMsg(err, 'Bulk delete failed'));
        } finally {
          setBulkDeleting(false);
        }
      },
    });
  };

  const toggleSelected = (id: string) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const allVisibleSelected = visibleWorkflows.length > 0 && visibleWorkflows.every((w) => selectedIds.has(w.id));

  // ---------------------------------------------------------------------------
  // Templates
  // ---------------------------------------------------------------------------

  const openTemplateDialogFor = (source: { name: string; description: string; category: string; graphSpec: WorkflowGraphSpec }) => {
    setTemplateDraft({
      name: source.name,
      tagline: '',
      description: source.description,
      category: KNOWN_CATEGORIES.has(source.category) && source.category !== 'general' ? source.category : inferCategory(source.graphSpec) === 'general' ? 'crews' : inferCategory(source.graphSpec),
      graphSpec: source.graphSpec,
    });
  };

  const handleSaveTemplate = async (e: FormEvent) => {
    e.preventDefault();
    if (!templateDraft) return;
    if (!templateDraft.name.trim()) {
      onNotify('error', 'Give the template a name.');
      return;
    }
    setSavingTemplate(true);
    try {
      const name = templateDraft.name.trim();
      const created = await api.createCustomWorkflowTemplate({
        name,
        slug: `${slugify(name)}-${Date.now().toString(36)}`,
        category: templateDraft.category,
        badge: 'Custom',
        tagline: templateDraft.tagline.trim(),
        description: templateDraft.description.trim(),
        is_builtin: false,
        required_capabilities: deriveCapabilities(templateDraft.graphSpec),
        graph_spec: JSON.parse(JSON.stringify(templateDraft.graphSpec)),
      });
      setCustomTemplates((prev) => [created, ...prev.filter((t) => t.id !== created.id)]);
      onNotify('success', `Saved "${name}" to My Custom Templates.`);
      setTemplateDraft(null);
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to save template'));
    } finally {
      setSavingTemplate(false);
    }
  };

  const handleDeleteCustomTemplate = async (tpl: WorkflowTemplateDto) => {
    try {
      await api.deleteCustomWorkflowTemplate(tpl.id);
      setCustomTemplates((prev) => prev.filter((t) => t.id !== tpl.id));
      onNotify('info', `Deleted template "${tpl.name}".`);
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to delete template'));
    }
  };

  const openGallery = (cat: TemplateCategoryId = 'all') => {
    setGalleryCategory(cat);
    setGalleryOpen(true);
  };

  const openProviders = (tab: ProviderDrawerTab = 'cloud') => {
    setProvidersTab(tab);
    setProvidersOpen(true);
    void loadProviders();
  };

  const openSchedules = (tab: SchedulesTab = 'schedules', presetWorkflowId = '') => {
    setSchedulePresetWorkflowId(presetWorkflowId);
    setSchedulesTab(tab);
    setSchedulesOpen(true);
  };

  // ---------------------------------------------------------------------------
  // Overlays (shared by both modes)
  // ---------------------------------------------------------------------------

  const overlays = (
    <>
      <TemplateGalleryModal
        open={galleryOpen}
        onClose={() => setGalleryOpen(false)}
        customTemplates={customTemplates}
        onLoadTemplate={loadTemplateIntoCanvas}
        onDeleteCustomTemplate={handleDeleteCustomTemplate}
        initialCategory={galleryCategory}
      />
      <ProviderSettingsDrawer
        open={providersOpen}
        onClose={() => setProvidersOpen(false)}
        catalog={providersCatalog}
        dbConnections={dbConnections}
        loading={providersLoading}
        onRefresh={loadProviders}
        onNotify={onNotify}
        initialTab={providersTab}
      />
      {schedulesOpen && (
        <SchedulesRunsPanel
          initialTab={schedulesTab}
          presetWorkflowId={schedulePresetWorkflowId}
          workflows={workflows}
          schedules={schedules}
          runs={runs}
          selectedProjectId={mode === 'canvas' ? draft.projectId || selectedProjectId : selectedProjectId}
          selectedWorkspaceId={mode === 'canvas' ? draft.workspaceId || selectedWorkspaceId : selectedWorkspaceId}
          onClose={() => setSchedulesOpen(false)}
          onNotify={onNotify}
          onSchedulesChanged={async () => {
            try {
              setSchedules(await api.listSchedules());
            } catch {
              // ignore
            }
            onDataMutated?.();
          }}
          onRunsChanged={refreshRuns}
          onOpenRunInCanvas={(run) => {
            const wf = workflows.find((w) => w.id === run.workflow_id);
            if (!wf) return;
            setSchedulesOpen(false);
            guardDirty(() => openWorkflowInCanvas(wf, run.id));
          }}
        />
      )}
      {templateDraft && (
        <SaveTemplateDialog
          draft={templateDraft}
          saving={savingTemplate}
          onChange={setTemplateDraft}
          onSubmit={handleSaveTemplate}
          onClose={() => setTemplateDraft(null)}
        />
      )}
      {confirm && (
        <ConfirmDialog
          state={confirm}
          busy={confirmBusy}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            setConfirmBusy(true);
            try {
              await confirm.onConfirm();
            } finally {
              setConfirmBusy(false);
              setConfirm(null);
            }
          }}
          onAlt={
            confirm.onAlt
              ? async () => {
                  setConfirmBusy(true);
                  try {
                    await confirm.onAlt?.();
                  } finally {
                    setConfirmBusy(false);
                    setConfirm(null);
                  }
                }
              : undefined
          }
        />
      )}
    </>
  );

  // ---------------------------------------------------------------------------
  // Mode 2: Full-viewport canvas
  // ---------------------------------------------------------------------------

  if (mode === 'canvas') {
    const recentRuns = draft.workflowId ? runs.filter((r) => r.workflow_id === draft.workflowId) : [];
    return (
      <div className="h-full w-full flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col">
        <WorkflowCanvasIde
          workflowId={draft.workflowId}
          name={draft.name}
          description={draft.description}
          category={draft.category}
          defaultProviderId={draft.defaultProviderId}
          defaultModel={draft.defaultModel}
          defaultAgentCli={draft.defaultAgentCli}
          graphSpec={draft.graphSpec}
          isDirty={isDirty}
          saving={saving}
          running={running || activeRunLive}
          providersCatalog={providersCatalog}
          dbConnections={dbConnections}
          connectors={connectors}
          selectedProjectId={draft.projectId || selectedProjectId}
          selectedWorkspaceId={draft.workspaceId || selectedWorkspaceId}
          activeRunDetail={activeRunDetail}
          recentRuns={recentRuns}
          onChangeMeta={(patch) => {
            setDraft((d) => ({ ...d, ...patch }));
            setIsDirty(true);
          }}
          onChangeGraphSpec={(next) => {
            setDraft((d) => ({ ...d, graphSpec: next }));
            setIsDirty(true);
          }}
          onSave={async (asCopy) => {
            await persistDraft(Boolean(asCopy));
          }}
          onSaveAsTemplate={() =>
            openTemplateDialogFor({
              name: draft.name,
              description: draft.description,
              category: draft.category,
              graphSpec: draft.graphSpec,
            })
          }
          onRunWorkflow={handleRunDraft}
          onCancelRun={handleCancelRun}
          onSelectRun={handleSelectRun}
          onOpenSchedule={() => void handleOpenScheduleFromCanvas()}
          onOpenProvidersDrawer={() => openProviders('cloud')}
          onOpenTemplateGallery={() => openGallery('all')}
          onBackToLibrary={backToLibrary}
          onNotify={onNotify}
        />
        {overlays}
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Mode 1: Library landing page
  // ---------------------------------------------------------------------------

  const featuredTemplates = pickFeaturedTemplates();

  return (
    <div className="h-full w-full overflow-y-auto px-5 lg:px-8 py-6">
      <div className="flex flex-col gap-6 pb-10">
        {/* Hero / Action Header */}
        <header className="flex flex-col gap-5">
          <div className="flex flex-col xl:flex-row xl:items-end justify-between gap-4">
            <div className="flex items-start gap-3.5 min-w-0">
              <span className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent)]">
                <Workflow className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h1 className="text-xl font-semibold tracking-tight text-[var(--text-primary)]">Workflows &amp; Crew Studio</h1>
                  {liveRunCount > 0 && (
                    <button
                      type="button"
                      onClick={() => openSchedules('history')}
                      className="inline-flex items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--accent)]"
                    >
                      <span className="relative flex h-2 w-2">
                        <span className="ws-pulse-ring absolute inline-flex h-full w-full rounded-full bg-[var(--accent)]" />
                        <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--accent)]" />
                      </span>
                      {liveRunCount} live run{liveRunCount === 1 ? '' : 's'}
                    </button>
                  )}
                </div>
                <p className="mt-0.5 text-[13px] text-[var(--text-secondary)] max-w-2xl">
                  Design multi-agent Crews, CLI agents, SQL &amp; web pipelines on a visual canvas — then run, schedule, and
                  watch every step live.
                </p>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2 shrink-0">
              <div className="flex items-center gap-2">
                <FolderGit2 className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
                <select
                  className="ui-select !py-1.5 !text-[13px] sm:w-48"
                  value={selectedProjectId}
                  onChange={(e) => {
                    const pid = e.target.value;
                    setSelectedProjectId(pid);
                    if (pid && selectedWorkspaceId && !workspaces.some((w) => w.id === selectedWorkspaceId && w.project_id === pid)) {
                      setSelectedWorkspaceId('');
                    }
                  }}
                  aria-label="Project filter"
                >
                  <option value="">All projects</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <select
                className="ui-select !py-1.5 !text-[13px] sm:w-48"
                value={selectedWorkspaceId}
                onChange={(e) => setSelectedWorkspaceId(e.target.value)}
                aria-label="Workspace filter"
              >
                <option value="">Any workspace</option>
                {scopedWorkspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} · {w.machine_name}
                  </option>
                ))}
              </select>
              {projects.length === 0 && onOpenProjects && (
                <button type="button" className="ui-btn-ghost !text-xs" onClick={onOpenProjects}>
                  Connect a project
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-col lg:flex-row lg:items-center gap-3 justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="ui-btn-primary" onClick={startNewWorkflow}>
                <Plus className="h-4 w-4" /> New Workflow
              </button>
              <button type="button" className="ui-btn-secondary" onClick={() => openGallery('all')}>
                <LayoutGrid className="h-4 w-4 text-[var(--accent)]" /> Browse Template Gallery
                <span className="ml-0.5 rounded-full bg-[var(--accent-soft)] px-1.5 text-[11px] font-semibold text-[var(--accent)] tabular-nums">
                  {templateCount}
                </span>
              </button>
              <button type="button" className="ui-btn-secondary" onClick={() => openProviders('local')}>
                <Cpu className="h-4 w-4 text-[var(--text-muted)]" /> Models, CLIs &amp; DBs
                {providersLoading && !providersCatalog ? (
                  <Loader2 className="h-3 w-3 animate-spin text-[var(--text-muted)]" />
                ) : (
                  <span
                    className={`ml-0.5 rounded-full px-1.5 text-[11px] font-semibold tabular-nums ${
                      installedCliCount + localModelCount > 0
                        ? 'bg-[var(--success-soft)] text-[var(--success)]'
                        : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                    }`}
                    title={`${installedCliCount} installed CLIs · ${localModelCount} local models`}
                  >
                    {installedCliCount} CLI · {localModelCount} local
                  </span>
                )}
              </button>
              <button type="button" className="ui-btn-secondary" onClick={() => openSchedules('schedules')}>
                <CalendarClock className="h-4 w-4 text-[var(--text-muted)]" /> Schedules &amp; Runs
                {activeScheduleCount > 0 && (
                  <span className="ml-0.5 rounded-full bg-[var(--bg-subtle)] px-1.5 text-[11px] font-semibold text-[var(--text-secondary)] tabular-nums">
                    {activeScheduleCount}
                  </span>
                )}
              </button>
            </div>
            <div className="hidden md:flex items-center gap-4 text-xs text-[var(--text-muted)]">
              <Stat label="Workflows" value={String(workflows.length)} />
              <Stat label="Active schedules" value={String(activeScheduleCount)} />
              <Stat label="Runs (24h)" value={String(runs24h.count)} />
              <Stat label="Success" value={runs24h.successRate == null ? '—' : `${runs24h.successRate}%`} />
            </div>
          </div>
        </header>

        {loading && workflows.length === 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="ui-card p-4 h-[230px] animate-pulse flex flex-col gap-3">
                <div className="h-4 w-1/3 rounded bg-[var(--bg-subtle)]" />
                <div className="h-5 w-3/4 rounded bg-[var(--bg-subtle)]" />
                <div className="h-3 w-full rounded bg-[var(--bg-subtle)]" />
                <div className="h-3 w-2/3 rounded bg-[var(--bg-subtle)]" />
                <div className="mt-auto h-8 w-full rounded bg-[var(--bg-subtle)]" />
              </div>
            ))}
          </div>
        ) : workflows.length === 0 ? (
          <EmptyLibrary
            featured={featuredTemplates}
            builtinCount={builtinCount}
            onLoadTemplate={loadTemplateIntoCanvas}
            onBrowseAll={() => openGallery('all')}
            onBlank={startBlankCanvas}
            onNewCrew={startNewWorkflow}
          />
        ) : (
          <>
            {/* Template explore strip */}
            <div className="ui-card relative overflow-hidden flex flex-col md:flex-row md:items-center gap-3 px-4 py-3 !bg-[var(--accent-soft)] !border-[var(--accent-border)]">
              <div className="flex items-center gap-3 min-w-0">
                <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-surface)] border border-[var(--accent-border)] text-[var(--accent)]">
                  <Sparkles className="h-4 w-4" />
                </span>
                <button
                  type="button"
                  onClick={() => openGallery('all')}
                  className="text-left text-[13px] font-semibold text-[var(--text-primary)] hover:text-[var(--accent)] transition-colors"
                >
                  Explore {builtinCount}+ Prebuilt Crew &amp; Data Templates <ArrowRight className="inline h-3.5 w-3.5 -mt-0.5" />
                </button>
              </div>
              <div className="flex items-center gap-1.5 overflow-x-auto md:ml-auto pb-0.5">
                {TEMPLATE_CATEGORIES.filter((c) => c.id !== 'all' && c.id !== 'custom').map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => openGallery(c.id)}
                    className="shrink-0 rounded-full border border-[var(--accent-border)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--accent)]"
                  >
                    {c.label}
                  </button>
                ))}
                {customTemplates.length > 0 && (
                  <button
                    type="button"
                    onClick={() => openGallery('custom')}
                    className="shrink-0 rounded-full border border-[var(--success-border)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--success)]"
                  >
                    My Templates · {customTemplates.length}
                  </button>
                )}
              </div>
            </div>

            {/* Filter / Search / Bulk bar */}
            <div className="flex flex-col gap-3">
              <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
                <div className="relative lg:w-96">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--text-muted)]" />
                  <input
                    ref={searchRef}
                    className="ui-input !pl-8 !pr-8"
                    placeholder="Search workflows, goals, categories, step titles…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  {search && (
                    <button
                      type="button"
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      onClick={() => setSearch('')}
                      aria-label="Clear search"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2 lg:ml-auto">
                  <div className="relative">
                    <ArrowUpDown className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <select
                      className="ui-select !py-1.5 !pl-8 !text-[13px] w-48"
                      value={sortMode}
                      onChange={(e) => setSortMode(e.target.value as SortMode)}
                      aria-label="Sort workflows"
                    >
                      <option value="updated">Recently Updated</option>
                      <option value="alpha">Alphabetical</option>
                      <option value="steps">Step Count</option>
                    </select>
                  </div>
                  <button
                    type="button"
                    className={selectMode ? 'ui-btn-primary !py-1.5' : 'ui-btn-secondary !py-1.5'}
                    onClick={() => {
                      setSelectMode((v) => !v);
                      setSelectedIds(new Set());
                    }}
                  >
                    {selectMode ? <X className="h-3.5 w-3.5" /> : <SquareCheck className="h-3.5 w-3.5" />}
                    {selectMode ? 'Done' : 'Select / Bulk Delete'}
                  </button>
                  <button
                    type="button"
                    className="ui-btn-ghost !p-2"
                    title="Refresh"
                    onClick={() => {
                      void loadCore();
                      void loadProviders();
                    }}
                  >
                    <RefreshCw className="h-4 w-4" />
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                {LIBRARY_CATEGORIES.map((c) => {
                  const active = categoryFilter === c.id;
                  const count = categoryCounts[c.id] || 0;
                  if (c.id !== 'all' && count === 0 && !active) {
                    return (
                      <span
                        key={c.id}
                        className="shrink-0 rounded-full border border-dashed border-[var(--border-subtle)] px-3 py-1 text-xs text-[var(--text-muted)] opacity-60"
                      >
                        {c.label}
                      </span>
                    );
                  }
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setCategoryFilter(c.id)}
                      className={`shrink-0 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                        active
                          ? 'bg-[var(--text-primary)] border-transparent text-[var(--bg-surface)]'
                          : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {c.label}
                      <span className={`tabular-nums ${active ? 'opacity-80' : 'text-[var(--text-muted)]'}`}>{count}</span>
                    </button>
                  );
                })}
              </div>

              {selectMode && (
                <div className="ui-subtle flex flex-wrap items-center gap-2 px-3 py-2">
                  <button
                    type="button"
                    className="ui-btn-ghost !py-1 !text-xs"
                    onClick={() =>
                      setSelectedIds(allVisibleSelected ? new Set() : new Set(visibleWorkflows.map((w) => w.id)))
                    }
                  >
                    {allVisibleSelected ? <SquareCheck className="h-3.5 w-3.5 text-[var(--accent)]" /> : <Square className="h-3.5 w-3.5" />}
                    {allVisibleSelected ? 'Deselect All' : `Select All (${visibleWorkflows.length})`}
                  </button>
                  <span className="text-xs text-[var(--text-muted)]">{selectedIds.size} selected</span>
                  <div className="ml-auto flex items-center gap-2">
                    {selectedIds.size > 0 && (
                      <button type="button" className="ui-btn-ghost !py-1 !text-xs" onClick={() => setSelectedIds(new Set())}>
                        Clear
                      </button>
                    )}
                    <button
                      type="button"
                      className="ui-btn-danger !py-1 !text-xs"
                      disabled={selectedIds.size === 0 || bulkDeleting}
                      onClick={requestBulkDelete}
                    >
                      {bulkDeleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                      Delete Selected ({selectedIds.size})
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Cards grid */}
            <section>
              <div className="flex items-baseline justify-between mb-3">
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  Your Workflows
                  <span className="ml-2 text-xs font-normal text-[var(--text-muted)]">
                    {visibleWorkflows.length === scopedWorkflows.length
                      ? `${scopedWorkflows.length} total`
                      : `${visibleWorkflows.length} of ${scopedWorkflows.length}`}
                  </span>
                </h2>
              </div>
              {visibleWorkflows.length === 0 ? (
                <div className="ui-subtle flex flex-col items-center gap-2 py-14 text-center">
                  <Search className="h-5 w-5 text-[var(--text-muted)]" />
                  <div className="text-sm font-medium text-[var(--text-primary)]">No workflows match</div>
                  <p className="text-xs text-[var(--text-muted)]">Try a different search, category, or project filter.</p>
                  <button
                    type="button"
                    className="ui-btn-secondary !text-xs mt-1"
                    onClick={() => {
                      setSearch('');
                      setCategoryFilter('all');
                      setSelectedProjectId('');
                      setSelectedWorkspaceId('');
                    }}
                  >
                    Reset filters
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4">
                  {visibleWorkflows.map((wf) => (
                    <WorkflowCard
                      key={wf.id}
                      wf={wf}
                      category={workflowCategory(wf)}
                      lastRun={latestRunByWorkflow.get(wf.id)}
                      scheduled={scheduledWorkflowIds.has(wf.id)}
                      selectMode={selectMode}
                      selected={selectedIds.has(wf.id)}
                      busy={busyCardIds.has(wf.id)}
                      onToggleSelect={() => toggleSelected(wf.id)}
                      onOpen={() => openWorkflowInCanvas(wf)}
                      onRun={() => void handleRunFromCard(wf)}
                      onDuplicate={() => void handleDuplicate(wf)}
                      onSaveAsTemplate={() =>
                        openTemplateDialogFor({
                          name: wf.name,
                          description: wf.description || '',
                          category: workflowCategory(wf),
                          graphSpec: wf.graph_spec,
                        })
                      }
                      onSchedule={() => openSchedules('schedules', wf.id)}
                      onDelete={() => requestDelete(wf)}
                    />
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>
      {overlays}
    </div>
  );
}

function pickFeaturedTemplates(): WorkflowTemplateDto[] {
  const all = BUILTIN_WORKFLOW_TEMPLATES || [];
  const picked: WorkflowTemplateDto[] = [];
  const seenCats = new Set<string>();
  for (const cat of ['crews', 'executive', 'engineering', 'database', 'research', 'devops']) {
    const t = all.find((x) => x.category === cat);
    if (t && !seenCats.has(cat)) {
      picked.push(t);
      seenCats.add(cat);
    }
    if (picked.length >= 4) break;
  }
  for (const t of all) {
    if (picked.length >= 4) break;
    if (!picked.includes(t)) picked.push(t);
  }
  return picked;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col items-end leading-tight">
      <span className="text-[15px] font-semibold tabular-nums text-[var(--text-primary)]">{value}</span>
      <span className="text-[10.5px] uppercase tracking-wide">{label}</span>
    </div>
  );
}

// =============================================================================
// Workflow Card
// =============================================================================

function WorkflowCard({
  wf,
  category,
  lastRun,
  scheduled,
  selectMode,
  selected,
  busy,
  onToggleSelect,
  onOpen,
  onRun,
  onDuplicate,
  onSaveAsTemplate,
  onSchedule,
  onDelete,
}: {
  wf: WorkflowDto;
  category: LibraryCategory;
  lastRun?: TaskRunDto;
  scheduled: boolean;
  selectMode: boolean;
  selected: boolean;
  busy: boolean;
  onToggleSelect: () => void;
  onOpen: () => void;
  onRun: () => void;
  onDuplicate: () => void;
  onSaveAsTemplate: () => void;
  onSchedule: () => void;
  onDelete: () => void;
}) {
  const stepCount = wf.graph_spec?.nodes?.length || 0;
  const executors = useMemo(() => collectExecutors(wf), [wf]);
  const lastRunLive = lastRun && (lastRun.status === 'running' || lastRun.status === 'queued');

  return (
    <article
      className={`ui-card ui-card-hover group relative flex flex-col gap-3 p-4 min-w-0 ${
        selected ? '!border-[var(--accent)] ring-2 ring-[var(--accent-soft)]' : ''
      } ${lastRunLive ? '!border-[var(--accent-border)]' : ''} ${selectMode ? 'cursor-pointer' : ''}`}
      onClick={selectMode ? onToggleSelect : undefined}
    >
      {/* Top row */}
      <div className="flex items-center gap-1.5 flex-wrap">
        {selectMode && (
          <span
            className={`inline-flex h-4 w-4 items-center justify-center rounded border ${
              selected ? 'bg-[var(--accent)] border-[var(--accent)] text-[var(--accent-fg)]' : 'border-[var(--border-strong)] bg-[var(--bg-surface)]'
            }`}
            aria-checked={selected}
            role="checkbox"
          >
            {selected && <CheckCircle2 className="h-3 w-3" />}
          </span>
        )}
        <span className="ui-badge !text-[10.5px]">{CATEGORY_LABEL[category] || prettyCapability(category)}</span>
        <span className="ui-badge !text-[10.5px] tabular-nums">
          <Workflow className="h-3 w-3" /> {stepCount} step{stepCount === 1 ? '' : 's'}
        </span>
        {scheduled && (
          <span className="ui-badge !text-[10.5px] !bg-[var(--success-soft)] !border-[var(--success-border)] !text-[var(--success)]">
            <CalendarClock className="h-3 w-3" /> Scheduled
          </span>
        )}
        {!selectMode && (
          <button
            type="button"
            className="ml-auto opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity ui-btn-ghost !p-1 hover:!text-[var(--danger)]"
            title="Delete workflow"
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* Title + goal */}
      <div className="min-w-0">
        <h3
          className={`text-[15px] font-semibold leading-snug text-[var(--text-primary)] line-clamp-2 break-words ${
            selectMode ? '' : 'cursor-pointer hover:text-[var(--accent)]'
          }`}
          onClick={selectMode ? undefined : onOpen}
          title={wf.name}
        >
          {wf.name}
        </h3>
        <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)] line-clamp-2 min-h-[2.5em]">
          {wf.description || <span className="italic text-[var(--text-muted)]">No goal or description yet.</span>}
        </p>
      </div>

      {/* Visual pipeline chain */}
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-2.5 py-2">
        <PipelineChain spec={wf.graph_spec} max={5} />
      </div>

      {/* Executor pills */}
      {executors.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {executors.slice(0, 3).map((ex) => (
            <span
              key={`${ex.kind}-${ex.label}`}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)] max-w-[170px]"
              title={ex.kind === 'cli' ? `Agent CLI: ${ex.label}` : `Model: ${ex.label}`}
            >
              {ex.kind === 'cli' ? <Terminal className="h-3 w-3 shrink-0" /> : <Cpu className="h-3 w-3 shrink-0" />}
              <span className="truncate">{ex.label}</span>
            </span>
          ))}
          {executors.length > 3 && <span className="text-[10.5px] text-[var(--text-muted)]">+{executors.length - 3}</span>}
        </div>
      )}

      {/* Metadata strip */}
      <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)] flex-wrap">
        {lastRun ? (
          <>
            <StatusBadge status={lastRun.status} />
            <span title={formatDateTime(lastRun.created_at)}>ran {formatRelativeTime(lastRun.created_at)}</span>
            <span aria-hidden>·</span>
          </>
        ) : (
          <>
            <span className="inline-flex items-center gap-1 rounded-full border border-dashed border-[var(--border-strong)] px-2 py-0.5 text-[10.5px]">
              Never run
            </span>
            <span aria-hidden>·</span>
          </>
        )}
        <span title={formatDateTime(wf.updated_at)}>Updated {formatRelativeTime(wf.updated_at)}</span>
      </div>

      {/* Footer actions */}
      {!selectMode && (
        <div className="mt-auto flex items-center gap-1.5 pt-2 border-t border-[var(--border-subtle)]">
          <button type="button" className="ui-btn-primary !py-1.5 !px-3 !text-xs" onClick={onOpen}>
            Open Canvas <ArrowRight className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className="ui-btn-secondary !py-1.5 !px-2.5 !text-xs"
            onClick={onRun}
            disabled={busy || stepCount === 0}
            title="Run now"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
            Run
          </button>
          <div className="ml-auto flex items-center">
            <IconAction title="Schedule" onClick={onSchedule}>
              <CalendarClock className="h-3.5 w-3.5" />
            </IconAction>
            <IconAction title="Duplicate" onClick={onDuplicate} disabled={busy}>
              <Copy className="h-3.5 w-3.5" />
            </IconAction>
            <IconAction title="Save as Template" onClick={onSaveAsTemplate}>
              <BookmarkPlus className="h-3.5 w-3.5" />
            </IconAction>
            <IconAction title="Delete" onClick={onDelete} danger>
              <Trash2 className="h-3.5 w-3.5" />
            </IconAction>
          </div>
        </div>
      )}
    </article>
  );
}

function IconAction({
  title,
  onClick,
  children,
  danger,
  disabled,
}: {
  title: string;
  onClick: () => void;
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`ui-btn-ghost !p-1.5 ${danger ? 'hover:!text-[var(--danger)] hover:!bg-[var(--danger-soft)]' : ''}`}
    >
      {children}
    </button>
  );
}

// =============================================================================
// Empty State
// =============================================================================

function EmptyLibrary({
  featured,
  builtinCount,
  onLoadTemplate,
  onBrowseAll,
  onBlank,
  onNewCrew,
}: {
  featured: WorkflowTemplateDto[];
  builtinCount: number;
  onLoadTemplate: (tpl: WorkflowTemplateDto) => void;
  onBrowseAll: () => void;
  onBlank: () => void;
  onNewCrew: () => void;
}) {
  return (
    <section className="ui-card p-6 lg:p-8 flex flex-col gap-6">
      <div className="flex flex-col md:flex-row md:items-center gap-4 justify-between">
        <div className="flex items-start gap-3.5">
          <span className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent)]">
            <Bot className="h-6 w-6" />
          </span>
          <div>
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">Build your first Crew workflow</h2>
            <p className="mt-1 text-[13px] text-[var(--text-secondary)] max-w-xl">
              Start from a prebuilt pipeline — multi-agent Crews, Claude/Ollama CLI reviews, SQL analytics, web research,
              and executive briefs — or design from scratch on the canvas.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          <button type="button" className="ui-btn-primary" onClick={onBrowseAll}>
            <LayoutGrid className="h-4 w-4" /> Browse All {builtinCount}+ Templates by Category
          </button>
          <button type="button" className="ui-btn-secondary" onClick={onNewCrew}>
            <Bot className="h-4 w-4" /> New Crew Workflow
          </button>
          <button type="button" className="ui-btn-ghost" onClick={onBlank}>
            <Plus className="h-4 w-4" /> Start Blank Canvas
          </button>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        {featured.map((tpl) => (
          <article key={tpl.id || tpl.slug} className="ui-subtle ui-card-hover flex flex-col gap-3 p-4 !bg-[var(--bg-surface)]">
            <div className="flex items-center gap-1.5">
              {tpl.badge && (
                <span className="ui-badge !text-[10.5px] !bg-[var(--accent-soft)] !border-[var(--accent-border)] !text-[var(--accent)]">
                  {tpl.badge}
                </span>
              )}
              <span className="ml-auto text-[11px] text-[var(--text-muted)]">{tpl.graph_spec?.nodes?.length || 0} steps</span>
            </div>
            <div>
              <h3 className="text-[14px] font-semibold leading-snug text-[var(--text-primary)] line-clamp-2">{tpl.name}</h3>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)] line-clamp-2">{tpl.tagline || tpl.description}</p>
            </div>
            <PipelineChain spec={tpl.graph_spec} max={4} />
            <button type="button" className="ui-btn-secondary !text-xs mt-auto" onClick={() => onLoadTemplate(tpl)}>
              Use Template <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </article>
        ))}
      </div>
    </section>
  );
}

// =============================================================================
// Dialogs
// =============================================================================

function ConfirmDialog({
  state,
  busy,
  onCancel,
  onConfirm,
  onAlt,
}: {
  state: ConfirmState;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  onAlt?: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/45 dark:bg-black/65 p-4" role="alertdialog" aria-modal="true">
      <div className="ui-card w-full max-w-md p-5 !shadow-[var(--shadow-float)]">
        <div className="flex items-start gap-3">
          <span
            className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
              state.danger ? 'bg-[var(--danger-soft)] text-[var(--danger)]' : 'bg-[var(--accent-soft)] text-[var(--accent)]'
            }`}
          >
            <AlertTriangle className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">{state.title}</h3>
            <div className="mt-1 text-[13px] leading-relaxed text-[var(--text-secondary)]">{state.message}</div>
          </div>
        </div>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" className="ui-btn-ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          {onAlt && state.altLabel && (
            <button type="button" className="ui-btn-primary" onClick={onAlt} disabled={busy}>
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {state.altLabel}
            </button>
          )}
          <button type="button" className={state.danger ? 'ui-btn-danger' : 'ui-btn-primary'} onClick={onConfirm} disabled={busy}>
            {busy && !onAlt && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {state.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

function SaveTemplateDialog({
  draft,
  saving,
  onChange,
  onSubmit,
  onClose,
}: {
  draft: TemplateDraft;
  saving: boolean;
  onChange: (next: TemplateDraft) => void;
  onSubmit: (e: FormEvent) => void;
  onClose: () => void;
}) {
  const caps = deriveCapabilities(draft.graphSpec);
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/45 dark:bg-black/65 p-4" role="dialog" aria-modal="true">
      <form onSubmit={onSubmit} className="ui-card w-full max-w-lg flex flex-col max-h-[90vh] !shadow-[var(--shadow-float)]">
        <div className="flex items-center gap-3 px-5 py-4 border-b border-[var(--border-subtle)]">
          <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent-border)]">
            <BookmarkPlus className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">Save as Template</h3>
            <p className="text-xs text-[var(--text-muted)]">Reuse this pipeline from the gallery under My Custom Templates.</p>
          </div>
          <button type="button" className="ui-btn-ghost !p-1.5" onClick={onClose}>
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4 flex flex-col gap-3">
          <div>
            <label className="ui-label">Template Name</label>
            <input className="ui-input" autoFocus value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} />
          </div>
          <div>
            <label className="ui-label">Tagline</label>
            <input
              className="ui-input"
              value={draft.tagline}
              placeholder="e.g. SQL Query → Parallel Crew Analysts → Synthesizer"
              onChange={(e) => onChange({ ...draft, tagline: e.target.value })}
            />
          </div>
          <div>
            <label className="ui-label">Category</label>
            <select className="ui-select" value={draft.category} onChange={(e) => onChange({ ...draft, category: e.target.value })}>
              {TEMPLATE_CATEGORIES.filter((c) => c.id !== 'all' && c.id !== 'custom').map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="ui-label">Description</label>
            <textarea
              className="ui-textarea min-h-[84px]"
              value={draft.description}
              onChange={(e) => onChange({ ...draft, description: e.target.value })}
            />
          </div>
          <div className="ui-subtle p-3">
            <div className="ui-section-title mb-2">Pipeline · {draft.graphSpec.nodes?.length || 0} steps</div>
            <PipelineChain spec={draft.graphSpec} max={6} />
            {caps.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1">
                {caps.map((c) => (
                  <span key={c} className="ui-badge !text-[10px] !py-0">
                    <Zap className="h-2.5 w-2.5 text-[var(--warning)]" /> {prettyCapability(c)}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="flex justify-end gap-2 px-5 py-3 border-t border-[var(--border-subtle)]">
          <button type="button" className="ui-btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="ui-btn-primary" disabled={saving}>
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save Template
          </button>
        </div>
      </form>
    </div>
  );
}

// =============================================================================
// Schedules, Quick Remote Agent & Run History slide-over
// =============================================================================

type SchedulePresetId = 'every_15m' | 'every_hour' | 'daily_8am' | 'weekdays_9am' | 'once' | 'custom_cron';

const SCHEDULE_PRESETS: {
  id: SchedulePresetId;
  label: string;
  hint: string;
  kind: 'interval' | 'cron' | 'once';
  intervalSeconds?: number;
  cronExpr?: string;
}[] = [
  { id: 'every_15m', label: 'Every 15 minutes', hint: 'Continuous monitoring', kind: 'interval', intervalSeconds: 900 },
  { id: 'every_hour', label: 'Every hour', hint: 'Hourly incremental check', kind: 'interval', intervalSeconds: 3600 },
  { id: 'daily_8am', label: 'Daily · 8:00 AM UTC', hint: 'Great for morning briefs', kind: 'cron', cronExpr: '0 8 * * *' },
  { id: 'weekdays_9am', label: 'Weekdays · 9:00 AM UTC', hint: 'Monday–Friday', kind: 'cron', cronExpr: '0 9 * * 1-5' },
  { id: 'once', label: 'Once at a date & time', hint: 'One-time scheduled run', kind: 'once' },
  { id: 'custom_cron', label: 'Custom cron', hint: '5-field UTC cron', kind: 'cron', cronExpr: '0 */6 * * *' },
];

const QUICK_AGENT_PROMPTS = [
  'Summarize the architecture, main entrypoints, and key symbols in this workspace.',
  'Review recent uncommitted changes for edge cases, security risks, or missing error handling.',
  'Cross-reference open goals in Brain memory with the indexed codebase and suggest the top 3 next steps.',
];

function SchedulesRunsPanel({
  initialTab,
  presetWorkflowId,
  workflows,
  schedules,
  runs,
  selectedProjectId,
  selectedWorkspaceId,
  onClose,
  onNotify,
  onSchedulesChanged,
  onRunsChanged,
  onOpenRunInCanvas,
}: {
  initialTab: SchedulesTab;
  presetWorkflowId: string;
  workflows: WorkflowDto[];
  schedules: ScheduledTaskDto[];
  runs: TaskRunDto[];
  selectedProjectId: string;
  selectedWorkspaceId: string;
  onClose: () => void;
  onNotify: WorkflowsViewProps['onNotify'];
  onSchedulesChanged: () => Promise<void>;
  onRunsChanged: () => Promise<void>;
  onOpenRunInCanvas: (run: TaskRunDto) => void;
}) {
  const [tab, setTab] = useState<SchedulesTab>(initialTab);

  // Schedule form
  const [preset, setPreset] = useState<SchedulePresetId>('daily_8am');
  const [targetMode, setTargetMode] = useState<'workflow' | 'prompt'>('workflow');
  const [targetWorkflowId, setTargetWorkflowId] = useState(presetWorkflowId || workflows[0]?.id || '');
  const [schedName, setSchedName] = useState('');
  const [schedPrompt, setSchedPrompt] = useState('Summarize workspace symbols, recent commits, and cross-agent handoff priorities.');
  const [runAt, setRunAt] = useState('');
  const [customCron, setCustomCron] = useState('0 */6 * * *');
  const [creating, setCreating] = useState(false);

  // Quick agent form
  const [agentTitle, setAgentTitle] = useState('');
  const [agentType, setAgentType] = useState('brain_graph_agent');
  const [agentPrompt, setAgentPrompt] = useState('');
  const [agentFilePaths, setAgentFilePaths] = useState('');
  const [agentAllowDisk, setAgentAllowDisk] = useState(false);
  const [agentCommand, setAgentCommand] = useState('');
  const [launching, setLaunching] = useState(false);

  // History
  const [runFilter, setRunFilter] = useState<'all' | 'running' | 'completed' | 'failed'>('all');
  const [expandedRunId, setExpandedRunId] = useState('');
  const [runDetail, setRunDetail] = useState<TaskRunDetailResponse | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (presetWorkflowId) {
      setTargetMode('workflow');
      setTargetWorkflowId(presetWorkflowId);
    }
  }, [presetWorkflowId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const loadDetail = useCallback(async (id: string) => {
    if (!id) {
      setRunDetail(null);
      return;
    }
    try {
      setRunDetail(await api.getRun(id));
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadDetail(expandedRunId);
  }, [expandedRunId, loadDetail]);

  const detailLive = runDetail?.run.status === 'running' || runDetail?.run.status === 'queued';
  useEffect(() => {
    if (!detailLive || !expandedRunId) return;
    const t = window.setInterval(() => void loadDetail(expandedRunId), 1500);
    return () => window.clearInterval(t);
  }, [detailLive, expandedRunId, loadDetail]);

  const workflowName = (id?: string | null) => workflows.find((w) => w.id === id)?.name;

  const handleCreateSchedule = async (e: FormEvent) => {
    e.preventDefault();
    const meta = SCHEDULE_PRESETS.find((p) => p.id === preset) || SCHEDULE_PRESETS[2];
    const target = workflows.find((w) => w.id === targetWorkflowId);
    if (targetMode === 'workflow' && !target) {
      onNotify('error', 'Choose a workflow to schedule.');
      return;
    }
    if (meta.kind === 'once' && !runAt) {
      onNotify('error', 'Pick a date and time for the one-time run.');
      return;
    }
    const name =
      schedName.trim() || (targetMode === 'workflow' && target ? `${target.name} · ${meta.label}` : `Scheduled AI Check · ${meta.label}`);
    setCreating(true);
    try {
      await api.createSchedule({
        name,
        project_id: selectedProjectId || undefined,
        workspace_id: selectedWorkspaceId || undefined,
        workflow_id: targetMode === 'workflow' ? targetWorkflowId : undefined,
        schedule_kind: meta.kind,
        interval_seconds: meta.kind === 'interval' ? meta.intervalSeconds || 900 : undefined,
        cron_expr: meta.kind === 'cron' ? (meta.id === 'custom_cron' ? customCron.trim() : meta.cronExpr) : undefined,
        run_at: meta.kind === 'once' && runAt ? new Date(runAt).toISOString() : undefined,
        task_template:
          targetMode === 'workflow'
            ? {}
            : {
                agent_type: 'brain_graph_agent',
                title: name,
                prompt: schedPrompt.trim() || 'Summarize workspace activity and recent memory updates.',
              },
        enabled: true,
      });
      setSchedName('');
      onNotify('success', `Scheduled "${name}".`);
      await onSchedulesChanged();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to create schedule'));
    } finally {
      setCreating(false);
    }
  };

  const toggleSchedule = async (s: ScheduledTaskDto) => {
    try {
      await api.updateSchedule(s.id, { enabled: !s.enabled });
      onNotify('info', s.enabled ? `Paused "${s.name}".` : `Activated "${s.name}".`);
      await onSchedulesChanged();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to update schedule'));
    }
  };

  const triggerSchedule = async (s: ScheduledTaskDto) => {
    try {
      const res = await api.triggerSchedule(s.id);
      onNotify('success', `Started "${s.name}" now.`);
      await Promise.all([onSchedulesChanged(), onRunsChanged()]);
      setTab('history');
      setExpandedRunId(res.run.id);
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to trigger schedule'));
    }
  };

  const deleteSchedule = async (s: ScheduledTaskDto) => {
    try {
      await api.deleteSchedule(s.id);
      onNotify('info', `Removed schedule "${s.name}".`);
      await onSchedulesChanged();
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to delete schedule'));
    }
  };

  const launchAgent = async (e: FormEvent) => {
    e.preventDefault();
    if (!agentPrompt.trim()) return;
    setLaunching(true);
    try {
      const paths = agentFilePaths.split(',').map((s) => s.trim()).filter(Boolean);
      const run = await api.runAgent({
        title: agentTitle.trim() || undefined,
        project_id: selectedProjectId || undefined,
        workspace_id: selectedWorkspaceId || undefined,
        agent_type: agentType,
        prompt: agentPrompt.trim(),
        file_paths: paths.length ? paths : undefined,
        allow_disk_fallback: agentAllowDisk,
        command: agentType === 'shell' && agentCommand.trim() ? agentCommand.trim() : undefined,
      });
      onNotify('success', `Launched remote agent "${run.title}".`);
      await onRunsChanged();
      setTab('history');
      setExpandedRunId(run.id);
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to launch agent'));
    } finally {
      setLaunching(false);
    }
  };

  const cancelRun = async (id: string) => {
    try {
      await api.cancelRun(id);
      onNotify('info', 'Run cancellation requested.');
      await Promise.all([onRunsChanged(), loadDetail(id)]);
    } catch (err) {
      onNotify('error', errMsg(err, 'Failed to cancel run'));
    }
  };

  const filteredRuns = runs.filter((r) =>
    runFilter === 'all' ? true : runFilter === 'running' ? r.status === 'running' || r.status === 'queued' : r.status === runFilter,
  );

  const tabs: { id: SchedulesTab; label: string; icon: typeof CalendarClock; count?: number }[] = [
    { id: 'schedules', label: 'Schedules', icon: CalendarClock, count: schedules.length },
    { id: 'agent', label: 'Quick Remote Agent', icon: Bot },
    { id: 'history', label: 'Run History', icon: History, count: runs.length },
  ];

  const presetMeta = SCHEDULE_PRESETS.find((p) => p.id === preset);

  return (
    <div className="fixed inset-0 z-[70] flex justify-end" role="dialog" aria-modal="true" aria-label="Schedules & Runs">
      <div className="absolute inset-0 bg-slate-950/35 dark:bg-black/60" onClick={onClose} />
      <div className="relative h-full w-full sm:w-[620px] lg:w-[720px] max-w-full flex flex-col bg-[var(--bg-surface)] border-l border-[var(--border-subtle)] shadow-[var(--shadow-float)]">
        <div className="shrink-0 px-5 pt-4 pb-3 border-b border-[var(--border-subtle)]">
          <div className="flex items-start gap-3">
            <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent-border)]">
              <CalendarClock className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-semibold text-[var(--text-primary)] leading-tight">Schedules &amp; Runs</h2>
              <p className="text-xs text-[var(--text-muted)] mt-0.5">Automate workflows on cron/interval, launch one-off agents, and inspect every run.</p>
            </div>
            <button type="button" className="ui-btn-ghost !p-2" onClick={onClose} aria-label="Close">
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
                  className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                    active ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon className={`h-3.5 w-3.5 ${active ? 'text-[var(--accent)]' : ''}`} />
                  <span className="truncate">{t.label}</span>
                  {t.count != null && (
                    <span className="hidden sm:inline text-[10px] tabular-nums rounded-full px-1.5 bg-[var(--bg-hover)] text-[var(--text-muted)]">{t.count}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">
          {tab === 'schedules' && (
            <div className="flex flex-col gap-5">
              <form onSubmit={handleCreateSchedule} className="ui-subtle p-4 flex flex-col gap-3">
                <div className="text-sm font-semibold text-[var(--text-primary)]">New Schedule</div>
                <div className="flex gap-1 rounded-lg bg-[var(--bg-surface)] p-1 border border-[var(--border-subtle)] w-fit">
                  {(['workflow', 'prompt'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setTargetMode(m)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        targetMode === m ? 'bg-[var(--accent)] text-[var(--accent-fg)]' : 'text-[var(--text-secondary)]'
                      }`}
                    >
                      {m === 'workflow' ? 'Run a Workflow' : 'Run an AI Prompt'}
                    </button>
                  ))}
                </div>
                {targetMode === 'workflow' ? (
                  <div>
                    <label className="ui-label">Workflow</label>
                    <select className="ui-select" value={targetWorkflowId} onChange={(e) => setTargetWorkflowId(e.target.value)}>
                      {workflows.length === 0 && <option value="">No saved workflows yet</option>}
                      {workflows.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div>
                    <label className="ui-label">Graph Agent Prompt</label>
                    <textarea className="ui-textarea min-h-[72px]" value={schedPrompt} onChange={(e) => setSchedPrompt(e.target.value)} />
                  </div>
                )}
                <div>
                  <label className="ui-label">When</label>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                    {SCHEDULE_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => setPreset(p.id)}
                        className={`text-left rounded-lg border px-2.5 py-2 transition-colors ${
                          preset === p.id
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
                        }`}
                      >
                        <div className={`text-xs font-medium ${preset === p.id ? 'text-[var(--accent)]' : 'text-[var(--text-primary)]'}`}>{p.label}</div>
                        <div className="text-[10.5px] text-[var(--text-muted)]">{p.hint}</div>
                      </button>
                    ))}
                  </div>
                </div>
                {presetMeta?.kind === 'once' && (
                  <div>
                    <label className="ui-label">Run At (local time)</label>
                    <input type="datetime-local" className="ui-input" value={runAt} onChange={(e) => setRunAt(e.target.value)} />
                  </div>
                )}
                {preset === 'custom_cron' && (
                  <div>
                    <label className="ui-label">Cron Expression (UTC)</label>
                    <input className="ui-input font-mono" value={customCron} onChange={(e) => setCustomCron(e.target.value)} />
                  </div>
                )}
                <div className="flex flex-col sm:flex-row gap-2 sm:items-end">
                  <div className="flex-1">
                    <label className="ui-label">Name (optional)</label>
                    <input className="ui-input" value={schedName} placeholder="Auto-generated if blank" onChange={(e) => setSchedName(e.target.value)} />
                  </div>
                  <button type="submit" className="ui-btn-primary" disabled={creating}>
                    {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                    Create Schedule
                  </button>
                </div>
              </form>

              <section>
                <div className="ui-section-title mb-2">Schedules ({schedules.length})</div>
                {schedules.length === 0 ? (
                  <p className="text-xs text-[var(--text-muted)]">No schedules yet.</p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {schedules.map((s) => (
                      <div key={s.id} className={`ui-card p-3 ${s.enabled ? '' : 'opacity-70'}`}>
                        <div className="flex items-start gap-2.5">
                          <span
                            className={`mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border ${
                              s.enabled
                                ? 'bg-[var(--success-soft)] border-[var(--success-border)] text-[var(--success)]'
                                : 'bg-[var(--bg-subtle)] border-[var(--border-subtle)] text-[var(--text-muted)]'
                            }`}
                          >
                            {s.enabled ? <CalendarClock className="h-3.5 w-3.5" /> : <PauseCircle className="h-3.5 w-3.5" />}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="text-[13px] font-semibold text-[var(--text-primary)] break-words">{s.name}</div>
                            <div className="text-[11px] text-[var(--text-muted)]">
                              {describeScheduleHuman(s)}
                              {s.workflow_id && <> · {workflowName(s.workflow_id) || 'Workflow'}</>}
                            </div>
                            <div className="text-[10.5px] text-[var(--text-muted)] mt-0.5">
                              {s.next_run_at && s.enabled ? `Next ${formatRelativeTime(s.next_run_at)}` : 'Paused'} · {s.run_count} run
                              {s.run_count === 1 ? '' : 's'}
                              {s.last_run_at && <> · last {formatRelativeTime(s.last_run_at)}</>}
                            </div>
                          </div>
                          <div className="flex items-center shrink-0">
                            <IconAction title="Run now" onClick={() => void triggerSchedule(s)}>
                              <Play className="h-3.5 w-3.5" />
                            </IconAction>
                            <IconAction title={s.enabled ? 'Pause' : 'Activate'} onClick={() => void toggleSchedule(s)}>
                              {s.enabled ? <PauseCircle className="h-3.5 w-3.5" /> : <Zap className="h-3.5 w-3.5" />}
                            </IconAction>
                            <IconAction title="Delete" danger onClick={() => void deleteSchedule(s)}>
                              <Trash2 className="h-3.5 w-3.5" />
                            </IconAction>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}

          {tab === 'agent' && (
            <form onSubmit={launchAgent} className="flex flex-col gap-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="ui-label">Title (optional)</label>
                  <input className="ui-input" value={agentTitle} onChange={(e) => setAgentTitle(e.target.value)} placeholder="Quick architecture review" />
                </div>
                <div>
                  <label className="ui-label">Agent</label>
                  <select className="ui-select" value={agentType} onChange={(e) => setAgentType(e.target.value)}>
                    <option value="brain_graph_agent">Brain Graph Agent (zero disk I/O)</option>
                    <option value="claude-code">Claude Code CLI</option>
                    <option value="codex">Codex CLI</option>
                    <option value="gemini-cli">Gemini CLI</option>
                    <option value="shell">Shell Command (Admin)</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="ui-label">Prompt</label>
                <textarea
                  className="ui-textarea min-h-[110px]"
                  value={agentPrompt}
                  onChange={(e) => setAgentPrompt(e.target.value)}
                  placeholder="What should the agent do?"
                />
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {QUICK_AGENT_PROMPTS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setAgentPrompt(p)}
                      className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)] text-left"
                    >
                      {p.length > 60 ? `${p.slice(0, 58)}…` : p}
                    </button>
                  ))}
                </div>
              </div>
              {agentType === 'shell' && (
                <div>
                  <label className="ui-label">Command</label>
                  <input className="ui-input font-mono" value={agentCommand} onChange={(e) => setAgentCommand(e.target.value)} placeholder="cargo test --quiet" />
                </div>
              )}
              <div>
                <label className="ui-label">Focus File Paths (comma-separated, optional)</label>
                <input className="ui-input font-mono !text-[12.5px]" value={agentFilePaths} onChange={(e) => setAgentFilePaths(e.target.value)} placeholder="src/main.rs, src/api.rs" />
              </div>
              <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input type="checkbox" className="accent-[var(--accent)]" checked={agentAllowDisk} onChange={(e) => setAgentAllowDisk(e.target.checked)} />
                Allow disk fallback when the code graph lacks a file
              </label>
              <div className="flex justify-end">
                <button type="submit" className="ui-btn-primary" disabled={launching || !agentPrompt.trim()}>
                  {launching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                  Launch Agent
                </button>
              </div>
            </form>
          )}

          {tab === 'history' && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-1.5">
                {(['all', 'running', 'completed', 'failed'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setRunFilter(f)}
                    className={`rounded-full border px-2.5 py-0.5 text-xs font-medium capitalize ${
                      runFilter === f
                        ? 'bg-[var(--text-primary)] border-transparent text-[var(--bg-surface)]'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {f}
                  </button>
                ))}
                <button type="button" className="ui-btn-ghost !p-1.5 ml-auto" title="Refresh" onClick={() => void onRunsChanged()}>
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
              {filteredRuns.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)] py-6 text-center">No runs in this view.</p>
              ) : (
                filteredRuns.map((r) => {
                  const expanded = expandedRunId === r.id;
                  const live = r.status === 'running' || r.status === 'queued';
                  return (
                    <div key={r.id} className={`ui-card ${expanded ? '!border-[var(--border-strong)]' : ''}`}>
                      <button
                        type="button"
                        className="w-full flex items-start gap-2.5 p-3 text-left"
                        onClick={() => setExpandedRunId(expanded ? '' : r.id)}
                      >
                        {expanded ? (
                          <ChevronDown className="h-4 w-4 mt-0.5 shrink-0 text-[var(--text-muted)]" />
                        ) : (
                          <ChevronRight className="h-4 w-4 mt-0.5 shrink-0 text-[var(--text-muted)]" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[13px] font-medium text-[var(--text-primary)] break-words">
                              {r.title || workflowName(r.workflow_id) || r.agent_type}
                            </span>
                            <StatusBadge status={r.status} />
                          </div>
                          <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                            {r.run_kind} · {formatRelativeTime(r.created_at)} · {formatDurationBetween(r.started_at, r.finished_at)}
                            {r.graph_hits > 0 && <> · {r.graph_hits} graph hits</>}
                          </div>
                        </div>
                      </button>
                      {expanded && (
                        <div className="px-3 pb-3 flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-3">
                          <div className="flex flex-wrap gap-2">
                            {r.workflow_id && workflowName(r.workflow_id) && (
                              <button type="button" className="ui-btn-secondary !py-1 !text-xs" onClick={() => onOpenRunInCanvas(r)}>
                                Open in Canvas <ArrowRight className="h-3 w-3" />
                              </button>
                            )}
                            {live && (
                              <button type="button" className="ui-btn-danger !py-1 !text-xs" onClick={() => void cancelRun(r.id)}>
                                <Square className="h-3 w-3" /> Cancel Run
                              </button>
                            )}
                          </div>
                          {r.result_summary && (
                            <p className="text-xs leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words line-clamp-6">{r.result_summary}</p>
                          )}
                          {r.error && <p className="text-xs text-[var(--danger)] break-words">{r.error}</p>}
                          {runDetail?.run.id === r.id ? (
                            runDetail.nodes.length > 0 && (
                              <div className="flex flex-col gap-1.5">
                                {runDetail.nodes.map((n) => {
                                  const open = expandedNodes[n.id];
                                  const out = n.output_data ? JSON.stringify(n.output_data, null, 2) : '';
                                  return (
                                    <div key={n.id} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50">
                                      <button
                                        type="button"
                                        className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left"
                                        onClick={() => setExpandedNodes((prev) => ({ ...prev, [n.id]: !prev[n.id] }))}
                                      >
                                        <StepTypeIcon nodeType={n.node_type} className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
                                        <span className="text-xs font-medium text-[var(--text-primary)] truncate flex-1">{n.title || n.node_key}</span>
                                        <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums">
                                          {formatDurationBetween(n.started_at, n.finished_at)}
                                        </span>
                                        <StatusBadge status={n.status} />
                                      </button>
                                      {open && (
                                        <div className="px-2.5 pb-2.5 flex flex-col gap-1.5">
                                          {n.error && <p className="text-[11px] text-[var(--danger)] break-words">{n.error}</p>}
                                          {out && (
                                            <pre className="max-h-56 overflow-auto rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 text-[10.5px] font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-words">
                                              {out.length > 6000 ? `${out.slice(0, 6000)}\n…` : out}
                                            </pre>
                                          )}
                                          {n.logs && (
                                            <pre className="max-h-40 overflow-auto rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 text-[10.5px] font-mono text-[var(--text-muted)] whitespace-pre-wrap break-words">
                                              {n.logs}
                                            </pre>
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )
                          ) : (
                            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading run detail…
                            </div>
                          )}
                          {r.logs && !runDetail?.nodes.length && (
                            <pre className="max-h-48 overflow-auto rounded-md bg-[var(--bg-subtle)] border border-[var(--border-subtle)] p-2 text-[10.5px] font-mono text-[var(--text-muted)] whitespace-pre-wrap break-words">
                              {r.logs}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default WorkflowsView;
