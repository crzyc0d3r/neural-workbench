import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  ArrowLeft,
  BookmarkPlus,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Cloud,
  Copy,
  CopyPlus,
  Cpu,
  Download,
  FileJson,
  HardDrive,
  LayoutGrid,
  LayoutTemplate,
  LoaderCircle,
  Map as MapIcon,
  Maximize,
  Maximize2,
  Minimize,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  Play,
  Plus,
  Save,
  Search,
  Server,
  Settings2,
  Sparkles,
  Square,
  SquareTerminal,
  Target,
  Trash2,
  Upload,
  Workflow,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  IngestionConnectorDto,
  TaskRunDetailResponse,
  TaskRunDto,
  TaskRunNodeDto,
  WorkflowDbConnectionDto,
  WorkflowEdgeSpec,
  WorkflowGraphSpec,
  WorkflowNodeSpec,
  WorkflowProvidersCatalogResponse,
} from '../../types/api';
import {
  STEP_CATEGORIES,
  STEP_TYPE_CATALOG,
  computeAutoLayout,
  getStepTypeMeta,
  normalizeGraphSpec,
  summarizeNodeCard,
  type StepTypeDefinition,
} from '../../lib/workflowCatalog';
import {
  BTN_GHOST,
  BTN_PRIMARY,
  BTN_SECONDARY,
  FIELD_INPUT,
  STATUS_STYLES,
  StatusBadge,
  StepTypeIcon,
  WorkflowStepInspector,
  cliLabel,
  describeNodeExecutor,
  describeWorkflowDefault,
  formatDuration,
  kindLabel,
  primaryOutputText,
  readExecutorCatalog,
  resolveStepIcon,
  runNodeDurationMs,
  statusTone,
  stepColor,
  tint,
  type WorkflowDefaults,
} from './WorkflowStepInspector';
import { WorkflowRunConsole } from './WorkflowRunConsole';

export interface WorkflowCanvasIdeProps {
  workflowId: string | null;
  name: string;
  description: string;
  category: string;
  defaultProviderId: string;
  defaultModel: string;
  defaultAgentCli: string;
  graphSpec: WorkflowGraphSpec;
  isDirty: boolean;
  saving: boolean;
  running: boolean;
  providersCatalog: WorkflowProvidersCatalogResponse | null;
  dbConnections: WorkflowDbConnectionDto[];
  connectors: IngestionConnectorDto[];
  selectedProjectId: string;
  selectedWorkspaceId: string;
  activeRunDetail: TaskRunDetailResponse | null;
  recentRuns: TaskRunDto[];
  onChangeMeta: (
    patch: Partial<{
      name: string;
      description: string;
      category: string;
      defaultProviderId: string;
      defaultModel: string;
      defaultAgentCli: string;
    }>,
  ) => void;
  onChangeGraphSpec: (next: WorkflowGraphSpec) => void;
  onSave: (asCopy?: boolean) => Promise<void> | void;
  onSaveAsTemplate: () => void;
  onRunWorkflow: () => Promise<void> | void;
  onCancelRun: (runId: string) => Promise<void> | void;
  onSelectRun: (runId: string) => Promise<void> | void;
  onOpenSchedule: () => void;
  onOpenProvidersDrawer: () => void;
  onOpenTemplateGallery: () => void;
  onBackToLibrary: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
}

// -----------------------------------------------------------------------------
// Geometry constants
// -----------------------------------------------------------------------------
const NODE_W = 272;
const NODE_H_EST = 132;
const PORT_Y = 24;
const FALSE_PORT_Y = 60;
const GRID = 12;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2;
const MM_W = 208;
const MM_H = 136;
const INSPECTOR_MIN = 340;
const INSPECTOR_MAX = 640;
const LS_PALETTE = 'brain_wf_palette_open';
const LS_INSPECTOR_W = 'brain_wf_inspector_w';
const LS_INSPECTOR_OPEN = 'brain_wf_inspector_open';
const LS_MINIMAP = 'brain_wf_minimap';
const STEP_MIME = 'application/x-brain-step';

const CATEGORY_OPTIONS = ['general', 'crews', 'executive', 'engineering', 'research', 'database', 'devops', 'custom'];

const CATEGORY_LABELS: Record<string, string> = {
  general: 'General',
  crews: 'Multi-Agent',
  executive: 'Executive',
  engineering: 'Engineering',
  research: 'Research',
  database: 'Database',
  devops: 'DevOps',
  custom: 'Custom',
};

function formatCategoryLabel(cat: string): string {
  const key = (cat || 'general').toLowerCase();
  if (CATEGORY_LABELS[key]) return CATEGORY_LABELS[key];
  return cat.replace(/\bcrews?\b/gi, 'Multi-Agent');
}

const KEY_BASE: Record<string, string> = {
  crew_agent: 'agent',
  agent_task: 'brain_agent',
  cli_agent: 'cli',
  crew_synthesizer: 'synth',
  db_query: 'sql',
  graph_query: 'graph',
  store_memory: 'store',
  connector_fetch: 'inbox',
  web_search: 'search',
  web_fetch: 'fetch',
  http_request: 'http',
  mcp_tool: 'mcp',
  shell_cmd: 'shell',
  condition_router: 'router',
  parallel_map: 'map',
  transform_json: 'transform',
};

const EXEC_TONE: Record<string, { fg: string; bg: string; border: string }> = {
  default: { fg: 'var(--text-secondary)', bg: 'var(--bg-subtle)', border: 'var(--border-subtle)' },
  provider: { fg: '#0ea5e9', bg: 'rgba(14,165,233,0.1)', border: 'rgba(14,165,233,0.3)' },
  local: { fg: '#10b981', bg: 'rgba(16,185,129,0.1)', border: 'rgba(16,185,129,0.3)' },
  cli: { fg: '#f97316', bg: 'rgba(249,115,22,0.1)', border: 'rgba(249,115,22,0.3)' },
};

type Viewport = { x: number; y: number; zoom: number };

type Interaction =
  | { kind: 'pan'; sx: number; sy: number; ox: number; oy: number; moved: boolean }
  | { kind: 'node'; key: string; sx: number; sy: number; ox: number; oy: number; moved: boolean }
  | { kind: 'wire'; from: string; handle: 'true' | 'false' | null }
  | { kind: 'minimap' }
  | { kind: 'inspector'; sx: number; sw: number };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const snap = (v: number) => Math.round(v / GRID) * GRID;

function readLs(key: string, def: string): string {
  try {
    return window.localStorage.getItem(key) ?? def;
  } catch {
    return def;
  }
}
function writeLs(key: string, val: string) {
  try {
    window.localStorage.setItem(key, val);
  } catch {
    // ignore
  }
}

function pos(n: WorkflowNodeSpec): { x: number; y: number } {
  const p = n.position;
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : { x: 60, y: 60 };
}

function edgeHandle(e: WorkflowEdgeSpec): 'true' | 'false' | null {
  const h = String(e.condition_branch ?? e.source_handle ?? '').toLowerCase();
  return h === 'true' ? 'true' : h === 'false' ? 'false' : null;
}

function edgeId(e: WorkflowEdgeSpec): string {
  return e.id || `e-${e.from}-${e.to}${edgeHandle(e) ? `-${edgeHandle(e)}` : ''}`;
}

function syncDepends(nodes: WorkflowNodeSpec[], edges: WorkflowEdgeSpec[]): WorkflowNodeSpec[] {
  return nodes.map((n) => {
    const deps = Array.from(new Set(edges.filter((e) => e.to === n.key).map((e) => e.from)));
    return { ...n, depends_on: deps };
  });
}

function deepMapStrings(v: unknown, fn: (s: string) => string): unknown {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) return v.map((x) => deepMapStrings(x, fn));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = deepMapStrings(val, fn);
    return out;
  }
  return v;
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rewriteRefs(config: Record<string, unknown> | undefined, from: string, to: string): Record<string, unknown> {
  const re = new RegExp(`\\{\\{\\s*${escapeRe(from)}(\\.|\\s*\\}\\})`, 'g');
  return deepMapStrings(config ?? {}, (s) => s.replace(re, (_m, tail: string) => `{{${to}${tail.trim() === '}}' ? '}}' : tail}`)) as Record<
    string,
    unknown
  >;
}

function wouldCycle(edges: WorkflowEdgeSpec[], from: string, to: string): boolean {
  // Adding from -> to creates a cycle iff `from` is reachable from `to`.
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from)!.push(e.to);
  }
  const stack = [to];
  const seen = new Set<string>();
  while (stack.length) {
    const k = stack.pop()!;
    if (k === from) return true;
    if (seen.has(k)) continue;
    seen.add(k);
    for (const nx of adj.get(k) ?? []) stack.push(nx);
  }
  return false;
}

function bezier(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(56, Math.abs(x2 - x1) * 0.5);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

// =============================================================================
// Component
// =============================================================================

export function WorkflowCanvasIde(props: WorkflowCanvasIdeProps) {
  const {
    workflowId,
    name,
    description,
    category,
    defaultProviderId,
    defaultModel,
    defaultAgentCli,
    graphSpec,
    isDirty,
    saving,
    running,
    providersCatalog,
    activeRunDetail,
    recentRuns,
    onChangeMeta,
    onChangeGraphSpec,
    onSave,
    onSaveAsTemplate,
    onRunWorkflow,
    onCancelRun,
    onSelectRun,
    onOpenSchedule,
    onOpenProvidersDrawer,
    onOpenTemplateGallery,
    onBackToLibrary,
    onNotify,
  } = props;

  const spec = useMemo(() => normalizeGraphSpec(graphSpec), [graphSpec]);
  const specRef = useRef<WorkflowGraphSpec>(spec);
  const lastSpecRef = useRef<WorkflowGraphSpec | null>(null);
  if (lastSpecRef.current !== spec) {
    lastSpecRef.current = spec;
    specRef.current = spec;
  }

  const catalog = useMemo(() => readExecutorCatalog(providersCatalog), [providersCatalog]);
  const defaults: WorkflowDefaults = useMemo(
    () => ({ providerId: defaultProviderId, model: defaultModel, agentCli: defaultAgentCli }),
    [defaultProviderId, defaultModel, defaultAgentCli],
  );

  // ------------------------------------------------------------------ UI state
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.innerWidth < 1100 ? false : readLs(LS_PALETTE, 'true') !== 'false',
  );
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => readLs(LS_INSPECTOR_OPEN, 'true') !== 'false');
  const [inspectorWidth, setInspectorWidth] = useState<number>(() => clamp(Number(readLs(LS_INSPECTOR_W, '380')) || 380, INSPECTOR_MIN, INSPECTOR_MAX));
  const [showMinimap, setShowMinimap] = useState<boolean>(() => readLs(LS_MINIMAP, 'true') !== 'false');
  const [paletteSearch, setPaletteSearch] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [hoverEdge, setHoverEdge] = useState<string | null>(null);
  const [viewport, setViewport] = useState<Viewport>({ x: 80, y: 80, zoom: 1 });
  const [smooth, setSmooth] = useState(false);
  const [canvasSize, setCanvasSize] = useState({ w: 800, h: 600 });
  const [drag, setDrag] = useState<{ key: string; x: number; y: number } | null>(null);
  const [wire, setWire] = useState<{ from: string; handle: 'true' | 'false' | null; x: number; y: number; target: string | null } | null>(null);
  const [panning, setPanning] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [execMenuOpen, setExecMenuOpen] = useState(false);
  const [execAnchor, setExecAnchor] = useState<{ top: number; right: number }>({ top: 56, right: 16 });
  const [goalOpen, setGoalOpen] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonText, setJsonText] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const interactionRef = useRef<Interaction | null>(null);
  const sizesRef = useRef<Map<string, number>>(new Map());
  const spaceRef = useRef(false);
  const smoothTimer = useRef<number | null>(null);
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;
  const inspectorWidthRef = useRef(inspectorWidth);
  inspectorWidthRef.current = inspectorWidth;

  useEffect(() => writeLs(LS_PALETTE, String(paletteOpen)), [paletteOpen]);
  useEffect(() => writeLs(LS_INSPECTOR_OPEN, String(inspectorOpen)), [inspectorOpen]);
  useEffect(() => writeLs(LS_INSPECTOR_W, String(inspectorWidth)), [inspectorWidth]);
  useEffect(() => writeLs(LS_MINIMAP, String(showMinimap)), [showMinimap]);

  const animateViewport = useCallback((next: Viewport) => {
    setSmooth(true);
    setViewport(next);
    if (smoothTimer.current) window.clearTimeout(smoothTimer.current);
    smoothTimer.current = window.setTimeout(() => setSmooth(false), 320);
  }, []);

  // ------------------------------------------------------------------ run overlay
  const runRelevant = Boolean(
    activeRunDetail &&
      (!workflowId || !activeRunDetail.run.workflow_id || activeRunDetail.run.workflow_id === workflowId),
  );
  const runNodes = useMemo(() => {
    const m = new Map<string, TaskRunNodeDto>();
    if (runRelevant && activeRunDetail) for (const n of activeRunDetail.nodes ?? []) m.set(n.node_key, n);
    return m;
  }, [activeRunDetail, runRelevant]);
  const runStatus = runRelevant ? activeRunDetail?.run.status : undefined;
  const runActive = running || runStatus === 'running' || runStatus === 'queued';

  // Tick every second while a run is active so live durations update.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!runActive) return;
    const t = window.setInterval(() => setTick((v) => v + 1), 1000);
    return () => window.clearInterval(t);
  }, [runActive]);

  // ------------------------------------------------------------------ graph mutations
  const commit = useCallback(
    (nodes: WorkflowNodeSpec[], edges: WorkflowEdgeSpec[]) => {
      const next: WorkflowGraphSpec = { ...specRef.current, nodes: syncDepends(nodes, edges), edges };
      specRef.current = next;
      onChangeGraphSpec(next);
    },
    [onChangeGraphSpec],
  );

  const patchNode = useCallback(
    (key: string, patch: Partial<WorkflowNodeSpec>) => {
      const cur = specRef.current;
      commit(
        cur.nodes.map((n) => (n.key === key ? { ...n, ...patch } : n)),
        cur.edges,
      );
    },
    [commit],
  );

  const patchConfig = useCallback(
    (key: string, patch: Record<string, unknown>) => {
      const cur = specRef.current;
      commit(
        cur.nodes.map((n) => {
          if (n.key !== key) return n;
          const cfg: Record<string, unknown> = { ...(n.config ?? {}) };
          for (const [k, v] of Object.entries(patch)) {
            if (v === undefined) delete cfg[k];
            else cfg[k] = v;
          }
          return { ...n, config: cfg };
        }),
        cur.edges,
      );
    },
    [commit],
  );

  const replaceConfig = useCallback(
    (key: string, config: Record<string, unknown>, nodePatch?: Partial<WorkflowNodeSpec>) => {
      const cur = specRef.current;
      commit(
        cur.nodes.map((n) => (n.key === key ? { ...n, ...(nodePatch ?? {}), config } : n)),
        cur.edges,
      );
    },
    [commit],
  );

  const uniqueKey = useCallback((type: string) => {
    const base = KEY_BASE[type] || type.replace(/[^a-z0-9_]/gi, '_') || 'step';
    const keys = new Set(specRef.current.nodes.map((n) => n.key));
    let i = 1;
    while (keys.has(`${base}_${i}`)) i += 1;
    return `${base}_${i}`;
  }, []);

  const freeSpot = useCallback((x: number, y: number) => {
    let yy = y;
    let guard = 0;
    while (
      guard < 40 &&
      specRef.current.nodes.some((n) => {
        const p = pos(n);
        return Math.abs(p.x - x) < 220 && Math.abs(p.y - yy) < 130;
      })
    ) {
      yy += 156;
      guard += 1;
    }
    return { x: snap(x), y: snap(yy) };
  }, []);

  const ensureVisible = useCallback(
    (p: { x: number; y: number }) => {
      const vp = viewportRef.current;
      const el = canvasRef.current;
      if (!el) return;
      const W = el.clientWidth;
      const H = el.clientHeight;
      const sx = p.x * vp.zoom + vp.x;
      const sy = p.y * vp.zoom + vp.y;
      if (sx < 20 || sy < 20 || sx + NODE_W * vp.zoom > W - 20 || sy + NODE_H_EST * vp.zoom > H - 20) {
        animateViewport({
          zoom: vp.zoom,
          x: W / 2 - (p.x + NODE_W / 2) * vp.zoom,
          y: H / 2 - (p.y + NODE_H_EST / 2) * vp.zoom,
        });
      }
    },
    [animateViewport],
  );

  const addStep = useCallback(
    (type: string, at?: { x: number; y: number }) => {
      const meta = getStepTypeMeta(type);
      const key = uniqueKey(type);
      const cur = specRef.current;
      const sel = selectedKeyRef.current ? cur.nodes.find((n) => n.key === selectedKeyRef.current) : undefined;
      let config: Record<string, unknown> = JSON.parse(JSON.stringify(meta?.defaultConfig ?? {}));
      let position: { x: number; y: number };
      const edges = [...cur.edges];
      if (at) {
        position = { x: snap(at.x), y: snap(at.y) };
      } else if (sel) {
        const sp = pos(sel);
        position = freeSpot(sp.x + 330, sp.y);
        const handle = sel.node_type === 'condition_router' ? 'true' : null;
        edges.push({
          id: `e-${sel.key}-${key}${handle ? `-${handle}` : ''}`,
          from: sel.key,
          to: key,
          ...(handle ? { source_handle: handle, condition_branch: handle, label: 'TRUE' } : {}),
        });
        config = rewriteRefs(config, 'previous', sel.key);
      } else {
        const el = canvasRef.current;
        const vp = viewportRef.current;
        const W = el?.clientWidth ?? 800;
        const H = el?.clientHeight ?? 600;
        position = freeSpot((W / 2 - vp.x) / vp.zoom - NODE_W / 2, (H / 2 - vp.y) / vp.zoom - NODE_H_EST / 2);
      }
      const node: WorkflowNodeSpec = {
        key,
        title: meta?.label || type,
        node_type: type,
        position,
        config,
        depends_on: [],
      };
      commit([...cur.nodes, node], edges);
      setSelectedKey(key);
      setSelectedEdge(null);
      setInspectorOpen(true);
      if (!at) window.requestAnimationFrame(() => ensureVisible(position));
      onNotify('success', `Added ${meta?.label || type}${sel && !at ? ` after "${sel.title || sel.key}"` : ''}`);
    },
    [commit, uniqueKey, freeSpot, ensureVisible, onNotify],
  );

  const deleteNode = useCallback(
    (key: string) => {
      const cur = specRef.current;
      commit(
        cur.nodes.filter((n) => n.key !== key),
        cur.edges.filter((e) => e.from !== key && e.to !== key),
      );
      if (selectedKeyRef.current === key) setSelectedKey(null);
      sizesRef.current.delete(key);
    },
    [commit],
  );

  const duplicateNode = useCallback(
    (key: string) => {
      const cur = specRef.current;
      const src = cur.nodes.find((n) => n.key === key);
      if (!src) return;
      const nk = uniqueKey(src.node_type);
      const p = pos(src);
      const copy: WorkflowNodeSpec = {
        ...JSON.parse(JSON.stringify(src)),
        key: nk,
        title: `${src.title || src.key} (copy)`,
        position: freeSpot(p.x + 36, p.y + 36),
        depends_on: [],
      };
      // Keep the same upstream wiring for the copy (parallel multi-agent pattern).
      const inbound = cur.edges.filter((e) => e.to === key).map((e) => ({ ...e, id: `e-${e.from}-${nk}${edgeHandle(e) ? `-${edgeHandle(e)}` : ''}`, to: nk }));
      commit([...cur.nodes, copy], [...cur.edges, ...inbound]);
      setSelectedKey(nk);
      onNotify('success', `Duplicated "${src.title || src.key}"`);
    },
    [commit, uniqueKey, freeSpot, onNotify],
  );

  const renameKey = useCallback(
    (oldKey: string, newKey: string): boolean => {
      const cur = specRef.current;
      if (cur.nodes.some((n) => n.key === newKey)) {
        onNotify('error', `A step with key "${newKey}" already exists.`);
        return false;
      }
      const nodes = cur.nodes.map((n) => ({
        ...n,
        key: n.key === oldKey ? newKey : n.key,
        config: rewriteRefs(n.config, oldKey, newKey),
      }));
      const edges = cur.edges.map((e) => {
        const ne = { ...e, from: e.from === oldKey ? newKey : e.from, to: e.to === oldKey ? newKey : e.to };
        return { ...ne, id: `e-${ne.from}-${ne.to}${edgeHandle(ne) ? `-${edgeHandle(ne)}` : ''}` };
      });
      commit(nodes, edges);
      const h = sizesRef.current.get(oldKey);
      if (h) sizesRef.current.set(newKey, h);
      if (selectedKeyRef.current === oldKey) setSelectedKey(newKey);
      onNotify('success', `Renamed step key to "${newKey}" and updated bindings.`);
      return true;
    },
    [commit, onNotify],
  );

  const connect = useCallback(
    (from: string, to: string, handle: 'true' | 'false' | null) => {
      const cur = specRef.current;
      if (from === to) return;
      if (cur.edges.some((e) => e.from === from && e.to === to)) {
        onNotify('info', 'These steps are already connected.');
        return;
      }
      if (wouldCycle(cur.edges, from, to)) {
        onNotify('error', 'That connection would create a cycle — workflows must be a DAG.');
        return;
      }
      const edge: WorkflowEdgeSpec = {
        id: `e-${from}-${to}${handle ? `-${handle}` : ''}`,
        from,
        to,
        ...(handle ? { source_handle: handle, condition_branch: handle, label: handle.toUpperCase() } : {}),
      };
      const nodes = cur.nodes.map((n) => (n.key === to ? { ...n, config: rewriteRefs(n.config, 'previous', from) } : n));
      commit(nodes, [...cur.edges, edge]);
      setSelectedEdge(edgeId(edge));
    },
    [commit, onNotify],
  );

  const removeEdge = useCallback(
    (id: string) => {
      const cur = specRef.current;
      commit(
        cur.nodes,
        cur.edges.filter((e) => edgeId(e) !== id),
      );
      setSelectedEdge(null);
    },
    [commit],
  );

  const autoLayout = useCallback(() => {
    const cur = specRef.current;
    if (!cur.nodes.length) return;
    commit(computeAutoLayout(cur.nodes, cur.edges), cur.edges);
    window.requestAnimationFrame(() => fitRef.current());
    onNotify('info', 'Auto-layout applied.');
  }, [commit, onNotify]);

  // ------------------------------------------------------------------ viewport
  const nodeHeight = (key: string) => sizesRef.current.get(key) ?? NODE_H_EST;

  const fitView = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    const W = el.clientWidth;
    const H = el.clientHeight;
    const nodes = specRef.current.nodes;
    if (!nodes.length) {
      animateViewport({ x: Math.round(W / 2 - NODE_W / 2), y: Math.round(H / 3), zoom: 1 });
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      const p = pos(n);
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + NODE_W + 56);
      maxY = Math.max(maxY, p.y + (sizesRef.current.get(n.key) ?? NODE_H_EST));
    }
    const bw = maxX - minX;
    const bh = maxY - minY;
    const zoom = clamp(Math.min((W - 96) / bw, (H - 96) / bh), MIN_ZOOM, 1.15);
    animateViewport({ zoom, x: (W - bw * zoom) / 2 - minX * zoom, y: (H - bh * zoom) / 2 - minY * zoom });
  }, [animateViewport]);
  const fitRef = useRef(fitView);
  fitRef.current = fitView;

  const zoomAt = useCallback((factor: number, sx?: number, sy?: number, animate = false) => {
    const el = canvasRef.current;
    const vp = viewportRef.current;
    const cx = sx ?? (el ? el.clientWidth / 2 : 400);
    const cy = sy ?? (el ? el.clientHeight / 2 : 300);
    const zoom = clamp(vp.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    const wx = (cx - vp.x) / vp.zoom;
    const wy = (cy - vp.y) / vp.zoom;
    const next = { zoom, x: cx - wx * zoom, y: cy - wy * zoom };
    if (animate) animateViewport(next);
    else setViewport(next);
  }, [animateViewport]);

  // Fit when a different workflow (or a fresh template) is loaded.
  const keySig = spec.nodes.map((n) => n.key).join('|');
  const prevKeysRef = useRef<{ id: string | null; keys: Set<string> } | null>(null);
  useLayoutEffect(() => {
    const prev = prevKeysRef.current;
    const keys = new Set(spec.nodes.map((n) => n.key));
    const changedWorkflow = !prev || prev.id !== workflowId;
    const replaced = prev && keys.size > 0 && prev.keys.size > 0 && ![...keys].some((k) => prev.keys.has(k));
    const firstFill = prev && prev.keys.size === 0 && keys.size > 1;
    prevKeysRef.current = { id: workflowId, keys };
    if (changedWorkflow || replaced || firstFill) {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => fitRef.current()));
      if (changedWorkflow || replaced) {
        setSelectedKey(spec.nodes.length > 0 ? spec.nodes[spec.nodes.length - 1].key : null);
        setSelectedEdge(null);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowId, keySig]);

  // Drop selection when the selected node disappears.
  useEffect(() => {
    if (selectedKey && !spec.nodes.some((n) => n.key === selectedKey)) setSelectedKey(null);
  }, [spec.nodes, selectedKey]);

  // Track canvas size.
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setCanvasSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setCanvasSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // Wheel zoom anchored at cursor (native listener so we can preventDefault).
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-no-canvas-wheel]')) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      if (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.2) {
        const vp = viewportRef.current;
        setViewport({ ...vp, x: vp.x - e.deltaX, y: vp.y - e.deltaY });
        return;
      }
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0015)), sx, sy);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  // ------------------------------------------------------------------ pointer interactions
  const toWorld = useCallback((clientX: number, clientY: number) => {
    const el = canvasRef.current;
    const vp = viewportRef.current;
    const rect = el?.getBoundingClientRect();
    const sx = clientX - (rect?.left ?? 0);
    const sy = clientY - (rect?.top ?? 0);
    return { x: (sx - vp.x) / vp.zoom, y: (sy - vp.y) / vp.zoom };
  }, []);

  const centerOnMinimap = useRef<(clientX: number, clientY: number) => void>(() => {});

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const it = interactionRef.current;
      if (!it) return;
      if (it.kind === 'pan') {
        const dx = e.clientX - it.sx;
        const dy = e.clientY - it.sy;
        if (Math.abs(dx) + Math.abs(dy) > 3) it.moved = true;
        setViewport((vp) => ({ ...vp, x: it.ox + dx, y: it.oy + dy }));
      } else if (it.kind === 'node') {
        const z = viewportRef.current.zoom;
        const dx = (e.clientX - it.sx) / z;
        const dy = (e.clientY - it.sy) / z;
        if (!it.moved && Math.abs(dx) + Math.abs(dy) < 3 / z) return;
        it.moved = true;
        setDrag({ key: it.key, x: snap(it.ox + dx), y: snap(it.oy + dy) });
      } else if (it.kind === 'wire') {
        const w = toWorld(e.clientX, e.clientY);
        const hit = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        const tk = hit?.closest<HTMLElement>('[data-node-key]')?.dataset.nodeKey ?? null;
        setWire((prev) => (prev ? { ...prev, x: w.x, y: w.y, target: tk && tk !== it.from ? tk : null } : prev));
      } else if (it.kind === 'minimap') {
        centerOnMinimap.current(e.clientX, e.clientY);
      } else if (it.kind === 'inspector') {
        const dx = it.sx - e.clientX;
        setInspectorWidth(clamp(it.sw + dx, INSPECTOR_MIN, INSPECTOR_MAX));
      }
    };
    const onUp = (e: PointerEvent) => {
      const it = interactionRef.current;
      interactionRef.current = null;
      if (!it) return;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      if (it.kind === 'pan') {
        setPanning(false);
        if (!it.moved) {
          setSelectedKey(null);
          setSelectedEdge(null);
        }
      } else if (it.kind === 'node') {
        if (it.moved) {
          const z = viewportRef.current.zoom;
          const x = snap(it.ox + (e.clientX - it.sx) / z);
          const y = snap(it.oy + (e.clientY - it.sy) / z);
          const cur = specRef.current;
          commit(
            cur.nodes.map((n) => (n.key === it.key ? { ...n, position: { x, y } } : n)),
            cur.edges,
          );
        }
        setDrag(null);
      } else if (it.kind === 'wire') {
        const hit = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        const tk = hit?.closest<HTMLElement>('[data-node-key]')?.dataset.nodeKey;
        if (tk && tk !== it.from) connect(it.from, tk, it.handle);
        setWire(null);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [commit, connect, toWorld]);

  const startPan = (e: ReactPointerEvent) => {
    const vp = viewportRef.current;
    interactionRef.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, ox: vp.x, oy: vp.y, moved: false };
    setPanning(true);
    document.body.style.userSelect = 'none';
  };

  const onCanvasPointerDownCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button === 1 || (e.button === 0 && spaceRef.current)) {
      e.preventDefault();
      e.stopPropagation();
      startPan(e);
    }
  };

  const onCanvasPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    if (t.closest('[data-node-key]') || t.closest('[data-canvas-ui]') || t.closest('[data-edge]')) return;
    startPan(e);
  };

  const onNodePointerDown = (e: ReactPointerEvent<HTMLDivElement>, node: WorkflowNodeSpec) => {
    if (e.button !== 0 || spaceRef.current) return;
    const t = e.target as HTMLElement;
    if (t.closest('button, input, textarea, select, a, [data-port]')) return;
    e.stopPropagation();
    const p = pos(node);
    interactionRef.current = { kind: 'node', key: node.key, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y, moved: false };
    document.body.style.userSelect = 'none';
    setSelectedKey(node.key);
    setSelectedEdge(null);
  };

  const onPortPointerDown = (e: ReactPointerEvent, from: string, handle: 'true' | 'false' | null) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const w = toWorld(e.clientX, e.clientY);
    interactionRef.current = { kind: 'wire', from, handle };
    setWire({ from, handle, x: w.x, y: w.y, target: null });
    document.body.style.cursor = 'crosshair';
    document.body.style.userSelect = 'none';
  };

  const onInspectorResizeStart = (e: ReactPointerEvent) => {
    e.preventDefault();
    interactionRef.current = { kind: 'inspector', sx: e.clientX, sw: inspectorWidthRef.current };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  // ------------------------------------------------------------------ palette DnD
  const onCanvasDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    if (Array.from(e.dataTransfer.types).includes(STEP_MIME)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!dropActive) setDropActive(true);
    }
  };
  const onCanvasDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    setDropActive(false);
    const type = e.dataTransfer.getData(STEP_MIME);
    if (!type) return;
    e.preventDefault();
    const w = toWorld(e.clientX, e.clientY);
    addStep(type, { x: w.x - NODE_W / 2, y: w.y - PORT_Y });
  };

  // ------------------------------------------------------------------ keyboard
  const handlersRef = useRef({ deleteNode, duplicateNode, removeEdge, onSave, fitView });
  handlersRef.current = { deleteNode, duplicateNode, removeEdge, onSave, fitView };
  const selectedEdgeRef = useRef(selectedEdge);
  selectedEdgeRef.current = selectedEdge;
  const modalOpenRef = useRef(false);
  modalOpenRef.current = jsonOpen || goalOpen || execMenuOpen;
  const fullscreenRef = useRef(isFullscreen);
  fullscreenRef.current = isFullscreen;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const h = handlersRef.current;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void h.onSave(false);
        return;
      }
      if (e.key === 'Escape') {
        if (modalOpenRef.current) {
          setJsonOpen(false);
          setGoalOpen(false);
          setExecMenuOpen(false);
          return;
        }
        if (interactionRef.current?.kind === 'wire') {
          interactionRef.current = null;
          setWire(null);
          return;
        }
        if (selectedKeyRef.current || selectedEdgeRef.current) {
          setSelectedKey(null);
          setSelectedEdge(null);
          return;
        }
        if (fullscreenRef.current) setIsFullscreen(false);
        return;
      }
      if (isTypingTarget(e.target) || modalOpenRef.current) return;
      if (e.code === 'Space' && !spaceRef.current) {
        spaceRef.current = true;
        setSpaceHeld(true);
        e.preventDefault();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedEdgeRef.current) {
          e.preventDefault();
          h.removeEdge(selectedEdgeRef.current);
        } else if (selectedKeyRef.current) {
          e.preventDefault();
          h.deleteNode(selectedKeyRef.current);
        }
        return;
      }
      if (mod && e.key.toLowerCase() === 'd' && selectedKeyRef.current) {
        e.preventDefault();
        h.duplicateNode(selectedKeyRef.current);
        return;
      }
      if (!mod && (e.key === 'f' || e.key === 'F')) {
        h.fitView();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        spaceRef.current = false;
        setSpaceHeld(false);
      }
    };
    const onBlur = () => {
      spaceRef.current = false;
      setSpaceHeld(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  // Refit after fullscreen toggles / panel changes.
  useEffect(() => {
    const t = window.setTimeout(() => {
      const el = canvasRef.current;
      if (el) setCanvasSize({ w: el.clientWidth, h: el.clientHeight });
    }, 60);
    return () => window.clearTimeout(t);
  }, [isFullscreen, paletteOpen, inspectorOpen]);

  // ------------------------------------------------------------------ derived render data
  const nodesRender = useMemo(
    () => spec.nodes.map((n) => (drag && drag.key === n.key ? { ...n, position: { x: drag.x, y: drag.y } } : n)),
    [spec.nodes, drag],
  );
  const nodeByKey = useMemo(() => new Map(nodesRender.map((n) => [n.key, n])), [nodesRender]);
  const selectedNode = selectedKey ? spec.nodes.find((n) => n.key === selectedKey) ?? null : null;

  const portPos = (n: WorkflowNodeSpec, side: 'in' | 'out', handle: 'true' | 'false' | null = null) => {
    const p = pos(n);
    if (side === 'in') return { x: p.x, y: p.y + PORT_Y };
    const y = handle === 'false' ? FALSE_PORT_Y : PORT_Y;
    return { x: p.x + NODE_W, y: p.y + y };
  };

  const edgesRender = spec.edges
    .map((e) => {
      const a = nodeByKey.get(e.from);
      const b = nodeByKey.get(e.to);
      if (!a || !b) return null;
      const handle = a.node_type === 'condition_router' ? edgeHandle(e) ?? 'true' : null;
      const s = portPos(a, 'out', handle);
      const t = portPos(b, 'in');
      return { e, id: edgeId(e), handle, s, t, d: bezier(s.x, s.y, t.x, t.y) };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  const doneCount = activeRunDetail && runRelevant ? activeRunDetail.nodes.filter((n) => ['completed', 'skipped', 'failed'].includes(n.status)).length : 0;
  const totalCount = activeRunDetail && runRelevant ? activeRunDetail.nodes.length : 0;

  // Minimap geometry
  const minimap = useMemo(() => {
    const vp = viewport;
    const vx0 = -vp.x / vp.zoom;
    const vy0 = -vp.y / vp.zoom;
    const vw = canvasSize.w / vp.zoom;
    const vh = canvasSize.h / vp.zoom;
    let minX = vx0;
    let minY = vy0;
    let maxX = vx0 + vw;
    let maxY = vy0 + vh;
    for (const n of nodesRender) {
      const p = pos(n);
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + NODE_W);
      maxY = Math.max(maxY, p.y + NODE_H_EST);
    }
    const pad = 60;
    minX -= pad;
    minY -= pad;
    maxX += pad;
    maxY += pad;
    const scale = Math.min(MM_W / (maxX - minX), MM_H / (maxY - minY));
    const ox = (MM_W - (maxX - minX) * scale) / 2;
    const oy = (MM_H - (maxY - minY) * scale) / 2;
    return { minX, minY, scale, ox, oy, vx0, vy0, vw, vh };
  }, [viewport, canvasSize, nodesRender]);

  const minimapRef = useRef<HTMLDivElement | null>(null);
  centerOnMinimap.current = (clientX: number, clientY: number) => {
    const el = minimapRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const mx = clientX - r.left;
    const my = clientY - r.top;
    const wx = (mx - minimap.ox) / minimap.scale + minimap.minX;
    const wy = (my - minimap.oy) / minimap.scale + minimap.minY;
    const vp = viewportRef.current;
    setViewport({ zoom: vp.zoom, x: canvasSize.w / 2 - wx * vp.zoom, y: canvasSize.h / 2 - wy * vp.zoom });
  };

  // ------------------------------------------------------------------ JSON modal
  const openJson = () => {
    const payload = {
      name,
      description,
      category,
      default_provider_id: defaultProviderId || null,
      default_model: defaultModel,
      default_agent_cli: defaultAgentCli,
      graph_spec: { ...specRef.current },
    };
    setJsonText(JSON.stringify(payload, null, 2));
    setJsonError(null);
    setJsonOpen(true);
  };
  const applyJson = () => {
    try {
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      const gs = (parsed.graph_spec ?? parsed) as WorkflowGraphSpec;
      if (!gs || !Array.isArray(gs.nodes)) throw new Error('Expected { nodes: [...], edges: [...] } or { graph_spec: {...} }');
      const norm = normalizeGraphSpec({ nodes: gs.nodes, edges: Array.isArray(gs.edges) ? gs.edges : [], ...(gs.viewport ? { viewport: gs.viewport } : {}) });
      const metaPatch: Parameters<typeof onChangeMeta>[0] = {};
      if (typeof parsed.name === 'string' && parsed.graph_spec) metaPatch.name = parsed.name;
      if (typeof parsed.description === 'string' && parsed.graph_spec) metaPatch.description = parsed.description;
      if (typeof parsed.category === 'string' && parsed.graph_spec) metaPatch.category = parsed.category;
      if (typeof parsed.default_model === 'string') metaPatch.defaultModel = parsed.default_model;
      if (typeof parsed.default_agent_cli === 'string') metaPatch.defaultAgentCli = parsed.default_agent_cli;
      if (parsed.default_provider_id === null || typeof parsed.default_provider_id === 'string') metaPatch.defaultProviderId = (parsed.default_provider_id as string | null) || '';
      if (Object.keys(metaPatch).length) onChangeMeta(metaPatch);
      specRef.current = norm;
      onChangeGraphSpec(norm);
      setJsonOpen(false);
      onNotify('success', `Imported ${norm.nodes.length} steps and ${norm.edges.length} wires.`);
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => fitRef.current()));
    } catch (err) {
      setJsonError(err instanceof Error ? err.message : String(err));
    }
  };
  const downloadJson = () => {
    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(name || 'workflow').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workflow'}.workflow.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // ------------------------------------------------------------------ executor menu
  const defaultLabel = describeWorkflowDefault(defaults, catalog);
  const setDefaultExecutor = (patch: { defaultProviderId?: string; defaultModel?: string; defaultAgentCli?: string }) => {
    onChangeMeta({ defaultProviderId: '', defaultModel: '', defaultAgentCli: '', ...patch });
    setExecMenuOpen(false);
  };
  const DefaultIcon = defaultAgentCli ? SquareTerminal : defaultProviderId ? Cloud : defaultModel ? HardDrive : Sparkles;

  // ------------------------------------------------------------------ palette data
  const paletteGroups = useMemo(() => {
    const q = paletteSearch.trim().toLowerCase();
    const defs = Object.values(STEP_TYPE_CATALOG) as StepTypeDefinition[];
    return STEP_CATEGORIES.map((cat) => ({
      cat,
      items: defs.filter(
        (d) =>
          d.category === cat.id &&
          (!q || d.label.toLowerCase().includes(q) || d.description.toLowerCase().includes(q) || d.type.includes(q)),
      ),
    }));
  }, [paletteSearch]);

  const runId = runRelevant ? activeRunDetail?.run.id : undefined;

  // ==========================================================================
  // Render
  // ==========================================================================
  const rootClass = isFullscreen
    ? 'fixed inset-0 z-50 h-screen w-screen flex flex-col overflow-hidden bg-[var(--bg-canvas)]'
    : 'h-full w-full flex flex-col overflow-hidden min-h-0 min-w-0 bg-[var(--bg-canvas)]';

  const dotSize = 22 * viewport.zoom;

  return (
    <div className={rootClass}>
      <style>{`
        @keyframes wfc-dash { to { stroke-dashoffset: -20; } }
        @keyframes wfc-glow { 0%,100% { box-shadow: 0 0 0 1px var(--accent), 0 0 0 4px var(--accent-soft); } 50% { box-shadow: 0 0 0 1px var(--accent), 0 0 0 9px var(--accent-soft); } }
        .wfc-edge-flow { stroke-dasharray: 6 4; animation: wfc-dash 0.7s linear infinite; }
        .wfc-node-running { animation: wfc-glow 1.6s ease-in-out infinite; }
        .wfc-scroll-none::-webkit-scrollbar { display: none; }
      `}</style>

      {/* ================================================================ Toolbar */}
      <header className="relative z-30 shrink-0 flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 min-w-0">
        <button type="button" className={`${BTN_GHOST} shrink-0`} onClick={onBackToLibrary} title="Back to workflow library">
          <ArrowLeft className="h-4 w-4" />
          <span className="hidden lg:inline">Workflows</span>
        </button>
        <div className="h-6 w-px shrink-0 bg-[var(--border-subtle)]" />
        <span className="hidden sm:flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
          <Workflow className="h-4 w-4" />
        </span>

        {/* Left title & metadata cluster (inner wrapper clips overflow cleanly without clipping the Goal popover) */}
        <div className="relative flex min-w-0 flex-1 items-center">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <input
              value={name}
              onChange={(e) => onChangeMeta({ name: e.target.value })}
              placeholder="Untitled workflow"
              className="w-0 min-w-[72px] max-w-[260px] flex-1 truncate rounded-md bg-transparent px-1.5 py-1 text-sm font-semibold text-[var(--text-primary)] outline-none hover:bg-[var(--bg-subtle)] focus:bg-[var(--bg-subtle)] focus:ring-2 focus:ring-[var(--accent-soft)]"
              title="Workflow title"
            />
            <button
              type="button"
              onClick={() => setGoalOpen((v) => !v)}
              className="hidden xl:inline-flex max-w-[160px] 2xl:max-w-[200px] min-w-0 shrink items-center gap-1 rounded-md border border-dashed border-[var(--border-strong)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]"
              title={description || 'Describe the goal of this workflow'}
            >
              <Target className="h-3 w-3 shrink-0" />
              <span className="truncate">{description || 'Add goal…'}</span>
            </button>
            <button
              type="button"
              onClick={() => setGoalOpen((v) => !v)}
              className="inline-flex xl:hidden shrink-0 items-center justify-center rounded-md border border-dashed border-[var(--border-strong)] p-1 text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]"
              title={description || 'Edit workflow goal & details'}
            >
              <Target className="h-3.5 w-3.5" />
            </button>
            <select
              value={category || 'general'}
              onChange={(e) => onChangeMeta({ category: e.target.value })}
              className="hidden lg:block shrink-0 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)] outline-none"
              title="Category"
            >
              {[...new Set([...CATEGORY_OPTIONS, category || 'general'])].map((c) => (
                <option key={c} value={c}>
                  {formatCategoryLabel(c)}
                </option>
              ))}
            </select>
            {isDirty && (
              <span className="hidden md:inline-flex shrink-0 items-center gap-1 text-[10.5px] font-semibold text-amber-500" title="Unsaved changes">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                <span className="hidden xl:inline">Unsaved</span>
              </span>
            )}
          </div>
          {goalOpen && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setGoalOpen(false)} />
              <div className="absolute left-0 top-full z-50 mt-2 w-[min(420px,90vw)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 shadow-[var(--shadow-float)] space-y-2.5">
                <div className="text-xs font-semibold text-[var(--text-primary)]">Workflow goal & details</div>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-semibold text-[var(--text-secondary)]">Title</span>
                  <input className={FIELD_INPUT} value={name} onChange={(e) => onChangeMeta({ name: e.target.value })} />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-semibold text-[var(--text-secondary)]">Goal / description</span>
                  <textarea
                    className={`${FIELD_INPUT} resize-y`}
                    rows={4}
                    autoFocus
                    value={description}
                    onChange={(e) => onChangeMeta({ description: e.target.value })}
                    placeholder="What should this workflow accomplish? e.g. Every morning, triage email + Plaud meetings into an executive brief."
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-semibold text-[var(--text-secondary)]">Category</span>
                  <select className={FIELD_INPUT} value={category || 'general'} onChange={(e) => onChangeMeta({ category: e.target.value })}>
                    {[...new Set([...CATEGORY_OPTIONS, category || 'general'])].map((c) => (
                      <option key={c} value={c}>
                        {formatCategoryLabel(c)}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="flex justify-end">
                  <button type="button" className={BTN_PRIMARY} onClick={() => setGoalOpen(false)}>
                    <Check className="h-3.5 w-3.5" /> Done
                  </button>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Middle utility actions (scrollable if viewport is tight) */}
        <div className="flex min-w-0 shrink items-center gap-1 overflow-x-auto wfc-scroll-none">
          {/* Default executor */}
          <button
            type="button"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setExecAnchor({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right - 120) });
              setExecMenuOpen((v) => !v);
            }}
            className="inline-flex max-w-[165px] xl:max-w-[205px] shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)]"
            title="Workflow default executor (used by steps set to 'Workflow Default')"
          >
            <DefaultIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span className="hidden 2xl:inline text-[var(--text-muted)]">Default:</span>
            <span className="truncate">{defaultLabel}</span>
            <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
          </button>
          <div className="mx-0.5 h-6 w-px shrink-0 bg-[var(--border-subtle)]" />
          <button type="button" className={`${BTN_GHOST} shrink-0`} onClick={onOpenTemplateGallery} title="Browse template gallery">
            <LayoutTemplate className="h-4 w-4" />
            <span className="hidden min-[1680px]:inline">Templates</span>
          </button>
          <button type="button" className={`${BTN_GHOST} shrink-0`} onClick={onOpenProvidersDrawer} title="Models, CLIs & database connections">
            <Server className="h-4 w-4" />
            <span className="hidden min-[1680px]:inline">Models & DBs</span>
          </button>
          <button type="button" className={`${BTN_GHOST} shrink-0`} onClick={autoLayout} title="Auto-layout graph">
            <LayoutGrid className="h-4 w-4" />
            <span className="hidden min-[1820px]:inline">Auto-Layout</span>
          </button>
          <button type="button" className={`${BTN_GHOST} shrink-0`} onClick={openJson} title="Import / export JSON">
            <FileJson className="h-4 w-4" />
            <span className="hidden min-[1820px]:inline">JSON</span>
          </button>
          <button type="button" className={`${BTN_GHOST} shrink-0`} onClick={onOpenSchedule} title="Schedule this workflow">
            <CalendarClock className="h-4 w-4" />
            <span className="hidden min-[1820px]:inline">Schedule</span>
          </button>
        </div>

        {/* Right pinned primary actions (never clipped) */}
        <div className="flex shrink-0 items-center gap-1">
          <div className="mx-0.5 h-6 w-px shrink-0 bg-[var(--border-subtle)]" />
          <button type="button" className={`${BTN_SECONDARY} shrink-0`} onClick={() => void onSave(false)} disabled={saving} title="Save (Ctrl+S)">
            {saving ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            <span className="hidden md:inline">{saving ? 'Saving…' : 'Save'}</span>
          </button>
          <button type="button" className={`${BTN_GHOST} shrink-0`} onClick={() => void onSave(true)} disabled={saving} title="Save as a copy">
            <CopyPlus className="h-4 w-4" />
            <span className="hidden min-[1960px]:inline">Save Copy</span>
          </button>
          <button type="button" className={`${BTN_GHOST} shrink-0`} onClick={onSaveAsTemplate} title="Save as reusable template">
            <BookmarkPlus className="h-4 w-4" />
            <span className="hidden min-[1960px]:inline">Save as Template</span>
          </button>
          <button
            type="button"
            className={`${BTN_GHOST} shrink-0`}
            onClick={() => setIsFullscreen((v) => !v)}
            title={isFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen canvas'}
          >
            {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
          </button>
          {runActive && runId ? (
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--danger)] hover:brightness-95"
              onClick={() => void onCancelRun(runId)}
              title="Stop the running workflow"
            >
              <Square className="h-3.5 w-3.5 fill-current" /> Stop Run
            </button>
          ) : (
            <button
              type="button"
              className={`${BTN_PRIMARY} shrink-0`}
              onClick={() => void onRunWorkflow()}
              disabled={running || spec.nodes.length === 0}
              title="Run workflow"
            >
              {running ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5 fill-current" />}
              <span>Run Workflow</span>
            </button>
          )}
        </div>
      </header>

      {/* Executor dropdown (rendered outside the scroll container so it isn't clipped) */}
      {execMenuOpen && (
        <>
          <div className="fixed inset-0 z-[60]" onClick={() => setExecMenuOpen(false)} />
          <div
            className="fixed z-[61] w-[340px] max-h-[70vh] overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 shadow-[var(--shadow-float)]"
            style={{ top: execAnchor.top, right: execAnchor.right }}
          >
            <div className="px-2 pb-1.5 pt-1 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">Workflow default executor</div>
            <ExecOption active={!defaultProviderId && !defaultModel && !defaultAgentCli} icon={Sparkles} label="Auto (server default)" sub="Configured provider → env keys → local Ollama → claude CLI" onClick={() => setDefaultExecutor({})} />
            <ExecGroup title="Local models">
              {catalog.localServers.filter((s) => s.reachable && s.models.length > 0).length === 0 && (
                <div className="px-2 py-1 text-[11px] text-[var(--text-muted)]">No reachable local model servers detected.</div>
              )}
              {catalog.localServers
                .filter((s) => s.reachable)
                .flatMap((s) =>
                  s.models.slice(0, 12).map((m) => (
                    <ExecOption
                      key={`${s.kind}-${m}`}
                      active={!defaultProviderId && !defaultAgentCli && defaultModel === m}
                      icon={HardDrive}
                      label={`${s.label} · ${m}`}
                      sub={s.baseUrl}
                      onClick={() => setDefaultExecutor({ defaultModel: m })}
                    />
                  )),
                )}
            </ExecGroup>
            <ExecGroup title="Installed agent CLIs">
              {catalog.clis
                .filter((c) => c.installed && c.name !== 'custom')
                .map((c) => (
                  <ExecOption
                    key={c.name}
                    active={defaultAgentCli === c.name}
                    icon={SquareTerminal}
                    label={`${cliLabel(c.name)} CLI`}
                    sub={c.path || c.version || 'installed'}
                    onClick={() => setDefaultExecutor({ defaultAgentCli: c.name })}
                  />
                ))}
              {catalog.clis.filter((c) => c.installed && c.name !== 'custom').length === 0 && (
                <div className="px-2 py-1 text-[11px] text-[var(--text-muted)]">No agent CLIs detected on the server PATH.</div>
              )}
            </ExecGroup>
            <ExecGroup title="Cloud providers">
              {catalog.providers
                .filter((p) => p.enabled)
                .flatMap((p) =>
                  (p.models.length ? p.models.slice(0, 8) : ['']).map((m) => (
                    <ExecOption
                      key={`${p.id}-${m}`}
                      active={defaultProviderId === p.id && (defaultModel || '') === m}
                      icon={Cloud}
                      label={`${p.name}${m ? ` · ${m}` : ''}`}
                      sub={kindLabel(p.kind)}
                      onClick={() => setDefaultExecutor({ defaultProviderId: p.id, defaultModel: m })}
                    />
                  )),
                )}
              {catalog.envProviders
                .filter((e) => e.configured)
                .map((e) => (
                  <ExecOption
                    key={`env-${e.kind}`}
                    active={!defaultProviderId && !defaultAgentCli && !!defaultModel && defaultModel === e.defaultModel}
                    icon={Cloud}
                    label={`${e.label}${e.defaultModel ? ` · ${e.defaultModel}` : ''}`}
                    sub={`via ${e.envVar || 'server env'}`}
                    onClick={() => setDefaultExecutor({ defaultModel: e.defaultModel })}
                  />
                ))}
              {catalog.providers.filter((p) => p.enabled).length === 0 && catalog.envProviders.filter((e) => e.configured).length === 0 && (
                <div className="px-2 py-1 text-[11px] text-[var(--text-muted)]">No cloud providers configured yet.</div>
              )}
            </ExecGroup>
            <div className="mt-1 border-t border-[var(--border-subtle)] pt-1.5">
              <button
                type="button"
                className={`${BTN_GHOST} w-full !justify-start`}
                onClick={() => {
                  setExecMenuOpen(false);
                  onOpenProvidersDrawer();
                }}
              >
                <Settings2 className="h-3.5 w-3.5" /> Manage providers, CLIs & databases…
              </button>
            </div>
          </div>
        </>
      )}

      {/* ================================================================ Workspace */}
      <div className="flex-1 min-h-0 min-w-0 flex relative overflow-hidden">
        {/* ---------------------------------------------------------- Palette */}
        {paletteOpen ? (
          <aside className="w-[260px] shrink-0 flex flex-col min-h-0 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <div className="flex items-center gap-2 px-3 pt-3 pb-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)] flex-1">Step Palette</span>
              <button type="button" className={`${BTN_GHOST} !p-1`} onClick={() => setPaletteOpen(false)} title="Collapse palette">
                <PanelLeftClose className="h-4 w-4" />
              </button>
            </div>
            <div className="px-3 pb-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  value={paletteSearch}
                  onChange={(e) => setPaletteSearch(e.target.value)}
                  placeholder="Search steps…"
                  className={`${FIELD_INPUT} !pl-7`}
                />
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
              {paletteGroups.map(({ cat, items }) => {
                const collapsed = collapsedGroups[cat.id] && !paletteSearch;
                if (items.length === 0 && paletteSearch) return null;
                return (
                  <div key={cat.id} className="mb-1.5">
                    <button
                      type="button"
                      className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left hover:bg-[var(--bg-subtle)]"
                      onClick={() => setCollapsedGroups((g) => ({ ...g, [cat.id]: !g[cat.id] }))}
                      title={cat.description}
                    >
                      {collapsed ? <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" /> : <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />}
                      <span className="flex-1 text-[11.5px] font-semibold text-[var(--text-primary)]">{cat.label}</span>
                      <span className="text-[10px] text-[var(--text-muted)]">{items.length}</span>
                    </button>
                    {!collapsed && (
                      <div className="mt-0.5 space-y-1">
                        {items.map((d) => {
                          const Icon = resolveStepIcon(d.type, d.iconName);
                          const c = d.colorHex || '#6366f1';
                          return (
                            <div
                              key={d.type}
                              draggable
                              onDragStart={(e) => {
                                e.dataTransfer.setData(STEP_MIME, d.type);
                                e.dataTransfer.setData('text/plain', d.type);
                                e.dataTransfer.effectAllowed = 'copy';
                              }}
                              onDragEnd={() => setDropActive(false)}
                              className="group flex cursor-grab items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 transition-all hover:-translate-y-px hover:border-[var(--border-strong)] hover:shadow-[var(--shadow-card)] active:cursor-grabbing"
                              title={`${d.description}\n\nDrag onto the canvas, or click + to add${selectedNode ? ` after "${selectedNode.title}"` : ''}.`}
                            >
                              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md" style={{ backgroundColor: tint(c, 16), color: c }}>
                                <Icon className="h-3.5 w-3.5" />
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-xs font-semibold text-[var(--text-primary)]">{d.label}</span>
                                <span className="line-clamp-2 block text-[10.5px] leading-snug text-[var(--text-muted)]">{d.description}</span>
                              </span>
                              <button
                                type="button"
                                onClick={() => addStep(d.type)}
                                className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] text-[var(--text-muted)] opacity-70 transition-all hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)] group-hover:opacity-100"
                                title={selectedNode ? `Add & wire after "${selectedNode.title}"` : 'Add to canvas'}
                              >
                                <Plus className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="border-t border-[var(--border-subtle)] px-3 py-2 text-[10.5px] leading-snug text-[var(--text-muted)]">
              {selectedNode ? (
                <>
                  <span className="font-semibold text-[var(--text-secondary)]">+</span> adds after <span className="font-semibold text-[var(--accent)]">{selectedNode.title || selectedNode.key}</span> and wires it.
                </>
              ) : (
                'Drag a step onto the canvas, or click + to add it.'
              )}
            </div>
          </aside>
        ) : (
          <aside className="hidden sm:flex w-12 shrink-0 flex-col items-center gap-1 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] py-2">
            <button type="button" className={`${BTN_GHOST} !p-2`} onClick={() => setPaletteOpen(true)} title="Open step palette">
              <PanelLeftOpen className="h-4 w-4" />
            </button>
            <div className="my-1 h-px w-6 bg-[var(--border-subtle)]" />
            {(Object.values(STEP_TYPE_CATALOG) as StepTypeDefinition[]).map((d) => {
              const Icon = resolveStepIcon(d.type, d.iconName);
              const c = d.colorHex || '#6366f1';
              return (
                <button
                  key={d.type}
                  type="button"
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(STEP_MIME, d.type);
                    e.dataTransfer.effectAllowed = 'copy';
                  }}
                  onClick={() => addStep(d.type)}
                  className="flex h-7 w-7 items-center justify-center rounded-md transition-transform hover:scale-110"
                  style={{ backgroundColor: tint(c, 14), color: c }}
                  title={`Add ${d.label}`}
                >
                  <Icon className="h-3.5 w-3.5" />
                </button>
              );
            })}
          </aside>
        )}

        {/* ---------------------------------------------------------- Center column */}
        <div className="flex-1 min-w-0 min-h-0 flex flex-col">
          <div
            ref={canvasRef}
            className={`flex-1 min-h-0 min-w-0 relative overflow-hidden select-none ${panning ? 'cursor-grabbing' : spaceHeld ? 'cursor-grab' : 'cursor-default'}`}
            style={{
              backgroundColor: 'var(--bg-canvas)',
              backgroundImage: 'radial-gradient(circle at 1px 1px, var(--grid-dot) 1px, transparent 0)',
              backgroundSize: `${dotSize}px ${dotSize}px`,
              backgroundPosition: `${viewport.x}px ${viewport.y}px`,
              touchAction: 'none',
            }}
            onPointerDownCapture={onCanvasPointerDownCapture}
            onPointerDown={onCanvasPointerDown}
            onDragOver={onCanvasDragOver}
            onDragLeave={(e) => {
              if (e.currentTarget === e.target) setDropActive(false);
            }}
            onDrop={onCanvasDrop}
            onAuxClick={(e) => e.preventDefault()}
          >
            {/* World */}
            <div
              className="absolute left-0 top-0"
              style={{
                transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
                transformOrigin: '0 0',
                transition: smooth ? 'transform 300ms cubic-bezier(0.2, 0.8, 0.2, 1)' : undefined,
                width: 1,
                height: 1,
              }}
            >
              <svg className="absolute left-0 top-0 overflow-visible" width={1} height={1} style={{ pointerEvents: 'none' }}>
                <defs>
                  <filter id="wfc-glow" x="-50%" y="-50%" width="200%" height="200%">
                    <feGaussianBlur stdDeviation="3" result="b" />
                    <feMerge>
                      <feMergeNode in="b" />
                      <feMergeNode in="SourceGraphic" />
                    </feMerge>
                  </filter>
                </defs>
                {edgesRender.map(({ e, id, handle, d }) => {
                  const isSel = selectedEdge === id;
                  const isHover = hoverEdge === id;
                  const touchesSel = selectedKey === e.from || selectedKey === e.to;
                  const src = runNodes.get(e.from);
                  const dst = runNodes.get(e.to);
                  const flowing = dst?.status === 'running' || (src?.status === 'completed' && (dst?.status === 'pending' || dst?.status === 'ready') && runActive);
                  const done = src?.status === 'completed' && (dst?.status === 'completed' || dst?.status === 'running');
                  const skipped = dst?.status === 'skipped';
                  const base = handle === 'true' ? '#10b981' : handle === 'false' ? '#f43f5e' : isSel || touchesSel || flowing ? 'var(--accent)' : done ? '#10b981' : 'var(--border-strong)';
                  return (
                    <g key={id}>
                      <path
                        d={d}
                        fill="none"
                        stroke="transparent"
                        strokeWidth={16 / Math.max(viewport.zoom, 0.5)}
                        style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                        data-edge={id}
                        onPointerDown={(ev) => {
                          ev.stopPropagation();
                          setSelectedEdge(id);
                          setSelectedKey(null);
                        }}
                        onPointerEnter={() => setHoverEdge(id)}
                        onPointerLeave={() => setHoverEdge((h) => (h === id ? null : h))}
                      />
                      {(isSel || isHover) && <path d={d} fill="none" stroke={base} strokeOpacity={0.25} strokeWidth={8} />}
                      <path
                        d={d}
                        fill="none"
                        stroke={base}
                        strokeWidth={isSel ? 2.75 : touchesSel || flowing ? 2.25 : 1.75}
                        strokeOpacity={skipped ? 0.35 : 1}
                        strokeDasharray={skipped ? '4 5' : undefined}
                        className={flowing ? 'wfc-edge-flow' : undefined}
                        filter={isSel || flowing ? 'url(#wfc-glow)' : undefined}
                      />
                    </g>
                  );
                })}
                {wire && (() => {
                  const a = nodeByKey.get(wire.from);
                  if (!a) return null;
                  const s = portPos(a, 'out', wire.handle);
                  const tNode = wire.target ? nodeByKey.get(wire.target) : null;
                  const t = tNode ? portPos(tNode, 'in') : { x: wire.x, y: wire.y };
                  const col = wire.handle === 'true' ? '#10b981' : wire.handle === 'false' ? '#f43f5e' : 'var(--accent)';
                  return (
                    <g>
                      <path d={bezier(s.x, s.y, t.x, t.y)} fill="none" stroke={col} strokeOpacity={0.3} strokeWidth={8} />
                      <path d={bezier(s.x, s.y, t.x, t.y)} fill="none" stroke={col} strokeWidth={2.5} className="wfc-edge-flow" filter="url(#wfc-glow)" />
                      <circle cx={t.x} cy={t.y} r={5} fill={col} />
                    </g>
                  );
                })()}
              </svg>

              {/* Edge labels & disconnect buttons */}
              {edgesRender.map(({ id, handle, s, t }) => {
                const mx = (s.x + t.x) / 2;
                const my = (s.y + t.y) / 2;
                const show = selectedEdge === id || hoverEdge === id;
                return (
                  <div key={`lbl-${id}`}>
                    {handle && (
                      <span
                        className="pointer-events-none absolute rounded px-1 text-[9px] font-bold uppercase tracking-wide text-white"
                        style={{ left: s.x + 14, top: s.y - 15, backgroundColor: handle === 'true' ? '#10b981' : '#f43f5e' }}
                      >
                        {handle}
                      </span>
                    )}
                    {show && (
                      <button
                        type="button"
                        data-canvas-ui
                        onPointerDown={(ev) => ev.stopPropagation()}
                        onPointerEnter={() => setHoverEdge(id)}
                        onClick={() => removeEdge(id)}
                        className="absolute flex h-5 w-5 items-center justify-center rounded-full border border-[var(--danger-border)] bg-[var(--bg-surface)] text-[var(--danger)] shadow-[var(--shadow-card)] hover:bg-[var(--danger)] hover:text-white"
                        style={{ left: mx - 10, top: my - 10 }}
                        title="Disconnect"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                );
              })}

              {/* Nodes */}
              {nodesRender.map((node, idx) => {
                const p = pos(node);
                const meta = getStepTypeMeta(node.node_type);
                const color = stepColor(node.node_type);
                const isSel = selectedKey === node.key;
                const rn = runNodes.get(node.key);
                const tone = rn ? statusTone(rn.status) : null;
                const exec = describeNodeExecutor(node, catalog, defaults);
                const isRouter = node.node_type === 'condition_router';
                const isWireTarget = wire?.target === node.key;
                const preview = rn && tone === 'completed' ? primaryOutputText(rn.output_data) : '';
                const borderColor =
                  tone === 'running'
                    ? 'var(--accent)'
                    : tone === 'completed'
                      ? 'rgba(16,185,129,0.6)'
                      : tone === 'failed'
                        ? 'rgba(244,63,94,0.7)'
                        : isSel || isWireTarget
                          ? 'var(--accent)'
                          : 'var(--border-subtle)';
                return (
                  <div
                    key={node.key}
                    data-node-key={node.key}
                    ref={(el) => {
                      if (el) sizesRef.current.set(node.key, el.offsetHeight);
                    }}
                    onPointerDown={(e) => onNodePointerDown(e, node)}
                    onDoubleClick={() => {
                      setSelectedKey(node.key);
                      setInspectorOpen(true);
                    }}
                    className={`group absolute rounded-xl border bg-[var(--bg-surface)] transition-shadow ${tone === 'running' ? 'wfc-node-running' : ''} ${
                      drag?.key === node.key ? 'cursor-grabbing shadow-[var(--shadow-float)]' : 'cursor-grab'
                    } ${tone === 'skipped' ? 'opacity-60' : ''}`}
                    style={{
                      left: p.x,
                      top: p.y,
                      width: NODE_W,
                      borderColor,
                      boxShadow:
                        tone === 'running'
                          ? undefined
                          : isSel || isWireTarget
                            ? `0 0 0 3px var(--accent-soft), var(--shadow-float)`
                            : 'var(--shadow-card)',
                      zIndex: isSel || drag?.key === node.key ? 5 : 1,
                    }}
                  >
                    {/* color strip */}
                    <div className="absolute inset-x-0 top-0 h-[3px] rounded-t-xl" style={{ backgroundColor: color }} />
                    {/* Header */}
                    <div className="flex h-12 items-center gap-2 px-2.5 pt-[3px]">
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: tint(color, 16), color }}>
                        <StepTypeIcon nodeType={node.node_type} className="h-4 w-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[10px] font-bold uppercase tracking-wider" style={{ color }}>
                            {(meta?.shortLabel || meta?.label || node.node_type).replace(/\bcrews?\b/gi, 'Agent')}
                          </span>
                          <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 font-mono text-[9.5px] text-[var(--text-muted)]">#{idx + 1}</span>
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">{node.key}</div>
                      </div>
                      {rn ? (
                        <StatusBadge status={rn.status} />
                      ) : (
                        <div className={`flex items-center gap-0.5 transition-opacity ${isSel ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
                          <button
                            type="button"
                            onClick={() => duplicateNode(node.key)}
                            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                            title="Duplicate"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => deleteNode(node.key)}
                            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                            title="Delete"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                    {/* Body */}
                    <div className="px-3 pb-3 pr-4">
                      <div className="truncate text-[13px] font-semibold text-[var(--text-primary)]" title={node.title}>
                        {node.title || node.key}
                      </div>
                      {exec && (
                        <span
                          className="mt-1 inline-flex max-w-full items-center gap-1 rounded-full border px-1.5 py-[1px] text-[10px] font-semibold"
                          style={{ color: EXEC_TONE[exec.tone].fg, backgroundColor: EXEC_TONE[exec.tone].bg, borderColor: EXEC_TONE[exec.tone].border }}
                          title={exec.label}
                        >
                          {exec.tone === 'cli' ? <SquareTerminal className="h-2.5 w-2.5 shrink-0" /> : exec.tone === 'local' ? <HardDrive className="h-2.5 w-2.5 shrink-0" /> : exec.tone === 'provider' ? <Cloud className="h-2.5 w-2.5 shrink-0" /> : <Cpu className="h-2.5 w-2.5 shrink-0" />}
                          <span className="truncate">{exec.label}</span>
                        </span>
                      )}
                      <p className="mt-1.5 line-clamp-2 text-[11px] leading-snug text-[var(--text-secondary)]">{summarizeNodeCard(node)}</p>
                      {rn && (tone === 'completed' || tone === 'failed' || tone === 'running' || tone === 'skipped') && (
                        <div
                          className="mt-2 rounded-md border px-2 py-1.5"
                          style={{ borderColor: STATUS_STYLES[tone].border, backgroundColor: STATUS_STYLES[tone].bg }}
                        >
                          <div className="flex items-center justify-between gap-2 text-[10px] font-semibold" style={{ color: STATUS_STYLES[tone].fg }}>
                            <span>{tone === 'running' ? 'Executing…' : tone === 'skipped' ? 'Skipped' : tone === 'failed' ? 'Failed' : 'Completed'}</span>
                            <span className="font-mono">{formatDuration(runNodeDurationMs(rn))}</span>
                          </div>
                          {tone === 'completed' && preview && (
                            <p className="mt-0.5 line-clamp-2 break-words font-mono text-[10px] leading-snug text-[var(--text-secondary)]">{preview}</p>
                          )}
                          {tone === 'failed' && rn.error && <p className="mt-0.5 line-clamp-2 break-words text-[10px] leading-snug text-rose-500">{rn.error}</p>}
                        </div>
                      )}
                      {isRouter && <div style={{ height: Math.max(0, FALSE_PORT_Y - 40) }} className="pointer-events-none" />}
                    </div>

                    {/* Input port */}
                    <div
                      data-port="in"
                      className="absolute flex h-4 w-4 items-center justify-center rounded-full border-2 bg-[var(--bg-surface)] transition-transform hover:scale-125"
                      style={{ left: -8, top: PORT_Y - 8, borderColor: isWireTarget ? 'var(--accent)' : 'var(--border-strong)' }}
                      title="Input"
                    >
                      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: isWireTarget ? 'var(--accent)' : 'var(--text-muted)' }} />
                    </div>
                    {/* Output port(s) */}
                    {isRouter ? (
                      <>
                        {(['true', 'false'] as const).map((h) => (
                          <div key={h} className="absolute flex items-center" style={{ left: NODE_W - 8, top: (h === 'true' ? PORT_Y : FALSE_PORT_Y) - 8 }}>
                            <div
                              data-port="out"
                              onPointerDown={(e) => onPortPointerDown(e, node.key, h)}
                              className="h-4 w-4 cursor-crosshair rounded-full border-2 border-white shadow transition-transform hover:scale-125"
                              style={{ backgroundColor: h === 'true' ? '#10b981' : '#f43f5e' }}
                              title={`${h === 'true' ? 'True' : 'False'} branch — drag to connect`}
                            />
                            <span
                              className="pointer-events-none ml-1 rounded px-1 text-[9px] font-bold uppercase tracking-wide"
                              style={{ color: h === 'true' ? '#10b981' : '#f43f5e', backgroundColor: h === 'true' ? 'rgba(16,185,129,0.12)' : 'rgba(244,63,94,0.12)' }}
                            >
                              {h}
                            </span>
                          </div>
                        ))}
                      </>
                    ) : (
                      <div
                        data-port="out"
                        onPointerDown={(e) => onPortPointerDown(e, node.key, null)}
                        className="absolute h-4 w-4 cursor-crosshair rounded-full border-2 border-[var(--bg-surface)] shadow transition-transform hover:scale-125"
                        style={{ left: NODE_W - 8, top: PORT_Y - 8, backgroundColor: color }}
                        title="Output — drag to connect"
                      />
                    )}
                  </div>
                );
              })}
            </div>

            {/* Empty state */}
            {spec.nodes.length === 0 && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
                <div className="pointer-events-auto max-w-md rounded-2xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)]/90 p-6 text-center shadow-[var(--shadow-card)] backdrop-blur" data-canvas-ui>
                  <Sparkles className="mx-auto h-7 w-7 text-[var(--accent)]" />
                  <h3 className="mt-2 text-sm font-semibold text-[var(--text-primary)]">Build your first workflow</h3>
                  <p className="mt-1 text-xs text-[var(--text-muted)]">Drag steps from the palette, click + to add them, or start from a battle-tested template.</p>
                  <div className="mt-4 flex flex-wrap justify-center gap-2">
                    <button type="button" className={BTN_PRIMARY} onClick={onOpenTemplateGallery}>
                      <LayoutTemplate className="h-3.5 w-3.5" /> Browse templates
                    </button>
                    <button type="button" className={BTN_SECONDARY} onClick={() => addStep('crew_agent')}>
                      <Plus className="h-3.5 w-3.5" /> Add AI Agent
                    </button>
                  </div>
                </div>
              </div>
            )}

            {dropActive && (
              <div className="pointer-events-none absolute inset-2 rounded-xl border-2 border-dashed border-[var(--accent)] bg-[var(--accent-soft)]/40" />
            )}

            {/* Run progress chip */}
            {runRelevant && activeRunDetail && totalCount > 0 && (
              <div data-canvas-ui className="absolute left-1/2 top-3 -translate-x-1/2 flex items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-3 py-1.5 shadow-[var(--shadow-card)] backdrop-blur">
                <StatusBadge status={activeRunDetail.run.status} />
                <div className="h-1.5 w-28 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                  <div
                    className="h-full rounded-full transition-all duration-500"
                    style={{ width: `${(doneCount / totalCount) * 100}%`, backgroundColor: activeRunDetail.run.status === 'failed' ? '#f43f5e' : runActive ? 'var(--accent)' : '#10b981' }}
                  />
                </div>
                <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                  {doneCount}/{totalCount}
                </span>
              </div>
            )}

            {/* Floating controls (bottom-left) */}
            <div data-canvas-ui className="absolute bottom-3 left-3 flex items-center gap-0.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-1 shadow-[var(--shadow-card)] backdrop-blur">
              <button type="button" className={`${BTN_GHOST} !p-1.5`} onClick={() => zoomAt(1 / 1.2, undefined, undefined, true)} title="Zoom out">
                <ZoomOut className="h-4 w-4" />
              </button>
              <button
                type="button"
                className={`${BTN_GHOST} !px-1.5 !py-1 min-w-[48px] font-mono text-[11px]`}
                onClick={() => {
                  const el = canvasRef.current;
                  const vp = viewportRef.current;
                  const cx = (el?.clientWidth ?? 800) / 2;
                  const cy = (el?.clientHeight ?? 600) / 2;
                  const wx = (cx - vp.x) / vp.zoom;
                  const wy = (cy - vp.y) / vp.zoom;
                  animateViewport({ zoom: 1, x: cx - wx, y: cy - wy });
                }}
                title="Reset to 100%"
              >
                {Math.round(viewport.zoom * 100)}%
              </button>
              <button type="button" className={`${BTN_GHOST} !p-1.5`} onClick={() => zoomAt(1.2, undefined, undefined, true)} title="Zoom in">
                <ZoomIn className="h-4 w-4" />
              </button>
              <div className="mx-0.5 h-5 w-px bg-[var(--border-subtle)]" />
              <button type="button" className={`${BTN_GHOST} !p-1.5`} onClick={fitView} title="Fit to screen (F)">
                <Maximize2 className="h-4 w-4" />
              </button>
              <button type="button" className={`${BTN_GHOST} !p-1.5`} onClick={autoLayout} title="Auto-layout">
                <LayoutGrid className="h-4 w-4" />
              </button>
              <button
                type="button"
                className={`${BTN_GHOST} !p-1.5 ${showMinimap ? '!text-[var(--accent)]' : ''}`}
                onClick={() => setShowMinimap((v) => !v)}
                title="Toggle minimap"
              >
                <MapIcon className="h-4 w-4" />
              </button>
            </div>

            {/* Minimap (bottom-right) */}
            {showMinimap && spec.nodes.length > 0 && (
              <div
                ref={minimapRef}
                data-canvas-ui
                data-no-canvas-wheel
                className="absolute bottom-3 right-3 cursor-pointer overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 shadow-[var(--shadow-card)] backdrop-blur"
                style={{ width: MM_W, height: MM_H }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  interactionRef.current = { kind: 'minimap' };
                  centerOnMinimap.current(e.clientX, e.clientY);
                }}
                title="Click or drag to navigate"
              >
                <svg width={MM_W} height={MM_H}>
                  {edgesRender.map(({ id, s, t }) => {
                    const mx = (x: number) => (x - minimap.minX) * minimap.scale + minimap.ox;
                    const my = (y: number) => (y - minimap.minY) * minimap.scale + minimap.oy;
                    return <line key={id} x1={mx(s.x)} y1={my(s.y)} x2={mx(t.x)} y2={my(t.y)} stroke="var(--border-strong)" strokeWidth={1} />;
                  })}
                  {nodesRender.map((n) => {
                    const p = pos(n);
                    const rn = runNodes.get(n.key);
                    const fill = rn ? STATUS_STYLES[statusTone(rn.status)].fg : stepColor(n.node_type);
                    return (
                      <rect
                        key={n.key}
                        x={(p.x - minimap.minX) * minimap.scale + minimap.ox}
                        y={(p.y - minimap.minY) * minimap.scale + minimap.oy}
                        width={Math.max(4, NODE_W * minimap.scale)}
                        height={Math.max(3, nodeHeight(n.key) * minimap.scale)}
                        rx={2}
                        fill={fill}
                        fillOpacity={selectedKey === n.key ? 0.95 : 0.6}
                      />
                    );
                  })}
                  <rect
                    x={(minimap.vx0 - minimap.minX) * minimap.scale + minimap.ox}
                    y={(minimap.vy0 - minimap.minY) * minimap.scale + minimap.oy}
                    width={minimap.vw * minimap.scale}
                    height={minimap.vh * minimap.scale}
                    fill="var(--accent)"
                    fillOpacity={0.08}
                    stroke="var(--accent)"
                    strokeWidth={1.25}
                    rx={3}
                  />
                </svg>
              </div>
            )}

            {/* Inspector reopen tab */}
            {!inspectorOpen && (
              <button
                type="button"
                data-canvas-ui
                onClick={() => setInspectorOpen(true)}
                className="absolute right-3 top-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] shadow-[var(--shadow-card)] hover:text-[var(--text-primary)]"
                title="Open step inspector"
              >
                <PanelRightOpen className="h-4 w-4" />
                <span className="hidden md:inline">{selectedNode ? `Inspect ${selectedNode.title || selectedNode.key}` : 'Inspector'}</span>
              </button>
            )}

            {/* Space hint */}
            {spaceHeld && (
              <div className="pointer-events-none absolute left-1/2 bottom-3 -translate-x-1/2 rounded-full bg-black/70 px-3 py-1 text-[11px] font-medium text-white">Drag to pan</div>
            )}
          </div>

          <WorkflowRunConsole
            workflowId={workflowId}
            nodes={spec.nodes}
            activeRunDetail={runRelevant ? activeRunDetail : null}
            recentRuns={recentRuns}
            running={running}
            onCancelRun={onCancelRun}
            onSelectRun={onSelectRun}
            focusedNodeKey={selectedKey}
            onFocusNode={(key) => {
              setSelectedKey(key);
              const n = specRef.current.nodes.find((x) => x.key === key);
              if (n) ensureVisible(pos(n));
            }}
          />
        </div>

        {/* ---------------------------------------------------------- Inspector */}
        {inspectorOpen && (
          <aside
            className="relative shrink-0 min-h-0 border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30 max-md:shadow-[var(--shadow-float)] max-md:!w-[min(92vw,420px)]"
            style={{ width: inspectorWidth }}
          >
            <div
              onPointerDown={onInspectorResizeStart}
              onDoubleClick={() => setInspectorWidth(380)}
              className="group absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize"
              title="Drag to resize · double-click to reset"
            >
              <div className="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-[var(--accent)]" />
            </div>
            <WorkflowStepInspector
              node={selectedNode}
              nodes={spec.nodes}
              edges={spec.edges}
              workflowId={workflowId}
              workflowName={name}
              defaults={defaults}
              providersCatalog={providersCatalog}
              dbConnections={props.dbConnections}
              connectors={props.connectors}
              selectedProjectId={props.selectedProjectId}
              selectedWorkspaceId={props.selectedWorkspaceId}
              activeRunDetail={runRelevant ? activeRunDetail : null}
              onPatchNode={patchNode}
              onPatchConfig={patchConfig}
              onReplaceConfig={replaceConfig}
              onRenameKey={renameKey}
              onDeleteNode={deleteNode}
              onDuplicateNode={duplicateNode}
              onSelectNode={(k) => {
                setSelectedKey(k);
                if (k) {
                  const n = specRef.current.nodes.find((x) => x.key === k);
                  if (n) ensureVisible(pos(n));
                }
              }}
              onClose={() => setInspectorOpen(false)}
              onOpenProvidersDrawer={onOpenProvidersDrawer}
              onNotify={onNotify}
            />
          </aside>
        )}
      </div>

      {/* ================================================================ JSON modal */}
      {jsonOpen && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm" onClick={() => setJsonOpen(false)}>
          <div
            className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-float)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
              <FileJson className="h-4 w-4 text-[var(--accent)]" />
              <div className="flex-1">
                <div className="text-sm font-semibold text-[var(--text-primary)]">Workflow JSON</div>
                <div className="text-[11px] text-[var(--text-muted)]">Export, edit or paste a workflow / graph_spec and apply it to the canvas.</div>
              </div>
              <button type="button" className={BTN_GHOST} onClick={() => setJsonOpen(false)}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0 p-4">
              <textarea
                value={jsonText}
                onChange={(e) => {
                  setJsonText(e.target.value);
                  setJsonError(null);
                }}
                spellCheck={false}
                className={`${FIELD_INPUT} h-[56vh] resize-none font-mono text-[11.5px] leading-relaxed`}
              />
              {jsonError && <p className="mt-2 text-xs text-[var(--danger)]">{jsonError}</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] px-4 py-3">
              <button
                type="button"
                className={BTN_SECONDARY}
                onClick={() => {
                  void navigator.clipboard?.writeText(jsonText);
                  onNotify('success', 'Workflow JSON copied');
                }}
              >
                <ClipboardCopy className="h-3.5 w-3.5" /> Copy
              </button>
              <button type="button" className={BTN_SECONDARY} onClick={downloadJson}>
                <Download className="h-3.5 w-3.5" /> Download
              </button>
              <button type="button" className={BTN_SECONDARY} onClick={() => fileInputRef.current?.click()}>
                <Upload className="h-3.5 w-3.5" /> Load file…
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  void f.text().then((t) => {
                    setJsonText(t);
                    setJsonError(null);
                  });
                  e.target.value = '';
                }}
              />
              <div className="flex-1" />
              <button type="button" className={BTN_GHOST} onClick={() => setJsonOpen(false)}>
                Cancel
              </button>
              <button type="button" className={BTN_PRIMARY} onClick={applyJson}>
                <Check className="h-3.5 w-3.5" /> Apply to canvas
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ExecGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-1.5">
      <div className="px-2 pb-0.5 pt-1 text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">{title}</div>
      {children}
    </div>
  );
}

function ExecOption({
  active,
  icon: Icon,
  label,
  sub,
  onClick,
}: {
  active: boolean;
  icon: typeof Cloud;
  label: string;
  sub?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${active ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-subtle)]'}`}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium text-[var(--text-primary)]">{label}</span>
        {sub && <span className="block truncate text-[10px] text-[var(--text-muted)]">{sub}</span>}
      </span>
      {active && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />}
    </button>
  );
}

export default WorkflowCanvasIde;
