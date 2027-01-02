import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type ForceCenter,
  type ForceCollide,
  type ForceLink,
  type ForceManyBody,
  type ForceX,
  type ForceY,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from 'd3-force';
import {
  Search,
  ZoomIn,
  ZoomOut,
  Maximize2,
  RefreshCw,
  X,
  Sparkles,
  Upload,
  ExternalLink,
  ArrowRight,
  ArrowLeft,
  SlidersHorizontal,
  Loader2,
  Focus,
  GitBranchPlus,
  ChevronRight,
  RotateCcw,
  Sliders,
  Code2,
  FileCode2,
  Crosshair,
} from 'lucide-react';
import { api } from '../lib/api';
import { loadSampleCrossAgentMemory } from '../lib/sampleData';
import {
  ALL_NODE_TYPES,
  KNOWN_AGENTS,
  NODE_TYPE_STYLES,
  formatRelativeTime,
  getNodeTypeStyle,
} from '../lib/agents';
import {
  getCanvasThemePalette,
  useTheme,
  type CanvasThemePalette,
  type ThemeMode,
} from '../lib/theme';
import type {
  GraphEdgeDto,
  GraphNodeDetailResponse,
  GraphNodeDto,
  TopicDto,
  WorkspaceDto,
} from '../types/api';
import { AgentBadge, NodeTypeBadge } from '../components/AgentBadge';

interface SimNode extends SimulationNodeDatum {
  id: string;
  data: GraphNodeDto;
  radius: number;
  degree: number;
  importance: number;
  color: string;
  x: number;
  y: number;
}

interface SimLink extends SimulationLinkDatum<SimNode> {
  id: string;
  source: SimNode | string;
  target: SimNode | string;
  relation: string;
  weight: number;
}

interface ForceParams {
  chargeStrength: number;
  linkDistance: number;
  linkStrength: number;
  centerStrength: number;
  collisionPadding: number;
}

const DEFAULT_FORCE_PARAMS: ForceParams = {
  chargeStrength: -220,
  linkDistance: 90,
  linkStrength: 0.55,
  centerStrength: 0.12,
  collisionPadding: 14,
};

const CODE_NODE_TYPE_SET = new Set(['code_file', 'code_symbol', 'workspace', 'task_run']);
const MEMORY_NODE_TYPES = ALL_NODE_TYPES.filter((t) => !CODE_NODE_TYPE_SET.has(t));
const CODE_NODE_TYPES = ALL_NODE_TYPES.filter((t) => CODE_NODE_TYPE_SET.has(t));

interface DrillStep {
  id: string;
  name: string;
  hops: number;
}

type GraphCategory = 'all' | 'memory' | 'code';

interface GraphViewProps {
  refreshSignal: number;
  onOpenThread: (threadId: string) => void;
  onNavigateImport: () => void;
  onOpenCodeGraph: (projectId: string, workspaceId: string, nodeId?: string) => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
}

interface LabelBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function boxesOverlap(a: LabelBox, b: LabelBox): boolean {
  return a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
}

function computeLayoutSpread(nodes: SimNode[]): number {
  if (nodes.length === 0) return 0;
  let sx = 0;
  let sy = 0;
  for (const n of nodes) {
    sx += n.x;
    sy += n.y;
  }
  const cx = sx / nodes.length;
  const cy = sy / nodes.length;
  let totalDist = 0;
  for (const n of nodes) {
    totalDist += Math.hypot(n.x - cx, n.y - cy);
  }
  return totalDist / nodes.length;
}

function quantileValue(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[Math.min(base + 1, sorted.length - 1)];
  return sorted[base] + rest * (next - sorted[base]);
}

export function GraphView({
  refreshSignal,
  onOpenThread,
  onNavigateImport,
  onOpenCodeGraph,
  onNotify,
  onDataMutated,
}: GraphViewProps) {
  const { theme } = useTheme();
  const palette = useMemo(() => getCanvasThemePalette(theme), [theme]);
  const paletteRef = useRef<CanvasThemePalette>(palette);
  const themeRef = useRef<ThemeMode>(theme);
  paletteRef.current = palette;
  themeRef.current = theme;

  const [rawNodes, setRawNodes] = useState<GraphNodeDto[]>([]);
  const [rawEdges, setRawEdges] = useState<GraphEdgeDto[]>([]);
  const [topics, setTopics] = useState<TopicDto[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [seeding, setSeeding] = useState(false);

  // Clean Floating Search, Scope & Popover Filters
  const [category, setCategory] = useState<GraphCategory>('all');
  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [hideIsolated, setHideIsolated] = useState(true);
  const [agentFilter, setAgentFilter] = useState('');
  const [topicFilter, setTopicFilter] = useState('');
  const [workspaceFilter, setWorkspaceFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [enabledTypes, setEnabledTypes] = useState<Set<string>>(() => new Set(ALL_NODE_TYPES));
  const [showFilters, setShowFilters] = useState(false);

  // Subgraph Drill-Down
  const [drillTrail, setDrillTrail] = useState<DrillStep[]>([]);
  const [drillHops, setDrillHops] = useState<number>(2);
  const [expandingNeighbors, setExpandingNeighbors] = useState(false);

  const activeDrillStep = drillTrail.length > 0 ? drillTrail[drillTrail.length - 1] : null;
  const rootNodeId = activeDrillStep?.id ?? null;
  const activeHops = activeDrillStep?.hops ?? drillHops;

  // Force Simulation Controls
  const [showForceControls, setShowForceControls] = useState(false);
  const [forceParams, setForceParams] = useState<ForceParams>(DEFAULT_FORCE_PARAMS);
  const forceParamsRef = useRef<ForceParams>(DEFAULT_FORCE_PARAMS);
  forceParamsRef.current = forceParams;

  // Selection & Floating Inspector
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [inspector, setInspector] = useState<GraphNodeDetailResponse | null>(null);
  const [inspectorLoading, setInspectorLoading] = useState(false);
  const [hoveredNode, setHoveredNode] = useState<{ node: SimNode; x: number; y: number } | null>(
    null,
  );

  // Canvas, Camera Animation & Simulation refs
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simRef = useRef<Simulation<SimNode, SimLink> | null>(null);
  const simNodesRef = useRef<SimNode[]>([]);
  const simLinksRef = useRef<SimLink[]>([]);
  const transformRef = useRef({ x: 0, y: 0, k: 1 });
  const cameraAnimRef = useRef<{ x: number; y: number; k: number } | null>(null);
  const pendingFocusNodeIdRef = useRef<string | null>(null);
  const dragNodeRef = useRef<SimNode | null>(null);
  const panStartRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const hoveredIdRef = useRef<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const searchQueryRef = useRef('');
  const fetchGraphReqIdRef = useRef(0);
  const inspectorReqIdRef = useRef(0);

  selectedIdRef.current = selectedNodeId;
  searchQueryRef.current = query.trim().toLowerCase();

  // Close floating popovers cleanly on Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (searchFocused && query) {
        setSearchFocused(false);
      } else if (showFilters) {
        setShowFilters(false);
      } else if (showForceControls) {
        setShowForceControls(false);
      } else if (selectedNodeId) {
        setSelectedNodeId(null);
        setInspector(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchFocused, query, showFilters, showForceControls, selectedNodeId]);

  const syncCanvasTelemetry = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const fp = forceParamsRef.current;
    const nodes = simNodesRef.current;
    const links = simLinksRef.current;
    const alpha = simRef.current?.alpha() ?? 0;
    const spread = computeLayoutSpread(nodes);

    canvas.setAttribute('data-node-count', String(nodes.length));
    canvas.setAttribute('data-edge-count', String(links.length));
    canvas.setAttribute('data-force-charge', String(fp.chargeStrength));
    canvas.setAttribute('data-force-link-distance', String(fp.linkDistance));
    canvas.setAttribute('data-force-center', String(fp.centerStrength));
    canvas.setAttribute('data-force-collide', String(fp.collisionPadding));
    canvas.setAttribute('data-sim-alpha', alpha.toFixed(3));
    canvas.setAttribute('data-layout-spread', spread.toFixed(2));
    canvas.setAttribute('data-theme', themeRef.current);
  }, []);

  const fetchGraph = useCallback(async () => {
    const reqId = ++fetchGraphReqIdRef.current;
    setLoading(true);
    try {
      const [graphRes, topicList, workspaceList] = await Promise.all([
        api.getGraph({
          category,
          agent: agentFilter || undefined,
          topic: topicFilter || undefined,
          workspace_id: workspaceFilter || undefined,
          from: fromDate || undefined,
          to: toDate || undefined,
          root_id: rootNodeId || undefined,
          hops: rootNodeId ? activeHops : undefined,
          limit: 250,
        }),
        api.listTopics().catch(() => [] as TopicDto[]),
        api.listWorkspaces().catch(() => [] as WorkspaceDto[]),
      ]);
      if (reqId !== fetchGraphReqIdRef.current) return;
      setRawNodes(graphRes.nodes);
      setRawEdges(graphRes.edges);
      setTopics(topicList);
      setWorkspaces(workspaceList);
    } catch (err) {
      if (reqId !== fetchGraphReqIdRef.current) return;
      onNotify('error', err instanceof Error ? err.message : 'Failed to load knowledge graph');
    } finally {
      if (reqId === fetchGraphReqIdRef.current) {
        setLoading(false);
      }
    }
  }, [
    category,
    agentFilter,
    topicFilter,
    workspaceFilter,
    fromDate,
    toDate,
    rootNodeId,
    activeHops,
    onNotify,
  ]);

  useEffect(() => {
    void fetchGraph();
  }, [fetchGraph, refreshSignal]);

  // Filter nodes & edges client-side by node_type toggles AND optional "hide isolated (0 connections)"
  const { visibleNodes, visibleEdges, hiddenIsolatedCount, degreeLookup } = useMemo(() => {
    const typeNodes = rawNodes.filter((n) => {
      const t = (n.node_type || 'entity').toLowerCase();
      return enabledTypes.has(t) || !NODE_TYPE_STYLES[t];
    });
    const typeNodeIds = new Set(typeNodes.map((n) => n.id));
    const typeEdges = rawEdges.filter(
      (e) => typeNodeIds.has(e.source_id) && typeNodeIds.has(e.target_id),
    );

    const degMap = new Map<string, number>();
    for (const e of typeEdges) {
      degMap.set(e.source_id, (degMap.get(e.source_id) || 0) + 1);
      degMap.set(e.target_id, (degMap.get(e.target_id) || 0) + 1);
    }

    // Only hide 0-connection singletons when hideIsolated is ON and at least 1 edge exists!
    const shouldHideIsolated = hideIsolated && typeEdges.length > 0 && !rootNodeId;
    if (!shouldHideIsolated) {
      return {
        visibleNodes: typeNodes,
        visibleEdges: typeEdges,
        hiddenIsolatedCount: 0,
        degreeLookup: degMap,
      };
    }

    const connectedNodes = typeNodes.filter(
      (n) => (degMap.get(n.id) || 0) > 0 || n.id === selectedNodeId,
    );
    return {
      visibleNodes: connectedNodes,
      visibleEdges: typeEdges,
      hiddenIsolatedCount: Math.max(0, typeNodes.length - connectedNodes.length),
      degreeLookup: degMap,
    };
  }, [rawNodes, rawEdges, enabledTypes, hideIsolated, rootNodeId, selectedNodeId]);

  // Instant Floating Autocomplete Matches (up to 8 matching nodes across all type-enabled nodes)
  const autocompleteMatches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const candidates = rawNodes.filter((n) => {
      const t = (n.node_type || 'entity').toLowerCase();
      if (!enabledTypes.has(t) && NODE_TYPE_STYLES[t]) return false;
      return (
        n.name.toLowerCase().includes(q) ||
        (n.description || '').toLowerCase().includes(q) ||
        t.includes(q)
      );
    });
    candidates.sort((a, b) => {
      const aName = a.name.toLowerCase();
      const bName = b.name.toLowerCase();
      const aExact = aName === q ? 1 : 0;
      const bExact = bName === q ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      const aPrefix = aName.startsWith(q) ? 1 : 0;
      const bPrefix = bName.startsWith(q) ? 1 : 0;
      if (aPrefix !== bPrefix) return bPrefix - aPrefix;
      const aScore = (degreeLookup.get(a.id) || 0) * 3 + (a.mention_count || 1);
      const bScore = (degreeLookup.get(b.id) || 0) * 3 + (b.mention_count || 1);
      return bScore - aScore;
    });
    return candidates.slice(0, 8);
  }, [query, rawNodes, enabledTypes, degreeLookup]);

  // Fetch inspector details when a node is selected
  const openInspector = useCallback(
    async (nodeId: string) => {
      const reqId = ++inspectorReqIdRef.current;
      setSelectedNodeId(nodeId);
      setInspectorLoading(true);
      try {
        const detail = await api.getGraphNode(nodeId);
        if (reqId !== inspectorReqIdRef.current) return;
        setInspector(detail);
      } catch {
        if (reqId !== inspectorReqIdRef.current) return;
        const fallbackNode = rawNodes.find((n) => n.id === nodeId);
        if (fallbackNode) {
          const edges = rawEdges.filter((e) => e.source_id === nodeId || e.target_id === nodeId);
          const neighborIds = new Set(
            edges.map((e) => (e.source_id === nodeId ? e.target_id : e.source_id)),
          );
          const neighbors = rawNodes.filter((n) => neighborIds.has(n.id));
          setInspector({
            node: fallbackNode,
            neighbors,
            edges,
            evidence_memories: [],
            code_file: null,
            code_symbols: [],
          });
        }
      } finally {
        if (reqId === inspectorReqIdRef.current) {
          setInspectorLoading(false);
        }
      }
    },
    [rawNodes, rawEdges],
  );

  // Smoothly animate camera to a specific node at comfortable zoom
  const animateCameraToNode = useCallback((nodeId: string, desiredScale = 1.3) => {
    const container = containerRef.current;
    const target = simNodesRef.current.find((n) => n.id === nodeId);
    if (!container || !target) {
      pendingFocusNodeIdRef.current = nodeId;
      return;
    }
    const width = container.clientWidth || 800;
    const height = container.clientHeight || 600;
    // Offset slightly left on desktop to leave comfortable room for the right-side Inspector card
    const inspectorHalfShift = width > 960 ? 175 : 0;
    const k = Math.max(transformRef.current.k, desiredScale);
    cameraAnimRef.current = {
      x: (width - inspectorHalfShift) / 2 - target.x * k,
      y: height / 2 - target.y * k,
      k,
    };
  }, []);

  // Outlier-resistant Fit to Screen (never zooms out to 2px dots!)
  const fitToScreen = useCallback((animate = false) => {
    const container = containerRef.current;
    const nodes = simNodesRef.current;
    if (!container || nodes.length === 0) return;

    const width = container.clientWidth || 800;
    const height = container.clientHeight || 600;
    const inspectorShift = selectedIdRef.current && width > 960 ? 180 : 0;
    const usableW = Math.max(320, width - inspectorShift);

    const xs = nodes.map((n) => n.x).sort((a, b) => a - b);
    const ys = nodes.map((n) => n.y).sort((a, b) => a - b);

    // Use P5..P95 quantile bounds on larger graphs so stray peripheral clusters don't shrink core hubs
    const useQuantiles = nodes.length > 28;
    const minX = useQuantiles ? quantileValue(xs, 0.04) : xs[0];
    const maxX = useQuantiles ? quantileValue(xs, 0.96) : xs[xs.length - 1];
    const minY = useQuantiles ? quantileValue(ys, 0.04) : ys[0];
    const maxY = useQuantiles ? quantileValue(ys, 0.96) : ys[ys.length - 1];

    const spanX = Math.max(maxX - minX + 150, 220);
    const spanY = Math.max(maxY - minY + 150, 220);
    const rawScale = Math.min(usableW / spanX, height / spanY) * 0.88;
    const scale = Math.min(Math.max(rawScale, 0.62), 1.35);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;

    const nextTransform = {
      x: usableW / 2 - cx * scale,
      y: height / 2 - cy * scale,
      k: scale,
    };

    if (animate) {
      cameraAnimRef.current = nextTransform;
    } else {
      cameraAnimRef.current = null;
      transformRef.current = nextTransform;
    }
  }, []);

  const zoomBy = useCallback((factor: number) => {
    const container = containerRef.current;
    if (!container) return;
    const cx = container.clientWidth / 2;
    const cy = container.clientHeight / 2;
    const t = cameraAnimRef.current || transformRef.current;
    const nextK = Math.min(Math.max(t.k * factor, 0.2), 4.5);
    const ratio = nextK / t.k;
    cameraAnimRef.current = {
      x: cx - (cx - t.x) * ratio,
      y: cy - (cy - t.y) * ratio,
      k: nextK,
    };
  }, []);

  const handleSelectAutocompleteNode = (node: GraphNodeDto) => {
    const hasEdges = (degreeLookup.get(node.id) || 0) > 0;
    if (!hasEdges && hideIsolated) {
      setHideIsolated(false);
    }
    setSearchFocused(false);
    setQuery(node.name);
    void openInspector(node.id);
    animateCameraToNode(node.id, 1.32);
  };

  // Apply live force parameters directly to the running simulation without recreating it
  const applyForceParamsToSim = useCallback(
    (next: ForceParams) => {
      forceParamsRef.current = next;
      const sim = simRef.current;
      if (sim) {
        const charge = sim.force('charge') as ForceManyBody<SimNode> | undefined;
        if (charge) {
          charge.strength(next.chargeStrength);
        }

        const link = sim.force('link') as ForceLink<SimNode, SimLink> | undefined;
        if (link) {
          link
            .distance((l) => next.linkDistance + Math.max(0, 20 - (l.weight || 1) * 4))
            .strength(next.linkStrength);
        }

        const center = sim.force('center') as ForceCenter<SimNode> | undefined;
        if (center) {
          center.strength(next.centerStrength);
        }

        const fx = sim.force('x') as ForceX<SimNode> | undefined;
        if (fx) {
          fx.strength(next.centerStrength * 0.65);
        }

        const fy = sim.force('y') as ForceY<SimNode> | undefined;
        if (fy) {
          fy.strength(next.centerStrength * 0.65);
        }

        const collide = sim.force('collide') as ForceCollide<SimNode> | undefined;
        if (collide) {
          collide.radius((d) => d.radius + next.collisionPadding);
        }

        sim.alpha(0.65).restart();
      }
      syncCanvasTelemetry();
    },
    [syncCanvasTelemetry],
  );

  const updateForceParam = <K extends keyof ForceParams>(key: K, value: ForceParams[K]) => {
    const next: ForceParams = { ...forceParamsRef.current, [key]: value };
    setForceParams(next);
    applyForceParamsToSim(next);
  };

  const resetForceParams = () => {
    setForceParams(DEFAULT_FORCE_PARAMS);
    applyForceParamsToSim(DEFAULT_FORCE_PARAMS);
  };

  // Subgraph Drill-Down Actions
  const handleFocusSubgraph = (nodeId: string, nodeName: string, hops = drillHops) => {
    setDrillTrail((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.id === nodeId) {
        return [...prev.slice(0, -1), { id: nodeId, name: nodeName, hops }];
      }
      const existingIdx = prev.findIndex((s) => s.id === nodeId);
      if (existingIdx >= 0) {
        return [...prev.slice(0, existingIdx), { id: nodeId, name: nodeName, hops }];
      }
      return [...prev, { id: nodeId, name: nodeName, hops }];
    });
    void openInspector(nodeId);
  };

  const handleBackToFullGraph = () => {
    setDrillTrail([]);
  };

  const handleExpandNeighbors = async (nodeId: string) => {
    setExpandingNeighbors(true);
    try {
      const res = await api.getGraph({
        root_id: nodeId,
        hops: 1,
        limit: 250,
      });
      let addedNodes = 0;
      let addedEdges = 0;

      setRawNodes((prev) => {
        const seen = new Set(prev.map((n) => n.id));
        const next = [...prev];
        for (const n of res.nodes) {
          if (!seen.has(n.id)) {
            seen.add(n.id);
            next.push(n);
            addedNodes += 1;
          }
        }
        return next;
      });

      setRawEdges((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        const next = [...prev];
        for (const e of res.edges) {
          if (!seen.has(e.id)) {
            seen.add(e.id);
            next.push(e);
            addedEdges += 1;
          }
        }
        return next;
      });

      if (addedNodes === 0 && addedEdges === 0) {
        onNotify('info', 'All 1-hop neighbors are already visible in the graph.');
      } else {
        onNotify('success', `Expanded graph with ${addedNodes} node(s) and ${addedEdges} edge(s).`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to expand neighbors');
    } finally {
      setExpandingNeighbors(false);
    }
  };

  const handleResetAllFilters = () => {
    setCategory('all');
    setHideIsolated(true);
    setAgentFilter('');
    setTopicFilter('');
    setWorkspaceFilter('');
    setFromDate('');
    setToDate('');
    setQuery('');
    setDrillTrail([]);
    setEnabledTypes(new Set(ALL_NODE_TYPES));
  };

  // Build & run d3-force simulation + dual-theme collision-culled Canvas 2D render loop
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const prevPos = new Map(simNodesRef.current.map((n) => [n.id, { x: n.x, y: n.y }]));

    const degreeMap = new Map<string, number>();
    for (const e of visibleEdges) {
      degreeMap.set(e.source_id, (degreeMap.get(e.source_id) || 0) + 1);
      degreeMap.set(e.target_id, (degreeMap.get(e.target_id) || 0) + 1);
    }

    const simNodes: SimNode[] = visibleNodes.map((n, idx) => {
      const deg = degreeMap.get(n.id) || n.degree || 0;
      const mentions = Math.max(n.mention_count || 1, 1);
      const importance = deg * 3 + mentions;
      const weight = mentions + deg * 1.6;
      // Clear, generous node radii: 8px base up to 26px for major hubs
      const radius = Math.min(26, Math.max(8, 7 + Math.sqrt(weight) * 2.65));
      const angle = (idx / Math.max(visibleNodes.length, 1)) * Math.PI * 2;
      const ringR = 65 + Math.sqrt(idx) * 26;
      const prev = prevPos.get(n.id);
      return {
        id: n.id,
        data: n,
        degree: deg,
        importance,
        radius,
        color: getNodeTypeStyle(n.node_type).color,
        x: prev ? prev.x : Math.cos(angle) * ringR,
        y: prev ? prev.y : Math.sin(angle) * ringR,
      };
    });

    const nodeById = new Map(simNodes.map((n) => [n.id, n]));
    const simLinks: SimLink[] = visibleEdges
      .filter((e) => nodeById.has(e.source_id) && nodeById.has(e.target_id))
      .map((e) => ({
        id: e.id,
        source: e.source_id,
        target: e.target_id,
        relation: e.relation,
        weight: e.weight || 1,
      }));

    simNodesRef.current = simNodes;
    simLinksRef.current = simLinks;

    simRef.current?.stop();

    const fp = forceParamsRef.current;
    const simulation = forceSimulation<SimNode, SimLink>(simNodes)
      .force(
        'link',
        forceLink<SimNode, SimLink>(simLinks)
          .id((d) => d.id)
          .distance((l) => fp.linkDistance + Math.max(0, 20 - (l.weight || 1) * 4))
          .strength(fp.linkStrength),
      )
      .force('charge', forceManyBody<SimNode>().strength(fp.chargeStrength).distanceMax(420))
      .force('center', forceCenter(0, 0).strength(fp.centerStrength))
      .force('x', forceX<SimNode>(0).strength(fp.centerStrength * 0.65))
      .force('y', forceY<SimNode>(0).strength(fp.centerStrength * 0.65))
      .force(
        'collide',
        forceCollide<SimNode>().radius((d) => d.radius + fp.collisionPadding).iterations(2),
      )
      .alphaDecay(0.028);

    // Pre-warm 45 ticks synchronously so first paint already shows clear clustered communities
    simulation.tick(45);

    simRef.current = simulation;
    syncCanvasTelemetry();

    if (pendingFocusNodeIdRef.current) {
      const targetId = pendingFocusNodeIdRef.current;
      pendingFocusNodeIdRef.current = null;
      animateCameraToNode(targetId, 1.32);
    } else if (simNodes.length > 0) {
      fitToScreen(false);
    }

    const fitTimer = window.setTimeout(() => {
      if (simNodesRef.current.length > 0 && !cameraAnimRef.current && !selectedIdRef.current) {
        fitToScreen(true);
      }
    }, 380);

    let animId = 0;
    const ctx = canvas.getContext('2d');

    const render = () => {
      animId = window.requestAnimationFrame(render);
      syncCanvasTelemetry();
      if (!ctx || !container) return;

      // Advance smooth camera glide animation if active
      if (cameraAnimRef.current) {
        const cur = transformRef.current;
        const tgt = cameraAnimRef.current;
        const nx = cur.x + (tgt.x - cur.x) * 0.18;
        const ny = cur.y + (tgt.y - cur.y) * 0.18;
        const nk = cur.k + (tgt.k - cur.k) * 0.18;
        if (
          Math.abs(tgt.x - nx) < 0.4 &&
          Math.abs(tgt.y - ny) < 0.4 &&
          Math.abs(tgt.k - nk) < 0.003
        ) {
          transformRef.current = { x: tgt.x, y: tgt.y, k: tgt.k };
          cameraAnimRef.current = null;
        } else {
          transformRef.current = { x: nx, y: ny, k: nk };
        }
      }

      const pal = paletteRef.current;
      const dark = themeRef.current === 'dark';

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (width === 0 || height === 0) return;

      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
      }

      ctx.save();
      ctx.scale(dpr, dpr);

      // 1. Dual-Theme Crisp Daylight / Refined Graphite Background + Coordinate Dot Grid
      ctx.fillStyle = pal.canvasBg;
      ctx.fillRect(0, 0, width, height);

      const { x: tx, y: ty, k } = transformRef.current;
      const gridStep = Math.max(20, Math.min(56, 28 * Math.sqrt(k)));
      const offsetX = ((tx % gridStep) + gridStep) % gridStep;
      const offsetY = ((ty % gridStep) + gridStep) % gridStep;
      ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(15, 23, 42, 0.065)';
      for (let gx = offsetX; gx < width; gx += gridStep) {
        for (let gy = offsetY; gy < height; gy += gridStep) {
          ctx.fillRect(gx - 0.75, gy - 0.75, 1.5, 1.5);
        }
      }

      ctx.translate(tx, ty);
      ctx.scale(k, k);

      const activeId = hoveredIdRef.current || selectedIdRef.current;
      const q = searchQueryRef.current;

      const neighborIds = new Set<string>();
      if (activeId) {
        neighborIds.add(activeId);
        for (const l of simLinksRef.current) {
          const s = l.source as SimNode;
          const t = l.target as SimNode;
          if (s.id === activeId) neighborIds.add(t.id);
          if (t.id === activeId) neighborIds.add(s.id);
        }
      }

      // 2. Draw Edges & Relation Pills
      for (const l of simLinksRef.current) {
        const s = l.source as SimNode;
        const t = l.target as SimNode;
        if (typeof s === 'string' || typeof t === 'string') continue;

        const isHighlighted = activeId !== null && (s.id === activeId || t.id === activeId);
        const dimmed = activeId !== null && !isHighlighted;

        ctx.beginPath();
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(t.x, t.y);
        ctx.lineWidth = isHighlighted ? Math.max(1.8, 2.1 / k) : Math.max(0.95, 1.15 / k);
        ctx.strokeStyle = isHighlighted
          ? pal.edgeHighlight
          : dimmed
            ? pal.edgeDim
            : pal.edgeDefault;
        ctx.stroke();

        if (isHighlighted && l.relation && k > 0.45) {
          const mx = (s.x + t.x) / 2;
          const my = (s.y + t.y) / 2;
          const fontSize = Math.max(9, Math.min(11.5, 10.5 / Math.sqrt(k)));
          ctx.font = `500 ${fontSize}px Inter, system-ui, sans-serif`;
          const textW = ctx.measureText(l.relation).width;
          ctx.fillStyle = pal.edgeLabelBg;
          ctx.beginPath();
          ctx.roundRect(mx - textW / 2 - 5, my - fontSize / 2 - 3, textW + 10, fontSize + 6, 5);
          ctx.fill();
          ctx.strokeStyle = pal.edgeLabelBorder;
          ctx.lineWidth = 0.9 / k;
          ctx.stroke();
          ctx.fillStyle = pal.edgeLabelText;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(l.relation, mx, my);
        }
      }

      // 3. Draw Node Circles & Halos
      const nodes = simNodesRef.current;
      for (const n of nodes) {
        const isSelected = n.id === selectedIdRef.current;
        const isHovered = n.id === hoveredIdRef.current;
        const matchesQuery =
          q.length > 0 &&
          (n.data.name.toLowerCase().includes(q) ||
            (n.data.description || '').toLowerCase().includes(q) ||
            (n.data.node_type || '').toLowerCase().includes(q));

        const dimmedByActive = activeId !== null && !neighborIds.has(n.id);
        const dimmedByQuery = q.length > 0 && !matchesQuery;
        const dimmed = dimmedByActive || dimmedByQuery;

        if (isSelected || isHovered || matchesQuery) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.radius + 7 / Math.sqrt(k), 0, Math.PI * 2);
          ctx.fillStyle = isSelected
            ? dark
              ? 'rgba(99, 102, 241, 0.34)'
              : 'rgba(79, 70, 229, 0.22)'
            : matchesQuery
              ? dark
                ? 'rgba(251, 191, 36, 0.30)'
                : 'rgba(217, 119, 6, 0.22)'
              : dark
                ? 'rgba(161, 167, 181, 0.20)'
                : 'rgba(15, 23, 42, 0.12)';
          ctx.fill();
        }

        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
        ctx.globalAlpha = dimmed ? 0.18 : 1;
        ctx.fillStyle = n.color;
        ctx.fill();

        ctx.lineWidth = isSelected || isHovered ? 2.6 / Math.sqrt(k) : 1.6 / Math.sqrt(k);
        ctx.strokeStyle = isSelected
          ? pal.accent
          : isHovered
            ? pal.nodeRingActive
            : pal.nodeRingDefault;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      ctx.restore();

      // 4. Screen-Space Collision-Culled Smart Hub Labels (Apple Maps / Obsidian clarity!)
      ctx.save();
      ctx.scale(dpr, dpr);

      const placedBoxes: LabelBox[] = [];
      // Prioritize selected/hovered/query matches -> active neighbors -> top importance hubs
      const labelCandidates = [...nodes].sort((a, b) => {
        const aPin =
          a.id === selectedIdRef.current || a.id === hoveredIdRef.current ? 2 : 0;
        const bPin =
          b.id === selectedIdRef.current || b.id === hoveredIdRef.current ? 2 : 0;
        if (aPin !== bPin) return bPin - aPin;

        const aMatch =
          q.length > 0 && a.data.name.toLowerCase().includes(q) ? 1 : 0;
        const bMatch =
          q.length > 0 && b.data.name.toLowerCase().includes(q) ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;

        const aNb = activeId && neighborIds.has(a.id) ? 1 : 0;
        const bNb = activeId && neighborIds.has(b.id) ? 1 : 0;
        if (aNb !== bNb) return bNb - aNb;

        return b.importance - a.importance;
      });

      // Progressive label budget as user zooms in
      const maxAutoLabels =
        k < 0.75 ? 24 : k < 1.1 ? 44 : k < 1.55 ? 85 : 220;
      const boxPad = k < 0.9 ? 7 : k < 1.3 ? 4 : 2;
      let autoDrawn = 0;

      for (const n of labelCandidates) {
        const isSelected = n.id === selectedIdRef.current;
        const isHovered = n.id === hoveredIdRef.current;
        const matchesQuery =
          q.length > 0 &&
          (n.data.name.toLowerCase().includes(q) ||
            (n.data.node_type || '').toLowerCase().includes(q));
        const isNeighbor = activeId !== null && neighborIds.has(n.id);
        const forceShow = isSelected || isHovered || matchesQuery;

        if (!forceShow && activeId !== null && !isNeighbor) {
          // When hovering/inspecting a node, keep focus cleanly on its 1-hop neighborhood
          continue;
        }
        if (!forceShow && !isNeighbor && autoDrawn >= maxAutoLabels) {
          continue;
        }

        const sx = n.x * k + tx;
        const sy = n.y * k + ty;
        const sr = n.radius * k;

        // Cull off-screen nodes
        if (sx < -60 || sx > width + 60 || sy < -30 || sy > height + 40) {
          continue;
        }

        const rawName = n.data.name || '';
        const maxChars = forceShow ? 34 : k > 1.25 ? 28 : 22;
        const label =
          rawName.length > maxChars ? `${rawName.slice(0, maxChars - 1)}…` : rawName;
        const isHub = n.degree >= 3 || n.radius >= 13.5;
        const fontSize = forceShow ? 12.5 : isHub ? 11.5 : 10.5;
        const fontWeight = forceShow || isHub ? '600' : '500';
        ctx.font = `${fontWeight} ${fontSize}px Inter, system-ui, sans-serif`;

        const textW = ctx.measureText(label).width;
        const labelX = sx;
        const labelY = sy + sr + 5;

        const candidateBox: LabelBox = {
          x1: labelX - textW / 2 - boxPad,
          y1: labelY - 2,
          x2: labelX + textW / 2 + boxPad,
          y2: labelY + fontSize + 4,
        };

        if (!forceShow) {
          let collided = false;
          for (const b of placedBoxes) {
            if (boxesOverlap(candidateBox, b)) {
              collided = true;
              break;
            }
          }
          if (collided) continue;
        }

        placedBoxes.push(candidateBox);
        if (!forceShow && !isNeighbor) {
          autoDrawn += 1;
        }

        // Subtle pill backdrop on selected/hovered/hub nodes, crisp halo stroke on leaf nodes
        if (forceShow) {
          ctx.fillStyle = dark ? 'rgba(20, 22, 27, 0.92)' : 'rgba(255, 255, 255, 0.94)';
          ctx.beginPath();
          ctx.roundRect(
            labelX - textW / 2 - 6,
            labelY - 2,
            textW + 12,
            fontSize + 6,
            6,
          );
          ctx.fill();
          ctx.strokeStyle = isSelected ? pal.accent : pal.borderSubtle;
          ctx.lineWidth = 1;
          ctx.stroke();
        } else {
          ctx.lineJoin = 'round';
          ctx.lineWidth = 3.5;
          ctx.strokeStyle = dark ? 'rgba(12, 13, 16, 0.88)' : 'rgba(248, 250, 252, 0.94)';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.strokeText(label, labelX, labelY);
        }

        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillStyle = forceShow || isHub ? pal.textPrimary : pal.textSecondary;
        ctx.fillText(label, labelX, labelY + (forceShow ? 1 : 0));
      }

      ctx.restore();
    };

    render();

    return () => {
      window.clearTimeout(fitTimer);
      window.cancelAnimationFrame(animId);
      simulation.stop();
    };
  }, [visibleNodes, visibleEdges, fitToScreen, animateCameraToNode, syncCanvasTelemetry]);

  // Coordinate helper: screen -> graph world space
  const screenToWorld = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { wx: 0, wy: 0, sx: 0, sy: 0 };
    const rect = canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const { x, y, k } = transformRef.current;
    return {
      wx: (sx - x) / k,
      wy: (sy - y) / k,
      sx,
      sy,
    };
  };

  const findNodeAt = (wx: number, wy: number): SimNode | null => {
    const hitPad = 5 / Math.max(transformRef.current.k, 0.5);
    for (let i = simNodesRef.current.length - 1; i >= 0; i -= 1) {
      const n = simNodesRef.current[i];
      const dx = wx - n.x;
      const dy = wy - n.y;
      if (dx * dx + dy * dy <= (n.radius + hitPad) * (n.radius + hitPad)) {
        return n;
      }
    }
    return null;
  };

  // Pointer, wheel & double-click interactions
  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;
    cameraAnimRef.current = null;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    const t = transformRef.current;
    const nextK = Math.min(Math.max(t.k * factor, 0.18), 5);
    const ratio = nextK / t.k;
    transformRef.current = {
      x: sx - (sx - t.x) * ratio,
      y: sy - (sy - t.y) * ratio,
      k: nextK,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    cameraAnimRef.current = null;
    setSearchFocused(false);
    const { wx, wy, sx, sy } = screenToWorld(e.clientX, e.clientY);
    pointerDownPosRef.current = { x: sx, y: sy };

    const hit = findNodeAt(wx, wy);
    if (hit) {
      dragNodeRef.current = hit;
      hit.fx = hit.x;
      hit.fy = hit.y;
      simRef.current?.alphaTarget(0.25).restart();
    } else {
      panStartRef.current = {
        x: e.clientX,
        y: e.clientY,
        tx: transformRef.current.x,
        ty: transformRef.current.y,
      };
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { wx, wy, sx, sy } = screenToWorld(e.clientX, e.clientY);

    if (dragNodeRef.current) {
      dragNodeRef.current.fx = wx;
      dragNodeRef.current.fy = wy;
      setHoveredNode({ node: dragNodeRef.current, x: sx, y: sy });
      return;
    }

    if (panStartRef.current) {
      const dx = e.clientX - panStartRef.current.x;
      const dy = e.clientY - panStartRef.current.y;
      transformRef.current = {
        ...transformRef.current,
        x: panStartRef.current.tx + dx,
        y: panStartRef.current.ty + dy,
      };
      return;
    }

    const hit = findNodeAt(wx, wy);
    hoveredIdRef.current = hit ? hit.id : null;
    if (hit) {
      setHoveredNode({ node: hit, x: sx, y: sy });
    } else if (hoveredNode !== null) {
      setHoveredNode(null);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { sx, sy } = screenToWorld(e.clientX, e.clientY);
    const down = pointerDownPosRef.current;
    const movedDist = down ? Math.hypot(sx - down.x, sy - down.y) : 999;

    if (dragNodeRef.current) {
      const node = dragNodeRef.current;
      node.fx = null;
      node.fy = null;
      dragNodeRef.current = null;
      simRef.current?.alphaTarget(0);
      if (movedDist < 6) {
        void openInspector(node.id);
      }
    } else if (panStartRef.current) {
      panStartRef.current = null;
      if (movedDist < 5) {
        setSelectedNodeId(null);
        setInspector(null);
      }
    }
    pointerDownPosRef.current = null;
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { wx, wy } = screenToWorld(e.clientX, e.clientY);
    const hit = findNodeAt(wx, wy);
    if (hit) {
      setDrillHops(2);
      handleFocusSubgraph(hit.id, hit.data.name, 2);
    }
  };

  const toggleNodeType = (type: string) => {
    setEnabledTypes((prev) => {
      const next = new Set(prev);
      if (next.has(type)) {
        if (next.size > 1) next.delete(type);
      } else {
        next.add(type);
      }
      return next;
    });
  };

  const handleLoadSample = async () => {
    setSeeding(true);
    try {
      const res = await loadSampleCrossAgentMemory();
      onNotify(
        'success',
        `Loaded ${res.memoriesCreated} sample memories across ${res.threadsCreated} cross-agent threads.`,
      );
      onDataMutated();
      await fetchGraph();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load sample memory');
    } finally {
      setSeeding(false);
    }
  };

  const codeWorkspace = workspaces.find(w => w.id === inspector?.node.properties?.workspace_id);
  const activeFilterCount =
    (agentFilter ? 1 : 0) +
    (topicFilter ? 1 : 0) +
    (workspaceFilter ? 1 : 0) +
    (fromDate || toDate ? 1 : 0) +
    (!hideIsolated ? 1 : 0) +
    (enabledTypes.size < ALL_NODE_TYPES.length ? 1 : 0);

  const hasActiveFilters =
    category !== 'all' || activeFilterCount > 0 || Boolean(rootNodeId);

  const isTrulyEmptyUnfiltered =
    !loading &&
    rawNodes.length === 0 &&
    category === 'all' &&
    !agentFilter &&
    !topicFilter &&
    !workspaceFilter &&
    !fromDate &&
    !toDate &&
    !rootNodeId;

  const isFilteredEmpty = !loading && !isTrulyEmptyUnfiltered && visibleNodes.length === 0;

  return (
    <div
      className="relative w-full h-full overflow-hidden ui-canvas neural-grid select-none"
      ref={containerRef}
    >
      {/* 1. Minimal Floating Top-Left Pill Bar (Search + Autocomplete, Scope Toggle, Single Filters Button) */}
      <div className="absolute top-4 left-4 z-20 flex flex-col items-start gap-2 max-w-[calc(100%-2rem)]">
        <div className="flex flex-wrap items-center gap-1.5 p-1.5 ui-card shadow-[var(--shadow-float)] backdrop-blur-md bg-[var(--bg-surface)]/94">
          {/* Search Input with Instant Autocomplete */}
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              data-testid="graph-search-input"
              value={query}
              onFocus={() => setSearchFocused(true)}
              onChange={(e) => {
                setQuery(e.target.value);
                setSearchFocused(true);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && autocompleteMatches.length > 0) {
                  e.preventDefault();
                  handleSelectAutocompleteNode(autocompleteMatches[0]);
                }
              }}
              placeholder="Find a node…"
              className="ui-input !w-52 sm:!w-64 !pl-8 !pr-7 !py-1.5 !text-xs !border-transparent hover:!border-[var(--border-subtle)] focus:!border-[var(--accent)] !shadow-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  setSearchFocused(false);
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                aria-label="Clear search"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="h-5 w-px bg-[var(--border-subtle)] hidden sm:block" />

          {/* Compact 3-Way Scope Segmented Toggle */}
          <div
            className="inline-flex items-center rounded-lg bg-[var(--bg-subtle)] p-0.5"
            role="group"
            aria-label="Graph Scope"
          >
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'memory', label: 'Memories' },
                { id: 'code', label: 'Code' },
              ] as const
            ).map((cat) => (
              <button
                key={cat.id}
                type="button"
                data-testid={`graph-category-${cat.id}`}
                onClick={() => setCategory(cat.id)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-all cursor-pointer ${
                  category === cat.id
                    ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs font-semibold'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>

          {category === 'code' && workspaces.length > 0 && (
            <select className="ui-select !w-auto max-w-44 !py-1.5 !text-xs" aria-label="Open a workspace code graph"
              value="" onChange={e => {
                const w = workspaces.find(item => item.id === e.target.value);
                if (w) onOpenCodeGraph(w.project_id, w.id);
              }}>
              <option value="" disabled>Open code graph…</option>
              {workspaces.map(w => <option key={w.id} value={w.id}>
                {w.project_name || w.name} · {w.machine_name} / {w.name}
              </option>)}
            </select>
          )}
          {/* Single Filters Popover Trigger */}
          <button
            type="button"
            data-testid="toggle-graph-filters"
            onClick={() => {
              setShowFilters((v) => !v);
              setSearchFocused(false);
            }}
            className={`ui-btn-secondary !py-1.5 !px-2.5 !text-xs ${
              showFilters || activeFilterCount > 0
                ? '!bg-[var(--accent-soft)] !border-[var(--accent-border)] !text-[var(--accent)]'
                : ''
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>Filters</span>
            {activeFilterCount > 0 && (
              <span className="inline-flex items-center justify-center h-4 min-w-4 px-1 rounded-full bg-[var(--accent)] text-white text-[10px] font-semibold">
                {activeFilterCount}
              </span>
            )}
          </button>

          {loading && (
            <Loader2
              className="h-3.5 w-3.5 animate-spin text-[var(--accent)] mx-1.5"
              aria-label="Syncing graph"
            />
          )}
        </div>

        {/* Instant Floating Autocomplete Dropdown */}
        {searchFocused && query.trim().length > 0 && (
          <div
            data-testid="graph-autocomplete-dropdown"
            className="w-72 sm:w-80 ui-card shadow-[var(--shadow-float)] overflow-hidden divide-y divide-[var(--border-subtle)]"
          >
            {autocompleteMatches.length === 0 ? (
              <div className="px-3.5 py-3 text-xs text-[var(--text-muted)]">
                No nodes matching &ldquo;{query.trim()}&rdquo;
              </div>
            ) : (
              autocompleteMatches.map((node) => {
                const style = getNodeTypeStyle(node.node_type);
                const links = degreeLookup.get(node.id) || 0;
                return (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => handleSelectAutocompleteNode(node)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2.5 text-left hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className="h-2.5 w-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: style.color }}
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-[var(--text-primary)] truncate">
                          {node.name}
                        </div>
                        <div className="text-[10px] text-[var(--text-muted)]">
                          {style.label} · {links} connection{links === 1 ? '' : 's'}
                        </div>
                      </div>
                    </div>
                    <ArrowRight className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
                  </button>
                );
              })
            )}
          </div>
        )}

        {/* Organized Floating Filters Popover Panel */}
        {showFilters && (
          <div className="w-80 sm:w-96 max-h-[calc(100vh-8rem)] overflow-y-auto ui-card p-4 shadow-[var(--shadow-float)] space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">Graph Filters</h3>
                <p className="text-[11px] text-[var(--text-muted)]">
                  {visibleNodes.length} nodes · {visibleEdges.length} connections
                  {hiddenIsolatedCount > 0 ? ` (${hiddenIsolatedCount} isolated hidden)` : ''}
                </p>
              </div>
              <div className="flex items-center gap-1">
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={handleResetAllFilters}
                    className="ui-btn-ghost !py-1 !px-2 !text-[11px] !text-[var(--accent)]"
                  >
                    Reset All
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowFilters(false)}
                  className="ui-btn-ghost !p-1"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* Hide isolated 0-connection singletons toggle (ON by default) */}
            <label className="flex items-start justify-between gap-3 ui-subtle p-3 cursor-pointer">
              <div>
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  Hide isolated nodes (0 connections)
                </div>
                <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">
                  Keeps connected clusters zoomed in and readable instead of scattering orphan dots.
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="toggle-hide-isolated"
                checked={hideIsolated}
                onChange={(e) => setHideIsolated(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded accent-[var(--accent)] shrink-0 cursor-pointer"
              />
            </label>

            {/* Workspace, Agent, Topic & Date Range */}
            <div className="space-y-2.5">
              {workspaces.length > 0 && (
                <div>
                  <label className="ui-label">Code Workspace</label>
                  <select
                    value={workspaceFilter}
                    onChange={(e) => setWorkspaceFilter(e.target.value)}
                    data-testid="graph-workspace-filter"
                    className="ui-select !py-1.5 !text-xs"
                  >
                    <option value="">All Workspaces</option>
                    {workspaces.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.project_name ? `${w.project_name} / ` : ''}
                        {w.name} ({w.machine_name})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="ui-label">Agent</label>
                  <select
                    value={agentFilter}
                    onChange={(e) => setAgentFilter(e.target.value)}
                    className="ui-select !py-1.5 !text-xs"
                  >
                    <option value="">All Agents</option>
                    {KNOWN_AGENTS.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="ui-label">Topic</label>
                  <select
                    value={topicFilter}
                    onChange={(e) => setTopicFilter(e.target.value)}
                    className="ui-select !py-1.5 !text-xs"
                  >
                    <option value="">All Topics</option>
                    {topics.map((t) => (
                      <option key={t.id} value={t.slug || t.name}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="ui-label">From Date</label>
                  <input
                    type="date"
                    value={fromDate}
                    onChange={(e) => setFromDate(e.target.value)}
                    className="ui-input !py-1.5 !px-2.5 !text-xs"
                  />
                </div>
                <div>
                  <label className="ui-label">To Date</label>
                  <input
                    type="date"
                    value={toDate}
                    onChange={(e) => setToDate(e.target.value)}
                    className="ui-input !py-1.5 !px-2.5 !text-xs"
                  />
                </div>
              </div>
            </div>

            {/* Clean 2-Column Grouped Node Types Checklist */}
            <div className="space-y-3 pt-1 border-t border-[var(--border-subtle)]">
              <div className="flex items-center justify-between">
                <span className="ui-section-title">Node Types</span>
                <button
                  type="button"
                  onClick={() => setEnabledTypes(new Set(ALL_NODE_TYPES))}
                  className="text-[11px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                >
                  Select All
                </button>
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                  Memory Types
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {MEMORY_NODE_TYPES.map((type) => {
                    const style = NODE_TYPE_STYLES[type];
                    const active = enabledTypes.has(type);
                    return (
                      <label
                        key={type}
                        className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs cursor-pointer transition-colors ${
                          active
                            ? 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-primary)]'
                            : 'bg-[var(--bg-subtle)]/50 border-transparent text-[var(--text-muted)] opacity-65'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={active}
                          onChange={() => toggleNodeType(type)}
                          className="rounded accent-[var(--accent)]"
                        />
                        <span
                          className="h-2 w-2 rounded-full shrink-0"
                          style={{ backgroundColor: style.color }}
                        />
                        <span className="truncate">{style.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                  Code &amp; Runtime Types
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {CODE_NODE_TYPES.map((type) => {
                    const style = NODE_TYPE_STYLES[type];
                    const active = enabledTypes.has(type);
                    return (
                      <label
                        key={type}
                        className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs cursor-pointer transition-colors ${
                          active
                            ? 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-primary)]'
                            : 'bg-[var(--bg-subtle)]/50 border-transparent text-[var(--text-muted)] opacity-65'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={active}
                          onChange={() => toggleNodeType(type)}
                          className="rounded accent-[var(--accent)]"
                        />
                        <span
                          className="h-2 w-2 rounded-full shrink-0"
                          style={{ backgroundColor: style.color }}
                        />
                        <span className="truncate">{style.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 2. Floating Top-Center Subgraph Drill-Down Pill */}
      {drillTrail.length > 0 && (
        <div
          data-testid="drill-breadcrumb-bar"
          className="absolute top-4 left-1/2 -translate-x-1/2 z-20 flex flex-wrap items-center gap-2 px-3 py-1.5 ui-card shadow-[var(--shadow-float)] backdrop-blur-md bg-[var(--bg-surface)]/95 max-w-[90vw]"
        >
          <button
            type="button"
            onClick={handleBackToFullGraph}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--accent)] hover:underline cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to Full Graph</span>
          </button>

          <span className="text-[var(--border-strong)]">·</span>

          <div className="inline-flex items-center gap-1 text-xs text-[var(--text-secondary)] truncate">
            <span>Focused:</span>
            {drillTrail.map((step, idx) => {
              const isLast = idx === drillTrail.length - 1;
              return (
                <span key={`${step.id}-${idx}`} className="inline-flex items-center gap-1">
                  {idx > 0 && <ChevronRight className="h-3 w-3 text-[var(--text-muted)]" />}
                  <button
                    type="button"
                    onClick={() => {
                      setDrillTrail((prev) => prev.slice(0, idx + 1));
                      void openInspector(step.id);
                    }}
                    className={`cursor-pointer ${
                      isLast
                        ? 'font-semibold text-[var(--text-primary)]'
                        : 'hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {step.name}
                  </button>
                </span>
              );
            })}
            {activeDrillStep && (
              <span className="ui-badge !text-[10px] !py-0 !px-2 ml-1">
                {activeDrillStep.hops} hop{activeDrillStep.hops > 1 ? 's' : ''}
              </span>
            )}
          </div>
        </div>
      )}

      {/* 3. Full-Bleed Canvas or Empty States */}
      {isTrulyEmptyUnfiltered ? (
        <div className="absolute inset-0 flex items-center justify-center p-6">
          <div className="max-w-lg w-full ui-card p-8 text-center shadow-[var(--shadow-float)]">
            <div className="mx-auto h-12 w-12 rounded-2xl bg-[var(--accent-soft)] border border-[var(--accent-border)] flex items-center justify-center mb-4">
              <Sparkles className="h-6 w-6 text-[var(--accent)]" />
            </div>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              Your Knowledge Graph is Empty
            </h2>
            <p className="text-xs text-[var(--text-secondary)] mt-2 leading-relaxed">
              Store turns from ChatGPT, Claude, Antigravity, Grok, or Cursor via MCP, connect Microsoft 365 or Gmail, or seed a sample cross-agent memory graph in one click.
            </p>
            <div className="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
              <button
                type="button"
                disabled={seeding}
                onClick={handleLoadSample}
                className="w-full sm:w-auto ui-btn-primary"
              >
                {seeding ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Sparkles className="h-4 w-4" />
                )}
                <span>Load Sample Cross-Agent Memory</span>
              </button>
              <button
                type="button"
                onClick={onNavigateImport}
                className="w-full sm:w-auto ui-btn-secondary"
              >
                <Upload className="h-4 w-4 text-[var(--accent)]" />
                <span>Import Conversations</span>
              </button>
            </div>
          </div>
        </div>
      ) : isFilteredEmpty ? (
        <div className="absolute inset-0 flex items-center justify-center p-6">
          <div className="max-w-md w-full ui-card p-6 text-center shadow-[var(--shadow-float)] space-y-3">
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              No graph nodes match active filters
            </h2>
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
              {category === 'code'
                ? 'No code files or AST symbols matched the current workspace filter.'
                : 'Try relaxing the active scope or opening Filters to include isolated nodes.'}
            </p>
            <div className="pt-2 flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={handleResetAllFilters}
                className="ui-btn-primary !text-xs"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Reset Filters</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <canvas
            ref={canvasRef}
            onWheel={handleWheel}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onDoubleClick={handleDoubleClick}
            onPointerLeave={() => {
              hoveredIdRef.current = null;
              setHoveredNode(null);
            }}
            data-node-count={visibleNodes.length}
            data-edge-count={visibleEdges.length}
            data-force-charge={forceParams.chargeStrength}
            data-force-link-distance={forceParams.linkDistance}
            data-force-center={forceParams.centerStrength}
            data-force-collide={forceParams.collisionPadding}
            data-sim-alpha={(simRef.current?.alpha() ?? 0).toFixed(3)}
            data-layout-spread={computeLayoutSpread(simNodesRef.current).toFixed(2)}
            data-theme={theme}
            className="block w-full h-full cursor-grab active:cursor-grabbing touch-none"
          />

          {/* Compact Hover Tooltip (hidden if that node is already open in Inspector) */}
          {hoveredNode && hoveredNode.node.id !== selectedNodeId && (
            <div
              className="pointer-events-none absolute z-20 max-w-xs ui-card px-3.5 py-2.5 shadow-[var(--shadow-float)]"
              style={{
                left: Math.min(
                  hoveredNode.x + 16,
                  (containerRef.current?.clientWidth || 600) - 260,
                ),
                top: Math.max(hoveredNode.y - 14, 14),
              }}
            >
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                  {hoveredNode.node.data.name}
                </span>
                <NodeTypeBadge nodeType={hoveredNode.node.data.node_type} />
              </div>
              {hoveredNode.node.data.description && (
                <p className="text-[11px] text-[var(--text-secondary)] mt-1 line-clamp-2">
                  {hoveredNode.node.data.description}
                </p>
              )}
              <div className="mt-1.5 flex items-center gap-2.5 text-[10px] text-[var(--text-muted)]">
                <span>{hoveredNode.node.degree} connections</span>
                <span>·</span>
                <span className="text-[var(--accent)] font-medium">
                  Click to inspect · Double-click to focus
                </span>
              </div>
            </div>
          )}
        </>
      )}

      {/* 4. Compact Floating Bottom-Right Control Dock (+, −, Fit, Layout/Forces) */}
      <div
        className={`absolute bottom-4 z-20 flex flex-col items-end gap-2 transition-all ${
          selectedNodeId ? 'right-4 lg:right-[25.5rem]' : 'right-4'
        }`}
      >
        {/* Floating Layout / Force Physics Popover */}
        {showForceControls && (
          <div
            data-testid="force-controls-panel"
            className="w-72 ui-card p-4 shadow-[var(--shadow-float)] space-y-3.5"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sliders className="h-3.5 w-3.5 text-[var(--accent)]" />
                <h3 className="text-xs font-semibold text-[var(--text-primary)]">Graph Layout</h3>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={resetForceParams}
                  className="ui-btn-ghost !py-1 !px-2 !text-[11px] !text-[var(--accent)]"
                >
                  Reset
                </button>
                <button
                  type="button"
                  onClick={() => setShowForceControls(false)}
                  className="ui-btn-ghost !p-1"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="space-y-3 text-xs">
              <label className="block space-y-1">
                <div className="flex items-center justify-between text-[var(--text-secondary)]">
                  <span>Node Spread</span>
                  <span className="font-mono text-[11px] font-semibold text-[var(--accent)]">
                    {Math.abs(forceParams.chargeStrength)}
                  </span>
                </div>
                <input
                  type="range"
                  data-testid="force-slider-charge"
                  min={-800}
                  max={-20}
                  step={10}
                  value={forceParams.chargeStrength}
                  onChange={(e) => updateForceParam('chargeStrength', Number(e.target.value))}
                  className="w-full accent-[var(--accent)] cursor-pointer"
                />
              </label>

              <label className="block space-y-1">
                <div className="flex items-center justify-between text-[var(--text-secondary)]">
                  <span>Link Distance</span>
                  <span className="font-mono text-[11px] font-semibold text-[var(--accent)]">
                    {forceParams.linkDistance}px
                  </span>
                </div>
                <input
                  type="range"
                  data-testid="force-slider-link-distance"
                  min={30}
                  max={260}
                  step={5}
                  value={forceParams.linkDistance}
                  onChange={(e) => updateForceParam('linkDistance', Number(e.target.value))}
                  className="w-full accent-[var(--accent)] cursor-pointer"
                />
              </label>

              <label className="block space-y-1">
                <div className="flex items-center justify-between text-[var(--text-secondary)]">
                  <span>Link Pull</span>
                  <span className="font-mono text-[11px] font-semibold text-[var(--accent)]">
                    {forceParams.linkStrength.toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  data-testid="force-slider-link-strength"
                  min={0.05}
                  max={1.0}
                  step={0.05}
                  value={forceParams.linkStrength}
                  onChange={(e) => updateForceParam('linkStrength', Number(e.target.value))}
                  className="w-full accent-[var(--accent)] cursor-pointer"
                />
              </label>

              <label className="block space-y-1">
                <div className="flex items-center justify-between text-[var(--text-secondary)]">
                  <span>Cluster Gravity</span>
                  <span className="font-mono text-[11px] font-semibold text-[var(--accent)]">
                    {forceParams.centerStrength.toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  data-testid="force-slider-center"
                  min={0.0}
                  max={0.4}
                  step={0.02}
                  value={forceParams.centerStrength}
                  onChange={(e) => updateForceParam('centerStrength', Number(e.target.value))}
                  className="w-full accent-[var(--accent)] cursor-pointer"
                />
              </label>

              <label className="block space-y-1">
                <div className="flex items-center justify-between text-[var(--text-secondary)]">
                  <span>Spacing</span>
                  <span className="font-mono text-[11px] font-semibold text-[var(--accent)]">
                    {forceParams.collisionPadding}px
                  </span>
                </div>
                <input
                  type="range"
                  data-testid="force-slider-collide"
                  min={0}
                  max={36}
                  step={1}
                  value={forceParams.collisionPadding}
                  onChange={(e) => updateForceParam('collisionPadding', Number(e.target.value))}
                  className="w-full accent-[var(--accent)] cursor-pointer"
                />
              </label>
            </div>
          </div>
        )}

        {/* Dock Buttons */}
        <div className="inline-flex items-center gap-1 p-1 ui-card shadow-[var(--shadow-float)] backdrop-blur-md bg-[var(--bg-surface)]/94">
          <button
            type="button"
            onClick={() => zoomBy(1.25)}
            className="p-2 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
            title="Zoom in"
            aria-label="Zoom in"
          >
            <ZoomIn className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => zoomBy(0.8)}
            className="p-2 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
            title="Zoom out"
            aria-label="Zoom out"
          >
            <ZoomOut className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => fitToScreen(true)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
            title="Fit graph to screen"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span>Fit</span>
          </button>
          <button
            type="button"
            onClick={() => void fetchGraph()}
            className="p-2 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
            title="Refresh graph"
            aria-label="Refresh graph"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <div className="h-4 w-px bg-[var(--border-subtle)]" />
          <button
            type="button"
            data-testid="toggle-force-controls"
            onClick={() => setShowForceControls((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
              showForceControls
                ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-semibold'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
            }`}
            title="Adjust graph layout forces"
          >
            <Sliders className="h-3.5 w-3.5" />
            <span>Layout</span>
          </button>
        </div>
      </div>

      {/* 5. Floating Right-Side Node Inspector Card */}
      {selectedNodeId && (
        <aside
          data-testid="graph-node-inspector"
          className="absolute top-4 right-4 bottom-4 z-30 w-[calc(100%-2rem)] max-w-sm ui-card shadow-[var(--shadow-float)] backdrop-blur-xl bg-[var(--bg-surface)]/96 flex flex-col overflow-hidden"
        >
          <div className="flex items-start justify-between gap-2 px-4 py-3.5 border-b border-[var(--border-subtle)]">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <NodeTypeBadge nodeType={inspector?.node.node_type} size="sm" />
                {inspector?.node.mention_count !== undefined && (
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {inspector.node.mention_count} mentions
                  </span>
                )}
              </div>
              <h3 className="text-sm font-semibold text-[var(--text-primary)] mt-1.5 break-words">
                {inspector?.node.name || 'Loading node...'}
              </h3>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => animateCameraToNode(selectedNodeId, 1.35)}
                className="ui-btn-ghost !p-1.5"
                title="Center camera on node"
              >
                <Crosshair className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedNodeId(null);
                  setInspector(null);
                }}
                className="ui-btn-ghost !p-1.5"
                title="Close inspector"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-5">
            {inspectorLoading ? (
              <div className="flex items-center justify-center py-12 text-xs text-[var(--text-muted)] gap-2">
                <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                <span>Loading neighborhood...</span>
              </div>
            ) : inspector ? (
              <>
                {/* Subgraph Drill-Down Controls */}
                <div className="ui-subtle p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="ui-section-title">Neighborhood</span>
                    <div className="inline-flex items-center gap-1">
                      {([1, 2, 3] as const).map((h) => (
                        <button
                          key={h}
                          type="button"
                          onClick={() => setDrillHops(h)}
                          className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                            drillHops === h
                              ? 'bg-[var(--accent)] text-white'
                              : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)]'
                          }`}
                        >
                          {h} hop{h > 1 ? 's' : ''}
                        </button>
                      ))}
                      <select
                        aria-label="Subgraph hops"
                        data-testid="drill-hops-select"
                        value={drillHops}
                        onChange={(e) => setDrillHops(Number(e.target.value))}
                        className="sr-only"
                      >
                        <option value={1}>1 hop</option>
                        <option value={2}>2 hops</option>
                        <option value={3}>3 hops</option>
                      </select>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      data-testid="drill-focus-subgraph"
                      onClick={() =>
                        handleFocusSubgraph(inspector.node.id, inspector.node.name, drillHops)
                      }
                      className="ui-btn-primary !py-1.5 !px-2.5 !text-xs"
                    >
                      <Focus className="h-3.5 w-3.5" />
                      <span>Focus Neighborhood</span>
                    </button>
                    <button
                      type="button"
                      data-testid="drill-expand-neighbors"
                      disabled={expandingNeighbors}
                      onClick={() => void handleExpandNeighbors(inspector.node.id)}
                      className="ui-btn-secondary !py-1.5 !px-2.5 !text-xs"
                    >
                      {expandingNeighbors ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                      ) : (
                        <GitBranchPlus className="h-3.5 w-3.5 text-[var(--accent)]" />
                      )}
                      <span>Expand Neighbors</span>
                    </button>
                  </div>
                </div>

                {codeWorkspace && ['code_symbol', 'code_file', 'workspace'].includes(inspector.node.node_type) &&
                  <button className="ui-btn-secondary w-full" onClick={() => onOpenCodeGraph(
                    codeWorkspace.project_id, codeWorkspace.id,
                    inspector.node.node_type === 'workspace' ? undefined : inspector.node.id
                  )}>
                    <Code2 size={16} /> Open in code graph <ArrowRight size={14} />
                  </button>}
                {/* Description */}
                {inspector.node.description && (
                  <div>
                    <h4 className="ui-section-title mb-1.5">Description</h4>
                    <p className="text-xs text-[var(--text-secondary)] leading-relaxed ui-subtle p-3">
                      {inspector.node.description}
                    </p>
                  </div>
                )}

                {/* Code File & AST Symbols Inspector Block */}
                {(inspector.code_file ||
                  (inspector.code_symbols && inspector.code_symbols.length > 0)) && (
                  <div data-testid="inspector-code-context" className="space-y-2.5">
                    <h4 className="ui-section-title flex items-center gap-1.5">
                      <Code2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>Code Context</span>
                    </h4>

                    {inspector.code_file && (
                      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] overflow-hidden">
                        <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <FileCode2 className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />
                            <span className="font-mono text-[11px] font-medium text-[var(--text-primary)] truncate">
                              {inspector.code_file.file_path}
                            </span>
                          </div>
                          <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                            {inspector.code_file.language} · {inspector.code_file.line_count}L
                          </span>
                        </div>
                        <pre className="p-3 text-[11px] font-mono text-[var(--text-secondary)] overflow-x-auto max-h-48 leading-relaxed">
                          {inspector.code_file.content_preview}
                        </pre>
                      </div>
                    )}

                    {inspector.code_symbols && inspector.code_symbols.length > 0 && (
                      <div className="rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] divide-y divide-[var(--border-subtle)] max-h-52 overflow-y-auto">
                        {inspector.code_symbols.map((sym) => (
                          <div key={sym.id} className="px-3 py-2 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-mono font-semibold text-emerald-700 dark:text-emerald-300 truncate">
                                {sym.qualified_name}
                              </span>
                              <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                                {sym.symbol_kind} · L{sym.start_line}-{sym.end_line}
                              </span>
                            </div>
                            {sym.signature && (
                              <div className="text-[10px] font-mono text-[var(--text-secondary)] truncate">
                                {sym.signature}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Properties */}
                {inspector.node.properties &&
                  Object.keys(inspector.node.properties).length > 0 && (
                    <div>
                      <h4 className="ui-section-title mb-1.5">Properties</h4>
                      <div className="rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] divide-y divide-[var(--border-subtle)]">
                        {Object.entries(inspector.node.properties).map(([k, v]) => (
                          <div
                            key={k}
                            className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                          >
                            <span className="text-[var(--text-muted)] font-mono text-[11px]">
                              {k}
                            </span>
                            <span className="text-[var(--text-primary)] text-right truncate max-w-[180px]">
                              {typeof v === 'string' ? v : JSON.stringify(v)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                {/* Connected Neighbors */}
                <div>
                  <h4 className="ui-section-title mb-2">
                    Connected Nodes ({inspector.neighbors.length})
                  </h4>
                  {inspector.neighbors.length === 0 ? (
                    <p className="text-xs text-[var(--text-muted)]">No direct connections.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {inspector.neighbors.map((nb) => {
                        const rel = inspector.edges.find(
                          (e) =>
                            (e.source_id === inspector.node.id && e.target_id === nb.id) ||
                            (e.target_id === inspector.node.id && e.source_id === nb.id),
                        );
                        return (
                          <button
                            key={nb.id}
                            type="button"
                            onClick={() => {
                              animateCameraToNode(nb.id, 1.3);
                              if (drillTrail.length > 0) {
                                handleFocusSubgraph(nb.id, nb.name, drillHops);
                              } else {
                                void openInspector(nb.id);
                              }
                            }}
                            className="w-full flex items-center justify-between gap-2 rounded-xl bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] px-3 py-2 text-left transition-colors cursor-pointer"
                          >
                            <div className="min-w-0">
                              <div className="text-xs font-medium text-[var(--text-primary)] truncate">
                                {nb.name}
                              </div>
                              <div className="flex items-center gap-1.5 mt-0.5">
                                <NodeTypeBadge nodeType={nb.node_type} />
                                {rel?.relation && (
                                  <span className="text-[10px] text-[var(--accent)] font-mono truncate">
                                    {rel.relation}
                                  </span>
                                )}
                              </div>
                            </div>
                            <ArrowRight className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Evidence Memories */}
                <div>
                  <h4 className="ui-section-title mb-2">
                    Evidence Memories ({inspector.evidence_memories.length})
                  </h4>
                  {inspector.evidence_memories.length === 0 ? (
                    <p className="text-xs text-[var(--text-muted)]">
                      No linked memory evidence yet.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {inspector.evidence_memories.map((mem) => (
                        <div key={mem.id} className="ui-subtle p-3 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <AgentBadge agent={mem.source_agent} size="xs" />
                            <span className="text-[10px] text-[var(--text-muted)]">
                              {formatRelativeTime(mem.created_at)}
                            </span>
                          </div>
                          <p className="text-xs text-[var(--text-secondary)] leading-relaxed line-clamp-3">
                            {mem.summary || mem.content}
                          </p>
                          {mem.thread_id && (
                            <button
                              type="button"
                              onClick={() => onOpenThread(mem.thread_id)}
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                            >
                              <span>Jump to thread</span>
                              <ExternalLink className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </aside>
      )}
    </div>
  );
}
