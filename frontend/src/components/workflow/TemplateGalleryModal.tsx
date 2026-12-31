import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  ArrowRight,
  Blocks,
  BookmarkCheck,
  Bot,
  Boxes,
  Braces,
  Box,
  BrainCircuit,
  Briefcase,
  Code2,
  Cpu,
  Database,
  FileJson,
  GitBranch,
  GitMerge,
  Globe,
  Layers,
  LayoutGrid,
  Link2,
  Loader2,
  Mail,
  Network,
  Plug,
  Repeat,
  Route,
  Search,
  Server,
  Sparkles,
  Split,
  Telescope,
  Terminal,
  Trash2,
  Users,
  Webhook,
  Workflow,
  Wrench,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import {
  BUILTIN_WORKFLOW_TEMPLATES,
  TEMPLATE_CATEGORIES,
  getStepTypeMeta,
  normalizeGraphSpec,
  type TemplateCategoryId,
} from '../../lib/workflowCatalog';
import type {
  WorkflowGraphSpec,
  WorkflowNodeSpec,
  WorkflowTemplateDto,
} from '../../types/api';

// =============================================================================
// Shared visual helpers (also used by WorkflowsView library cards)
// =============================================================================

const ICON_BY_NAME: Record<string, LucideIcon> = {
  Bot,
  Users,
  UsersRound: Users,
  Terminal,
  SquareTerminal: Terminal,
  Sparkles,
  Database,
  Network,
  BookmarkCheck,
  BookmarkPlus: BookmarkCheck,
  Save: BookmarkCheck,
  Mail,
  Inbox: Mail,
  Search,
  ScanSearch: Search,
  Globe,
  Link: Link2,
  Link2,
  Plug,
  Cable: Plug,
  Code: Code2,
  Code2,
  GitBranch,
  Split,
  Shuffle: Split,
  Braces,
  FileJson,
  Cpu,
  Workflow,
  Zap,
  Server,
  Brain: BrainCircuit,
  BrainCircuit,
  Layers,
  Box,
  GitMerge,
  Merge: GitMerge,
  Combine: GitMerge,
  Repeat,
  Webhook,
  Wrench,
  Route,
  Boxes,
  Blocks,
  Telescope,
  Activity,
};

const ICON_BY_TYPE: Record<string, LucideIcon> = {
  crew_agent: Bot,
  agent_task: Bot,
  cli_agent: Terminal,
  crew_synthesizer: GitMerge,
  db_query: Database,
  graph_query: Network,
  store_memory: BookmarkCheck,
  connector_fetch: Mail,
  web_search: Search,
  web_fetch: Globe,
  http_request: Webhook,
  mcp_tool: Plug,
  shell_cmd: Terminal,
  condition_router: GitBranch,
  parallel_map: Split,
  transform_json: Braces,
};

export function resolveStepIcon(nodeType: string): LucideIcon {
  const meta = safeStepMeta(nodeType);
  return (meta?.iconName && ICON_BY_NAME[meta.iconName]) || ICON_BY_TYPE[nodeType] || Workflow;
}

export function safeStepMeta(nodeType: string) {
  try {
    return getStepTypeMeta(nodeType);
  } catch {
    return null;
  }
}

export function StepTypeIcon({ nodeType, className }: { nodeType: string; className?: string }) {
  const Icon = resolveStepIcon(nodeType);
  return <Icon className={className || 'h-3.5 w-3.5'} />;
}

/** Topological stage columns (cycle-safe) for compact DAG previews. */
export function computeStageColumns(spec: WorkflowGraphSpec): WorkflowNodeSpec[][] {
  const nodes = Array.isArray(spec?.nodes) ? spec.nodes : [];
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const parents = new Map<string, Set<string>>();
  for (const n of nodes) {
    const set = new Set<string>();
    for (const d of n.depends_on || []) if (d !== n.key && byKey.has(d)) set.add(d);
    parents.set(n.key, set);
  }
  for (const e of Array.isArray(spec?.edges) ? spec.edges : []) {
    if (e && e.from !== e.to && byKey.has(e.from) && byKey.has(e.to)) {
      parents.get(e.to)?.add(e.from);
    }
  }
  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const level = (key: string): number => {
    if (memo.has(key)) return memo.get(key)!;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    let max = -1;
    for (const p of parents.get(key) || []) max = Math.max(max, level(p));
    visiting.delete(key);
    memo.set(key, max + 1);
    return max + 1;
  };
  const cols: WorkflowNodeSpec[][] = [];
  for (const n of nodes) {
    const l = level(n.key);
    (cols[l] ||= []).push(n);
  }
  return cols.filter(Boolean);
}

/** Flattened topological order (used for compact step chains). */
export function orderedNodes(spec: WorkflowGraphSpec): WorkflowNodeSpec[] {
  return computeStageColumns(spec).flat();
}

function fallbackStepTypeLabel(nodeType: string): string {
  if (nodeType === 'crew_agent') return 'Agent';
  if (nodeType === 'crew_synthesizer') return 'Synthesizer';
  return prettyCapability(nodeType);
}

export function StepChip({
  node,
  compact = false,
}: {
  node: Pick<WorkflowNodeSpec, 'node_type' | 'title'>;
  compact?: boolean;
}) {
  const meta = safeStepMeta(node.node_type);
  const pill =
    meta?.pillClass ||
    'bg-[var(--bg-subtle)] border-[var(--border-subtle)] text-[var(--text-secondary)]';
  const fallback = fallbackStepTypeLabel(node.node_type);
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-tight max-w-[180px] ${pill}`}
      title={`${meta?.label || fallback}: ${node.title}`}
    >
      <StepTypeIcon nodeType={node.node_type} className="h-3 w-3 shrink-0" />
      <span className="truncate">{compact ? meta?.shortLabel || fallback : node.title || meta?.shortLabel || fallback}</span>
    </span>
  );
}

/** Horizontal step chain: `SQL Query → AI Analyst → Save Memory` */
export function PipelineChain({
  spec,
  max = 5,
  compact = true,
}: {
  spec: WorkflowGraphSpec;
  max?: number;
  compact?: boolean;
}) {
  const cols = useMemo(() => computeStageColumns(spec), [spec]);
  const total = cols.reduce((acc, c) => acc + c.length, 0);
  if (total === 0) {
    return <span className="text-[11px] italic text-[var(--text-muted)]">Empty canvas — no steps yet</span>;
  }
  let shown = 0;
  const items: ReactNode[] = [];
  for (let ci = 0; ci < cols.length && shown < max; ci++) {
    const col = cols[ci];
    if (ci > 0) {
      items.push(<ArrowRight key={`arr-${ci}`} className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />);
    }
    const remainingBudget = max - shown;
    const visible = col.slice(0, Math.max(1, remainingBudget));
    shown += visible.length;
    if (visible.length > 1) {
      items.push(
        <span
          key={`col-${ci}`}
          className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-dashed border-[var(--border-strong)] px-1 py-0.5"
          title="Parallel stage"
        >
          {visible.map((n) => (
            <StepChip key={n.key} node={n} compact={compact} />
          ))}
        </span>,
      );
    } else {
      items.push(<StepChip key={visible[0].key} node={visible[0]} compact={compact} />);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-1">
      {items}
      {total > shown && (
        <span className="ui-badge !text-[10px] !px-1.5 !py-0">+{total - shown} more</span>
      )}
    </div>
  );
}

// =============================================================================
// Template Gallery
// =============================================================================

type CapabilityFilter = 'all' | 'multi_agent' | 'cli' | 'db' | 'web' | 'control';

const CAPABILITY_FILTERS: { id: CapabilityFilter; label: string; icon: LucideIcon }[] = [
  { id: 'all', label: 'All', icon: LayoutGrid },
  { id: 'multi_agent', label: 'Multi-Agent', icon: Users },
  { id: 'cli', label: 'Agent CLI', icon: Terminal },
  { id: 'db', label: 'Database SQL', icon: Database },
  { id: 'web', label: 'Web Search', icon: Globe },
  { id: 'control', label: 'Conditional / Fan-Out', icon: GitBranch },
];

const CATEGORY_ICONS: Record<string, LucideIcon> = {
  all: LayoutGrid,
  crews: Users,
  executive: Briefcase,
  engineering: Code2,
  research: Telescope,
  database: Database,
  devops: Server,
  custom: Sparkles,
};

const CATEGORY_LONG_LABELS: Record<string, string> = {
  all: 'All Templates',
  crews: 'Multi-Agent Pipelines',
  executive: 'Executive & Email/Plaud',
  engineering: 'Engineering & Code Audit',
  research: 'Research & Web Intelligence',
  database: 'Database & SQL Analytics',
  devops: 'DevOps & Automation',
  custom: 'My Custom Templates',
};

const KNOWN_CATEGORY_IDS = new Set(['crews', 'executive', 'engineering', 'research', 'database', 'devops']);

function nodeTypesOf(tpl: WorkflowTemplateDto): Set<string> {
  const nodes = Array.isArray(tpl.graph_spec?.nodes) ? tpl.graph_spec.nodes : [];
  return new Set(nodes.map((n) => String(n.node_type || '')));
}

function matchesCapability(tpl: WorkflowTemplateDto, cap: CapabilityFilter): boolean {
  if (cap === 'all') return true;
  const types = nodeTypesOf(tpl);
  const caps = (Array.isArray(tpl.required_capabilities) ? tpl.required_capabilities : []).map((c) =>
    String(c).toLowerCase(),
  );
  const capHas = (...needles: string[]) => caps.some((c) => needles.some((n) => c.includes(n)));
  switch (cap) {
    case 'multi_agent':
      return (
        types.has('crew_agent') ||
        types.has('crew_synthesizer') ||
        capHas('multi_agent', 'parallel_agents', 'sequential_agents', 'crew')
      );
    case 'cli':
      return types.has('cli_agent') || capHas('cli');
    case 'db':
      return types.has('db_query') || capHas('sql', 'database', 'db');
    case 'web':
      return types.has('web_search') || types.has('web_fetch') || types.has('http_request') || capHas('web');
    case 'control':
      return types.has('condition_router') || types.has('parallel_map') || capHas('condition', 'fan', 'parallel');
  }
}

function templateBucket(tpl: WorkflowTemplateDto): string {
  return KNOWN_CATEGORY_IDS.has(tpl.category) ? tpl.category : 'general';
}

export function prettyCapability(cap: string): string {
  const normalized = cap.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (
    normalized === 'crew' ||
    normalized === 'crews' ||
    normalized === 'parallel_crew' ||
    normalized === 'sequential_crew' ||
    normalized === 'crew_multi_agent' ||
    normalized === 'multi_agent'
  ) {
    return 'Multi-Agent';
  }
  return cap
    .replace(/\bcrews?\b/gi, 'Multi-Agent')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (m) => m.toUpperCase());
}

export interface TemplateGalleryModalProps {
  open: boolean;
  onClose: () => void;
  customTemplates: WorkflowTemplateDto[];
  onLoadTemplate: (tpl: WorkflowTemplateDto) => void;
  onDeleteCustomTemplate?: (tpl: WorkflowTemplateDto) => Promise<void> | void;
  initialCategory?: TemplateCategoryId;
}

export function TemplateGalleryModal({
  open,
  onClose,
  customTemplates,
  onLoadTemplate,
  onDeleteCustomTemplate,
  initialCategory = 'all',
}: TemplateGalleryModalProps) {
  const [category, setCategory] = useState<string>(initialCategory);
  const [capability, setCapability] = useState<CapabilityFilter>('all');
  const [query, setQuery] = useState('');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setCategory(initialCategory);
    setPreviewId(null);
    const t = window.setTimeout(() => searchRef.current?.focus(), 40);
    return () => window.clearTimeout(t);
  }, [open, initialCategory]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (previewId) setPreviewId(null);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, previewId]);

  const allTemplates = useMemo<WorkflowTemplateDto[]>(() => {
    const builtins = (BUILTIN_WORKFLOW_TEMPLATES || []).map((t) => ({ ...t, is_builtin: true }));
    const customs = (customTemplates || []).map((t) => ({ ...t, is_builtin: false }));
    return [...customs, ...builtins];
  }, [customTemplates]);

  const inCategory = (tpl: WorkflowTemplateDto, cat: string) => {
    if (cat === 'all') return true;
    if (cat === 'custom') return !tpl.is_builtin;
    return tpl.category === cat;
  };

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const c of TEMPLATE_CATEGORIES) {
      counts[c.id] = allTemplates.filter((t) => inCategory(t, c.id)).length;
    }
    return counts;
  }, [allTemplates]);

  const visibleTemplates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allTemplates.filter((tpl) => {
      if (!inCategory(tpl, category)) return false;
      if (!matchesCapability(tpl, capability)) return false;
      if (!q) return true;
      const hay = [
        tpl.name,
        tpl.tagline,
        tpl.description,
        tpl.badge,
        tpl.category,
        ...(tpl.required_capabilities || []),
        ...(tpl.graph_spec?.nodes || []).map((n) => `${n.title} ${n.node_type}`),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [allTemplates, category, capability, query]);

  const previewTpl = useMemo(
    () => allTemplates.find((t) => (t.id || t.slug) === previewId) || null,
    [allTemplates, previewId],
  );

  if (!open) return null;

  const activeCategoryLabel = CATEGORY_LONG_LABELS[category] || category;

  const handleDelete = async (tpl: WorkflowTemplateDto) => {
    if (!onDeleteCustomTemplate) return;
    setDeletingId(tpl.id);
    try {
      await onDeleteCustomTemplate(tpl);
      if (previewId === tpl.id) setPreviewId(null);
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/45 dark:bg-black/65 backdrop-blur-[2px] p-2 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Workflow Template Gallery"
    >
      <div className="ui-card max-w-7xl w-[95vw] h-[88vh] flex flex-col overflow-hidden rounded-2xl !shadow-[var(--shadow-float)]">
        {/* Header */}
        <div className="shrink-0 border-b border-[var(--border-subtle)] px-4 sm:px-6 py-4 flex flex-col gap-3">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)] border border-[var(--accent-border)]">
                  <LayoutGrid className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <h2 className="text-base font-semibold text-[var(--text-primary)] leading-tight">
                    Workflow Template Gallery
                  </h2>
                  <p className="text-xs text-[var(--text-muted)]">
                    {allTemplates.length} prebuilt AI Agent, CLI, Data &amp; Web pipelines — preview the DAG, then load
                    into the canvas in one click.
                  </p>
                </div>
              </div>
            </div>
            <button type="button" className="ui-btn-ghost !p-2" onClick={onClose} aria-label="Close gallery">
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
            <div className="relative lg:w-80 shrink-0">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                ref={searchRef}
                className="ui-input !pl-8"
                placeholder="Search templates, steps, capabilities…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 -mb-0.5">
              {CAPABILITY_FILTERS.map((f) => {
                const Icon = f.icon;
                const active = capability === f.id;
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setCapability(f.id)}
                    className={`shrink-0 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                      active
                        ? 'bg-[var(--accent)] border-transparent text-[var(--accent-fg)]'
                        : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Icon className="h-3 w-3" />
                    {f.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Mobile category pills */}
          <div className="flex md:hidden items-center gap-1.5 overflow-x-auto pb-0.5">
            {TEMPLATE_CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setCategory(c.id)}
                className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ${
                  category === c.id
                    ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)]'
                    : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                }`}
              >
                {c.label} <span className="opacity-70">{categoryCounts[c.id] ?? 0}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Category sidebar */}
          <aside className="hidden md:flex w-60 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 overflow-y-auto p-3 gap-0.5">
            <div className="ui-section-title px-2 pb-1.5">Categories</div>
            {TEMPLATE_CATEGORIES.map((c) => {
              const Icon = CATEGORY_ICONS[c.id] || LayoutGrid;
              const active = category === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setCategory(c.id)}
                  title={c.description}
                  className={`w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors ${
                    active
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-medium shadow-[var(--shadow-xs)] border border-[var(--border-subtle)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text-primary)] border border-transparent'
                  }`}
                >
                  <Icon className={`h-4 w-4 shrink-0 ${active ? 'text-[var(--accent)]' : ''}`} />
                  <span className="flex-1 min-w-0 truncate">{CATEGORY_LONG_LABELS[c.id] || c.label}</span>
                  <span
                    className={`text-[11px] tabular-nums rounded-full px-1.5 ${
                      active ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'text-[var(--text-muted)]'
                    }`}
                  >
                    {categoryCounts[c.id] ?? 0}
                  </span>
                </button>
              );
            })}
            <div className="mt-auto pt-4 px-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
              Tip: open any workflow in the canvas and use <span className="font-medium">Save as Template</span>{' '}
              to add it to <span className="font-medium">My Custom Templates</span>.
            </div>
          </aside>

          {/* Grid */}
          <section className="flex-1 min-w-0 min-h-0 overflow-y-auto px-4 sm:px-6 py-5">
            <div className="flex items-baseline justify-between gap-3 mb-3">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">{activeCategoryLabel}</h3>
              <span className="text-xs text-[var(--text-muted)]">
                {visibleTemplates.length} template{visibleTemplates.length === 1 ? '' : 's'}
              </span>
            </div>

            {visibleTemplates.length === 0 ? (
              <div className="ui-subtle flex flex-col items-center justify-center text-center gap-2 py-16 px-6">
                <Sparkles className="h-6 w-6 text-[var(--text-muted)]" />
                <div className="text-sm font-medium text-[var(--text-primary)]">
                  {category === 'custom' ? 'No custom templates yet' : 'No templates match these filters'}
                </div>
                <p className="text-xs text-[var(--text-muted)] max-w-sm">
                  {category === 'custom'
                    ? 'Open any workflow in the canvas and click “Save as Template” to reuse it here.'
                    : 'Try a different category, capability filter, or search term.'}
                </p>
              </div>
            ) : (
              <div
                className={`grid gap-4 grid-cols-1 sm:grid-cols-2 ${
                  previewTpl ? 'xl:grid-cols-2 2xl:grid-cols-3' : 'xl:grid-cols-3 2xl:grid-cols-4'
                }`}
              >
                {visibleTemplates.map((tpl) => {
                  const id = tpl.id || tpl.slug;
                  const active = previewId === id;
                  const nodeCount = tpl.graph_spec?.nodes?.length || 0;
                  const catLabel =
                    TEMPLATE_CATEGORIES.find((c) => c.id === tpl.category)?.label || prettyCapability(tpl.category || 'general');
                  return (
                    <article
                      key={id}
                      className={`ui-card ui-card-hover group flex flex-col gap-3 p-4 cursor-pointer ${
                        active ? '!border-[var(--accent)] ring-2 ring-[var(--accent-soft)]' : ''
                      }`}
                      onClick={() => setPreviewId(active ? null : id)}
                    >
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="ui-badge !text-[10.5px]">{catLabel}</span>
                        {tpl.badge && (
                          <span className="ui-badge !text-[10.5px] !bg-[var(--accent-soft)] !border-[var(--accent-border)] !text-[var(--accent)]">
                            {tpl.badge}
                          </span>
                        )}
                        {!tpl.is_builtin && (
                          <span className="ui-badge !text-[10.5px] !bg-[var(--success-soft)] !border-[var(--success-border)] !text-[var(--success)]">
                            Custom
                          </span>
                        )}
                        <span className="ml-auto text-[11px] text-[var(--text-muted)] tabular-nums">
                          {nodeCount} step{nodeCount === 1 ? '' : 's'}
                        </span>
                      </div>
                      <div className="min-w-0">
                        <h4 className="text-[14px] font-semibold leading-snug text-[var(--text-primary)] line-clamp-2">
                          {tpl.name}
                        </h4>
                        <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)] line-clamp-2">
                          {tpl.tagline || tpl.description}
                        </p>
                      </div>
                      <PipelineChain spec={tpl.graph_spec} max={4} />
                      <div className="mt-auto flex items-center gap-2 pt-1">
                        <button
                          type="button"
                          className="ui-btn-primary !py-1.5 !px-3 !text-xs flex-1"
                          onClick={(e) => {
                            e.stopPropagation();
                            onLoadTemplate(tpl);
                          }}
                        >
                          Load into Canvas <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          className="ui-btn-secondary !py-1.5 !px-2.5 !text-xs"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPreviewId(active ? null : id);
                          }}
                        >
                          {active ? 'Hide' : 'Preview'}
                        </button>
                        {!tpl.is_builtin && onDeleteCustomTemplate && (
                          <button
                            type="button"
                            className="ui-btn-danger !py-1.5 !px-2"
                            title="Delete custom template"
                            disabled={deletingId === tpl.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDelete(tpl);
                            }}
                          >
                            {deletingId === tpl.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* Preview pane */}
          {previewTpl && (
            <TemplatePreviewPane
              tpl={previewTpl}
              onClose={() => setPreviewId(null)}
              onLoad={() => onLoadTemplate(previewTpl)}
              onDelete={!previewTpl.is_builtin && onDeleteCustomTemplate ? () => void handleDelete(previewTpl) : undefined}
              deleting={deletingId === previewTpl.id}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function TemplatePreviewPane({
  tpl,
  onClose,
  onLoad,
  onDelete,
  deleting,
}: {
  tpl: WorkflowTemplateDto;
  onClose: () => void;
  onLoad: () => void;
  onDelete?: () => void;
  deleting: boolean;
}) {
  const spec = useMemo(() => {
    try {
      return normalizeGraphSpec(tpl.graph_spec);
    } catch {
      return tpl.graph_spec;
    }
  }, [tpl.graph_spec]);
  const columns = useMemo(() => computeStageColumns(spec), [spec]);
  const titleByKey = useMemo(() => new Map(spec.nodes.map((n) => [n.key, n.title || n.key])), [spec]);
  const agentNodes = spec.nodes.filter((n) => {
    const c = n.config || {};
    return typeof c.role === 'string' || typeof c.goal === 'string' || typeof c.task === 'string';
  });
  const caps = Array.isArray(tpl.required_capabilities) ? tpl.required_capabilities : [];
  const bucket = templateBucket(tpl);

  return (
    <aside className="absolute inset-0 md:static md:inset-auto z-10 w-full md:w-[400px] xl:w-[440px] shrink-0 flex flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] min-h-0">
      <div className="shrink-0 flex items-start gap-3 px-5 py-4 border-b border-[var(--border-subtle)]">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 mb-1 flex-wrap">
            <span className="ui-badge !text-[10.5px]">{CATEGORY_LONG_LABELS[bucket] || prettyCapability(tpl.category || 'general')}</span>
            {tpl.badge && (
              <span className="ui-badge !text-[10.5px] !bg-[var(--accent-soft)] !border-[var(--accent-border)] !text-[var(--accent)]">
                {tpl.badge}
              </span>
            )}
          </div>
          <h3 className="text-[15px] font-semibold leading-snug text-[var(--text-primary)]">{tpl.name}</h3>
        </div>
        <button type="button" className="ui-btn-ghost !p-1.5" onClick={onClose} aria-label="Close preview">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 flex flex-col gap-5">
        {(tpl.description || tpl.tagline) && (
          <p className="text-[13px] leading-relaxed text-[var(--text-secondary)]">{tpl.description || tpl.tagline}</p>
        )}

        {caps.length > 0 && (
          <div>
            <div className="ui-section-title mb-2">Required Capabilities</div>
            <div className="flex flex-wrap gap-1.5">
              {caps.map((c) => (
                <span key={c} className="ui-badge !text-[11px]">
                  <Zap className="h-3 w-3 text-[var(--warning)]" />
                  {prettyCapability(c)}
                </span>
              ))}
            </div>
          </div>
        )}

        <div>
          <div className="ui-section-title mb-2">Step-by-Step DAG Flow</div>
          <ol className="flex flex-col">
            {columns.map((col, ci) => (
              <li key={ci} className="relative">
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="inline-flex h-5 min-w-5 px-1 items-center justify-center rounded-full bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[10px] font-semibold text-[var(--text-muted)]">
                    {ci + 1}
                  </span>
                  <span className="text-[11px] font-medium text-[var(--text-muted)]">
                    {col.length > 1 ? `Stage ${ci + 1} · ${col.length} in parallel` : `Stage ${ci + 1}`}
                  </span>
                </div>
                <div className={`ml-2.5 pl-4 border-l-2 border-dashed border-[var(--border-subtle)] pb-3 grid gap-2 ${col.length > 1 ? 'sm:grid-cols-2 md:grid-cols-1 xl:grid-cols-2' : ''}`}>
                  {col.map((n) => {
                    const meta = safeStepMeta(n.node_type);
                    const deps = (n.depends_on || []).filter((d) => titleByKey.has(d));
                    return (
                      <div
                        key={n.key}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-2.5"
                        style={meta?.colorHex ? { borderLeft: `3px solid ${meta.colorHex}` } : undefined}
                      >
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`inline-flex h-5 w-5 items-center justify-center rounded ${
                              meta?.iconBgClass || 'bg-[var(--bg-hover)] text-[var(--text-secondary)]'
                            }`}
                          >
                            <StepTypeIcon nodeType={n.node_type} className="h-3 w-3" />
                          </span>
                          <span className="text-[12.5px] font-medium text-[var(--text-primary)] leading-tight line-clamp-2">
                            {n.title || n.key}
                          </span>
                        </div>
                        <div className="mt-1 text-[10.5px] text-[var(--text-muted)]">
                          {meta?.label || fallbackStepTypeLabel(n.node_type)}
                          {deps.length > 0 && <> · after {deps.map((d) => titleByKey.get(d)).join(', ')}</>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </li>
            ))}
          </ol>
        </div>

        {agentNodes.length > 0 && (
          <div>
            <div className="ui-section-title mb-2">Agent Roles &amp; Goals</div>
            <div className="flex flex-col gap-2">
              {agentNodes.map((n) => {
                const c = n.config || {};
                const role = typeof c.role === 'string' ? c.role : '';
                const goal = typeof c.goal === 'string' ? c.goal : '';
                const task = typeof c.task === 'string' ? c.task : '';
                return (
                  <div key={n.key} className="ui-subtle p-3">
                    <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                      <StepTypeIcon nodeType={n.node_type} className="h-3.5 w-3.5 text-[var(--accent)]" />
                      {role || n.title}
                    </div>
                    {goal && (
                      <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                        <span className="font-medium text-[var(--text-primary)]">Goal: </span>
                        {goal}
                      </p>
                    )}
                    {task && (
                      <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-muted)] line-clamp-3">
                        <span className="font-medium">Task: </span>
                        {task}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="shrink-0 flex items-center gap-2 px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40">
        <button type="button" className="ui-btn-primary flex-1" onClick={onLoad}>
          Load into Canvas <ArrowRight className="h-4 w-4" />
        </button>
        {onDelete && (
          <button type="button" className="ui-btn-danger" onClick={onDelete} disabled={deleting}>
            {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
            Delete
          </button>
        )}
      </div>
    </aside>
  );
}

export default TemplateGalleryModal;
