import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  type ForceCenter,
  type ForceCollide,
  type ForceLink,
  type ForceManyBody,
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
  SlidersHorizontal,
  Loader2,
  Layers,
  Focus,
  GitBranchPlus,
  ChevronRight,
  RotateCcw,
  Sliders,
  Code2,
  FileCode2,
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
  chargeStrength: -260,
  linkDistance: 95,
  linkStrength: 0.45,
  centerStrength: 0.08,
  collisionPadding: 12,
};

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
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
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

export function GraphView({
  refreshSignal,
  onOpenThread,
  onNavigateImport,
  onNotify,
  onDataMutated,
}: GraphViewProps) {
  const [rawNodes, setRawNodes] = useState<GraphNodeDto[]>([]);
  const [rawEdges, setRawEdges] = useState<GraphEdgeDto[]>([]);
  const [topics, setTopics] = useState<TopicDto[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [seeding, setSeeding] = useState(false);

  // Filters & Category
  const [category, setCategory] = useState<GraphCategory>('all');
  const [query, setQuery] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [topicFilter, setTopicFilter] = useState('');
  const [workspaceFilter, setWorkspaceFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [enabledTypes, setEnabledTypes] = useState<Set<string>>(() => new Set(ALL_NODE_TYPES));
  const [showFilters, setShowFilters] = useState(false);

  // Subgraph Drill-Down
  const [drillTrail, setDrillTrail] = useState<DrillStep[]>([]);
  const [drillHops, setDrillHops] = useState<number>(1);
  const [expandingNeighbors, setExpandingNeighbors] = useState(false);

  const activeDrillStep = drillTrail.length > 0 ? drillTrail[drillTrail.length - 1] : null;
  const rootNodeId = activeDrillStep?.id ?? null;
  const activeHops = activeDrillStep?.hops ?? drillHops;

  // Force Simulation Controls
  const [showForceControls, setShowForceControls] = useState(false);
  const [forceParams, setForceParams] = useState<ForceParams>(DEFAULT_FORCE_PARAMS);
  const forceParamsRef = useRef<ForceParams>(DEFAULT_FORCE_PARAMS);
  forceParamsRef.current = forceParams;

  // Selection & Inspector
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [inspector, setInspector] = useState<GraphNodeDetailResponse | null>(null);
  const [inspectorLoading, setInspectorLoading] = useState(false);
  const [hoveredNode, setHoveredNode] = useState<{ node: SimNode; x: number; y: number } | null>(null);

  // Canvas & Simulation refs
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simRef = useRef<Simulation<SimNode, SimLink> | null>(null);
  const simNodesRef = useRef<SimNode[]>([]);
  const simLinksRef = useRef<SimLink[]>([]);
  const transformRef = useRef({ x: 0, y: 0, k: 1 });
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

  // Filter nodes & edges client-side by node_type toggles
  const { visibleNodes, visibleEdges } = useMemo(() => {
    const filteredNodes = rawNodes.filter((n) => {
      const t = (n.node_type || 'entity').toLowerCase();
      return enabledTypes.has(t) || !NODE_TYPE_STYLES[t];
    });
    const nodeIds = new Set(filteredNodes.map((n) => n.id));
    const filteredEdges = rawEdges.filter(
      (e) => nodeIds.has(e.source_id) && nodeIds.has(e.target_id),
    );
    return { visibleNodes: filteredNodes, visibleEdges: filteredEdges };
  }, [rawNodes, rawEdges, enabledTypes]);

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

  // Fit graph into viewport
  const fitToScreen = useCallback(() => {
    const container = containerRef.current;
    const nodes = simNodesRef.current;
    if (!container || nodes.length === 0) return;

    const width = container.clientWidth || 800;
    const height = container.clientHeight || 600;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    }

    const spanX = Math.max(maxX - minX + 120, 180);
    const spanY = Math.max(maxY - minY + 120, 180);
    const scale = Math.min(Math.max(Math.min(width / spanX, height / spanY) * 0.85, 0.25), 2.2);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;

    transformRef.current = {
      x: width / 2 - cx * scale,
      y: height / 2 - cy * scale,
      k: scale,
    };
  }, []);

  // Center on a specific node
  const focusNode = useCallback((nodeId: string) => {
    const container = containerRef.current;
    const target = simNodesRef.current.find((n) => n.id === nodeId);
    if (!container || !target) return;
    const width = container.clientWidth || 800;
    const height = container.clientHeight || 600;
    const k = Math.max(transformRef.current.k, 1.15);
    transformRef.current = {
      x: width / 2 - target.x * k,
      y: height / 2 - target.y * k,
      k,
    };
  }, []);

  const zoomBy = useCallback((factor: number) => {
    const container = containerRef.current;
    if (!container) return;
    const cx = container.clientWidth / 2;
    const cy = container.clientHeight / 2;
    const t = transformRef.current;
    const nextK = Math.min(Math.max(t.k * factor, 0.2), 4.5);
    const ratio = nextK / t.k;
    transformRef.current = {
      x: cx - (cx - t.x) * ratio,
      y: cy - (cy - t.y) * ratio,
      k: nextK,
    };
  }, []);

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
    setAgentFilter('');
    setTopicFilter('');
    setWorkspaceFilter('');
    setFromDate('');
    setToDate('');
    setQuery('');
    setDrillTrail([]);
    setEnabledTypes(new Set(ALL_NODE_TYPES));
  };

  // Build & run d3-force simulation + Canvas 2D render loop
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    // Preserve previous positions for smoother updates
    const prevPos = new Map(simNodesRef.current.map((n) => [n.id, { x: n.x, y: n.y }]));

    const degreeMap = new Map<string, number>();
    for (const e of visibleEdges) {
      degreeMap.set(e.source_id, (degreeMap.get(e.source_id) || 0) + 1);
      degreeMap.set(e.target_id, (degreeMap.get(e.target_id) || 0) + 1);
    }

    const simNodes: SimNode[] = visibleNodes.map((n, idx) => {
      const deg = degreeMap.get(n.id) || n.degree || 0;
      const weight = Math.max(n.mention_count || 1, 1) + deg * 1.4;
      const radius = Math.min(22, Math.max(6.5, 5.5 + Math.sqrt(weight) * 2.4));
      const angle = (idx / Math.max(visibleNodes.length, 1)) * Math.PI * 2;
      const prev = prevPos.get(n.id);
      return {
        id: n.id,
        data: n,
        degree: deg,
        radius,
        color: getNodeTypeStyle(n.node_type).color,
        x: prev ? prev.x : Math.cos(angle) * (90 + (idx % 6) * 28),
        y: prev ? prev.y : Math.sin(angle) * (90 + (idx % 6) * 28),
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
      .force('charge', forceManyBody<SimNode>().strength(fp.chargeStrength).distanceMax(460))
      .force('center', forceCenter(0, 0).strength(fp.centerStrength))
      .force(
        'collide',
        forceCollide<SimNode>().radius((d) => d.radius + fp.collisionPadding).iterations(2),
      )
      .alphaDecay(0.025);

    simRef.current = simulation;
    syncCanvasTelemetry();

    // Auto-fit once layout settles briefly
    const fitTimer = window.setTimeout(() => {
      if (simNodesRef.current.length > 0) {
        fitToScreen();
      }
    }, 420);

    // Render loop
    let animId = 0;
    const ctx = canvas.getContext('2d');

    const render = () => {
      animId = window.requestAnimationFrame(render);
      syncCanvasTelemetry();
      if (!ctx || !container) return;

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
      ctx.clearRect(0, 0, width, height);

      const { x: tx, y: ty, k } = transformRef.current;
      ctx.translate(tx, ty);
      ctx.scale(k, k);

      const activeId = hoveredIdRef.current || selectedIdRef.current;
      const q = searchQueryRef.current;

      // Determine neighbor set for active highlight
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

      // Draw edges
      for (const l of simLinksRef.current) {
        const s = l.source as SimNode;
        const t = l.target as SimNode;
        if (typeof s === 'string' || typeof t === 'string') continue;

        const isHighlighted = activeId !== null && (s.id === activeId || t.id === activeId);
        const dimmed = activeId !== null && !isHighlighted;

        ctx.beginPath();
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(t.x, t.y);
        ctx.lineWidth = isHighlighted ? Math.max(1.6, 1.8 / k) : Math.max(0.8, 1 / k);
        ctx.strokeStyle = isHighlighted
          ? 'rgba(56, 189, 248, 0.72)'
          : dimmed
            ? 'rgba(100, 116, 139, 0.08)'
            : 'rgba(148, 163, 184, 0.22)';
        ctx.stroke();

        // Edge relation label on hover/selection
        if (isHighlighted && l.relation && k > 0.45) {
          const mx = (s.x + t.x) / 2;
          const my = (s.y + t.y) / 2;
          const fontSize = Math.max(8.5, Math.min(11, 10 / Math.sqrt(k)));
          ctx.font = `500 ${fontSize}px Inter, system-ui, sans-serif`;
          const textW = ctx.measureText(l.relation).width;
          ctx.fillStyle = 'rgba(9, 13, 22, 0.88)';
          ctx.beginPath();
          ctx.roundRect(mx - textW / 2 - 4, my - fontSize / 2 - 2.5, textW + 8, fontSize + 5, 4);
          ctx.fill();
          ctx.strokeStyle = 'rgba(56, 189, 248, 0.35)';
          ctx.lineWidth = 0.75 / k;
          ctx.stroke();
          ctx.fillStyle = '#bae6fd';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(l.relation, mx, my);
        }
      }

      // Draw nodes
      for (const n of simNodesRef.current) {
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

        // Outer glow for selected, hovered, or query-matched nodes
        if (isSelected || isHovered || matchesQuery) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.radius + 6, 0, Math.PI * 2);
          ctx.fillStyle = isSelected
            ? 'rgba(34, 211, 238, 0.25)'
            : matchesQuery
              ? 'rgba(251, 191, 36, 0.25)'
              : 'rgba(148, 163, 184, 0.18)';
          ctx.fill();
        }

        // Core node circle
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
        ctx.globalAlpha = dimmed ? 0.18 : 1;
        ctx.fillStyle = n.color;
        ctx.fill();

        // Crisp ring border
        ctx.lineWidth = isSelected || isHovered ? 2.2 / Math.sqrt(k) : 1.1 / Math.sqrt(k);
        ctx.strokeStyle = isSelected ? '#f8fafc' : isHovered ? '#e2e8f0' : '#090d16';
        ctx.stroke();

        // Node label
        const showLabel =
          isSelected ||
          isHovered ||
          matchesQuery ||
          (activeId !== null && neighborIds.has(n.id)) ||
          (k > 0.72 && (n.radius >= 9.5 || simNodesRef.current.length <= 45));

        if (showLabel) {
          const label = n.data.name.length > 26 ? `${n.data.name.slice(0, 24)}…` : n.data.name;
          const fontSize = Math.max(9.5, Math.min(12, 11 / Math.sqrt(k)));
          ctx.font = `${isSelected || isHovered ? '600' : '500'} ${fontSize}px Inter, system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillStyle = isSelected || isHovered ? '#f8fafc' : '#cbd5e1';
          ctx.fillText(label, n.x, n.y + n.radius + 4);
        }

        ctx.globalAlpha = 1;
      }

      ctx.restore();
    };

    render();

    return () => {
      window.clearTimeout(fitTimer);
      window.cancelAnimationFrame(animId);
      simulation.stop();
    };
  }, [visibleNodes, visibleEdges, fitToScreen, syncCanvasTelemetry]);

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
    const hitPad = 4 / Math.max(transformRef.current.k, 0.5);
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

  // Pointer & wheel interactions
  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;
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

  const hasActiveFilters =
    category !== 'all' ||
    Boolean(agentFilter) ||
    Boolean(topicFilter) ||
    Boolean(workspaceFilter) ||
    Boolean(fromDate) ||
    Boolean(toDate) ||
    Boolean(rootNodeId) ||
    enabledTypes.size < ALL_NODE_TYPES.length;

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
    <div className="flex flex-col h-full w-full overflow-hidden">
      {/* Top Toolbar */}
      <header className="shrink-0 border-b border-slate-800/80 bg-[#0c111d]/90 backdrop-blur-md px-4 lg:px-5 py-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5 pl-10 lg:pl-0">
          <div className="flex items-center gap-3">
            <div>
              <h1 className="text-sm font-semibold text-slate-100 tracking-tight">
                Knowledge Graph
              </h1>
              <p className="text-[11px] text-slate-400">
                {visibleNodes.length} nodes · {visibleEdges.length} relations · Canvas 2D physics
              </p>
            </div>

            {/* Category Segmented Control */}
            <div
              className="inline-flex items-center rounded-lg bg-[#090d16] border border-slate-800 p-0.5"
              role="group"
              aria-label="Graph Category"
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
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                    category === cat.id
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-400/35'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Optional Workspace Quick Filter */}
            {workspaces.length > 0 && (
              <select
                value={workspaceFilter}
                onChange={(e) => setWorkspaceFilter(e.target.value)}
                data-testid="graph-workspace-filter"
                className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-cyan-500/60 max-w-[170px]"
                title="Filter by Workspace"
              >
                <option value="">All Workspaces</option>
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.project_name ? `${w.project_name} / ` : ''}
                    {w.name} ({w.machine_name})
                  </option>
                ))}
              </select>
            )}

            {/* Search/Highlight */}
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Highlight node..."
                className="w-40 sm:w-48 rounded-lg bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none pl-8 pr-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
              />
            </div>

            <button
              type="button"
              data-testid="toggle-force-controls"
              onClick={() => setShowForceControls((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors cursor-pointer ${
                showForceControls
                  ? 'bg-indigo-500/20 border-indigo-400/40 text-indigo-200'
                  : 'bg-[#111827] border-slate-800 text-slate-300 hover:bg-slate-800'
              }`}
            >
              <Sliders className="h-3.5 w-3.5" />
              <span>Forces</span>
            </button>

            <button
              type="button"
              onClick={() => setShowFilters((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors cursor-pointer ${
                showFilters || agentFilter || topicFilter || fromDate || toDate || workspaceFilter
                  ? 'bg-cyan-500/15 border-cyan-400/35 text-cyan-200'
                  : 'bg-[#111827] border-slate-800 text-slate-300 hover:bg-slate-800'
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>Filters</span>
            </button>

            <div className="inline-flex items-center rounded-lg bg-[#111827] border border-slate-800 p-0.5">
              <button
                type="button"
                onClick={() => zoomBy(1.25)}
                className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
                title="Zoom in"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => zoomBy(0.8)}
                className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
                title="Zoom out"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={fitToScreen}
                className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
                title="Fit to screen"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void fetchGraph()}
                className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
                title="Refresh graph"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>
        </div>

        {/* Collapsible Filter Row */}
        {showFilters && (
          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800/70">
            <select
              value={agentFilter}
              onChange={(e) => setAgentFilter(e.target.value)}
              className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-cyan-500/60"
            >
              <option value="">All Agents</option>
              {KNOWN_AGENTS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>

            <select
              value={topicFilter}
              onChange={(e) => setTopicFilter(e.target.value)}
              className="rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-cyan-500/60"
            >
              <option value="">All Topics</option>
              {topics.map((t) => (
                <option key={t.id} value={t.slug || t.name}>
                  {t.name}
                </option>
              ))}
            </select>

            <div className="inline-flex items-center gap-1.5 text-xs text-slate-400">
              <span>From</span>
              <input
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                className="rounded-lg bg-[#090d16] border border-slate-800 px-2 py-1 text-xs text-slate-200"
              />
              <span>To</span>
              <input
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                className="rounded-lg bg-[#090d16] border border-slate-800 px-2 py-1 text-xs text-slate-200"
              />
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleResetAllFilters}
                className="text-xs text-cyan-300 hover:text-cyan-200 px-2 py-1 cursor-pointer"
              >
                Reset Filters
              </button>
            )}
          </div>
        )}

        {/* Drill-Down Breadcrumb Bar */}
        {drillTrail.length > 0 && (
          <div
            data-testid="drill-breadcrumb-bar"
            className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/70"
          >
            <div className="flex flex-wrap items-center gap-1 text-xs">
              <button
                type="button"
                onClick={handleBackToFullGraph}
                className="px-2 py-0.5 rounded-md bg-slate-800/80 hover:bg-slate-700 text-cyan-300 font-medium cursor-pointer"
              >
                Full Graph
              </button>
              {drillTrail.map((step, idx) => {
                const isLast = idx === drillTrail.length - 1;
                return (
                  <span key={`${step.id}-${idx}`} className="inline-flex items-center gap-1">
                    <ChevronRight className="h-3.5 w-3.5 text-slate-600" />
                    <button
                      type="button"
                      onClick={() => {
                        setDrillTrail((prev) => prev.slice(0, idx + 1));
                        void openInspector(step.id);
                      }}
                      className={`px-2 py-0.5 rounded-md text-xs transition-colors cursor-pointer ${
                        isLast
                          ? 'bg-cyan-500/20 border border-cyan-400/35 text-cyan-200 font-semibold'
                          : 'bg-slate-800/50 hover:bg-slate-800 text-slate-300'
                      }`}
                    >
                      {step.name}
                      <span className="ml-1 text-[10px] text-slate-400">({step.hops}h)</span>
                    </button>
                  </span>
                );
              })}
            </div>
            <button
              type="button"
              onClick={handleBackToFullGraph}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] font-medium text-slate-200 cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Back to Full Graph</span>
            </button>
          </div>
        )}

        {/* Node type legend / toggles */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          <Layers className="h-3.5 w-3.5 text-slate-500 shrink-0 mr-0.5" />
          {ALL_NODE_TYPES.map((type) => {
            const style = NODE_TYPE_STYLES[type];
            const active = enabledTypes.has(type);
            return (
              <button
                key={type}
                type="button"
                onClick={() => toggleNodeType(type)}
                className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium transition-all cursor-pointer shrink-0 ${
                  active
                    ? `${style.bg} ${style.border} ${style.text}`
                    : 'bg-slate-900/60 border-slate-800/80 text-slate-500 opacity-60 hover:opacity-100'
                }`}
              >
                <span
                  className="h-2 w-2 rounded-full shrink-0"
                  style={{ backgroundColor: active ? style.color : '#475569' }}
                />
                <span>{style.label}</span>
              </button>
            );
          })}
        </div>
      </header>

      {/* Main Canvas + Inspector */}
      <div className="relative flex-1 overflow-hidden neural-grid" ref={containerRef}>
        {isTrulyEmptyUnfiltered ? (
          <div className="absolute inset-0 flex items-center justify-center p-6">
            <div className="max-w-lg w-full rounded-2xl bg-[#111827]/90 backdrop-blur-md border border-slate-800 p-8 text-center shadow-2xl">
              <div className="mx-auto h-12 w-12 rounded-2xl bg-gradient-to-br from-cyan-500/20 to-indigo-500/20 border border-cyan-400/30 flex items-center justify-center mb-4">
                <Sparkles className="h-6 w-6 text-cyan-300" />
              </div>
              <h2 className="text-base font-semibold text-slate-100">
                Your Neural Memory Graph is Empty
              </h2>
              <p className="text-xs text-slate-400 mt-2 leading-relaxed">
                Store turns from ChatGPT, Claude, Antigravity, Grok, or Cursor via MCP, import
                existing chat exports, or seed a realistic cross-agent sample conversation in one
                click.
              </p>
              <div className="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
                <button
                  type="button"
                  disabled={seeding}
                  onClick={handleLoadSample}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-slate-950 font-semibold text-xs px-4 py-2.5 transition-colors cursor-pointer"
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
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-medium text-xs px-4 py-2.5 transition-colors cursor-pointer"
                >
                  <Upload className="h-4 w-4 text-cyan-300" />
                  <span>Import Conversations</span>
                </button>
              </div>
            </div>
          </div>
        ) : isFilteredEmpty ? (
          <div className="absolute inset-0 flex items-center justify-center p-6">
            <div className="max-w-md w-full rounded-2xl bg-[#111827]/95 backdrop-blur-md border border-slate-800 p-6 text-center shadow-2xl space-y-3">
              <h2 className="text-sm font-semibold text-slate-100">
                No graph nodes match active filters
              </h2>
              <p className="text-xs text-slate-400 leading-relaxed">
                {category === 'code'
                  ? 'No code files or AST symbols matched the current workspace/filter selection.'
                  : 'Try relaxing the category, agent, topic, workspace, or node type filters.'}
              </p>
              <div className="pt-2 flex items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={handleResetAllFilters}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs px-4 py-2 transition-colors cursor-pointer"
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
              className="block w-full h-full cursor-grab active:cursor-grabbing touch-none"
            />

            {/* Floating Force Controls Panel */}
            {showForceControls && (
              <div
                data-testid="force-controls-panel"
                className="absolute top-3 left-3 z-20 w-72 rounded-2xl bg-[#0e1422]/95 backdrop-blur-xl border border-slate-700/80 p-4 shadow-2xl space-y-3.5"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Sliders className="h-3.5 w-3.5 text-indigo-300" />
                    <h3 className="text-xs font-semibold text-slate-100">Force Simulation</h3>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={resetForceParams}
                      className="text-[11px] font-medium text-cyan-300 hover:text-cyan-200 px-1.5 py-0.5 rounded hover:bg-slate-800 cursor-pointer"
                    >
                      Reset Forces
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowForceControls(false)}
                      className="p-1 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div className="space-y-3 text-[11px]">
                  <label className="block space-y-1">
                    <div className="flex items-center justify-between text-slate-300">
                      <span>Charge Repulsion</span>
                      <span className="font-mono text-cyan-300">{forceParams.chargeStrength}</span>
                    </div>
                    <input
                      type="range"
                      data-testid="force-slider-charge"
                      min={-800}
                      max={-20}
                      step={10}
                      value={forceParams.chargeStrength}
                      onChange={(e) => updateForceParam('chargeStrength', Number(e.target.value))}
                      className="w-full accent-cyan-400 cursor-pointer"
                    />
                  </label>

                  <label className="block space-y-1">
                    <div className="flex items-center justify-between text-slate-300">
                      <span>Link Distance</span>
                      <span className="font-mono text-cyan-300">{forceParams.linkDistance}px</span>
                    </div>
                    <input
                      type="range"
                      data-testid="force-slider-link-distance"
                      min={30}
                      max={260}
                      step={5}
                      value={forceParams.linkDistance}
                      onChange={(e) => updateForceParam('linkDistance', Number(e.target.value))}
                      className="w-full accent-cyan-400 cursor-pointer"
                    />
                  </label>

                  <label className="block space-y-1">
                    <div className="flex items-center justify-between text-slate-300">
                      <span>Link Strength</span>
                      <span className="font-mono text-cyan-300">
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
                      className="w-full accent-cyan-400 cursor-pointer"
                    />
                  </label>

                  <label className="block space-y-1">
                    <div className="flex items-center justify-between text-slate-300">
                      <span>Center Gravity</span>
                      <span className="font-mono text-cyan-300">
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
                      className="w-full accent-cyan-400 cursor-pointer"
                    />
                  </label>

                  <label className="block space-y-1">
                    <div className="flex items-center justify-between text-slate-300">
                      <span>Collision Padding</span>
                      <span className="font-mono text-cyan-300">{forceParams.collisionPadding}px</span>
                    </div>
                    <input
                      type="range"
                      data-testid="force-slider-collide"
                      min={0}
                      max={36}
                      step={1}
                      value={forceParams.collisionPadding}
                      onChange={(e) => updateForceParam('collisionPadding', Number(e.target.value))}
                      className="w-full accent-cyan-400 cursor-pointer"
                    />
                  </label>
                </div>
              </div>
            )}

            {/* Hover Tooltip */}
            {hoveredNode && (
              <div
                className="pointer-events-none absolute z-20 max-w-xs rounded-xl bg-[#111827]/95 backdrop-blur-md border border-slate-700/80 px-3 py-2 shadow-xl"
                style={{
                  left: Math.min(hoveredNode.x + 14, (containerRef.current?.clientWidth || 600) - 240),
                  top: Math.max(hoveredNode.y - 12, 12),
                }}
              >
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-slate-100 truncate">
                    {hoveredNode.node.data.name}
                  </span>
                  <NodeTypeBadge nodeType={hoveredNode.node.data.node_type} />
                </div>
                {hoveredNode.node.data.description && (
                  <p className="text-[11px] text-slate-400 mt-1 line-clamp-2">
                    {hoveredNode.node.data.description}
                  </p>
                )}
                <div className="mt-1.5 flex items-center gap-3 text-[10px] text-slate-500">
                  <span>{hoveredNode.node.data.mention_count || 1} mentions</span>
                  <span>{hoveredNode.node.degree} links</span>
                  <span className="text-cyan-400">Click to inspect</span>
                </div>
              </div>
            )}

            {/* Loading Pill */}
            {loading && (
              <div
                className={`absolute ${showForceControls ? 'bottom-3 left-3' : 'top-3 left-3'} z-10 inline-flex items-center gap-2 rounded-lg bg-[#111827]/90 border border-slate-800 px-3 py-1.5 text-xs text-slate-300`}
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-400" />
                <span>Syncing graph...</span>
              </div>
            )}
          </>
        )}

        {/* Slide-Over Node Inspector Drawer */}
        {selectedNodeId && (
          <aside
            data-testid="graph-node-inspector"
            className="absolute top-0 right-0 bottom-0 z-30 w-full max-w-sm bg-[#0e1422]/96 backdrop-blur-xl border-l border-slate-800 shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="flex items-start justify-between gap-3 px-4 py-3.5 border-b border-slate-800/80">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <NodeTypeBadge nodeType={inspector?.node.node_type} size="sm" />
                  {inspector?.node.mention_count !== undefined && (
                    <span className="text-[11px] text-slate-400">
                      {inspector.node.mention_count} mentions
                    </span>
                  )}
                </div>
                <h3 className="text-sm font-semibold text-slate-100 mt-1.5 break-words">
                  {inspector?.node.name || 'Loading node...'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedNodeId(null);
                  setInspector(null);
                }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-5">
              {inspectorLoading ? (
                <div className="flex items-center justify-center py-12 text-xs text-slate-400 gap-2">
                  <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
                  <span>Loading node neighborhood...</span>
                </div>
              ) : inspector ? (
                <>
                  {/* Subgraph Drill-Down Controls */}
                  <div className="rounded-xl bg-[#111827] border border-slate-800/80 p-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        Subgraph Drill-Down
                      </span>
                      <select
                        aria-label="Subgraph hops"
                        data-testid="drill-hops-select"
                        value={drillHops}
                        onChange={(e) => setDrillHops(Number(e.target.value))}
                        className="rounded-md bg-[#090d16] border border-slate-700 px-2 py-0.5 text-[11px] text-slate-200 focus:outline-none focus:border-cyan-500/60"
                      >
                        <option value={1}>1 hop</option>
                        <option value={2}>2 hops</option>
                        <option value={3}>3 hops</option>
                      </select>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        data-testid="drill-focus-subgraph"
                        onClick={() =>
                          handleFocusSubgraph(inspector.node.id, inspector.node.name, drillHops)
                        }
                        className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/35 px-2.5 py-1.5 text-[11px] font-semibold text-cyan-200 transition-colors cursor-pointer"
                      >
                        <Focus className="h-3.5 w-3.5" />
                        <span>Focus Subgraph</span>
                      </button>
                      <button
                        type="button"
                        data-testid="drill-expand-neighbors"
                        disabled={expandingNeighbors}
                        onClick={() => void handleExpandNeighbors(inspector.node.id)}
                        className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-60 border border-slate-700 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 transition-colors cursor-pointer"
                      >
                        {expandingNeighbors ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-400" />
                        ) : (
                          <GitBranchPlus className="h-3.5 w-3.5 text-cyan-300" />
                        )}
                        <span>Expand Neighbors</span>
                      </button>
                    </div>
                  </div>

                  {/* Description */}
                  {inspector.node.description && (
                    <div>
                      <h4 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
                        Description
                      </h4>
                      <p className="text-xs text-slate-300 leading-relaxed bg-[#111827] border border-slate-800/80 rounded-xl p-3">
                        {inspector.node.description}
                      </p>
                    </div>
                  )}

                  {/* Code File & AST Symbols Inspector Block */}
                  {(inspector.code_file ||
                    (inspector.code_symbols && inspector.code_symbols.length > 0)) && (
                    <div data-testid="inspector-code-context" className="space-y-2.5">
                      <h4 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                        <Code2 className="h-3.5 w-3.5 text-cyan-400" />
                        <span>Code Context</span>
                      </h4>

                      {inspector.code_file && (
                        <div className="rounded-xl bg-[#090d16] border border-slate-800 overflow-hidden">
                          <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-800/80 bg-[#111827]">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <FileCode2 className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                              <span className="font-mono text-[11px] text-slate-200 truncate">
                                {inspector.code_file.file_path}
                              </span>
                            </div>
                            <span className="text-[10px] text-slate-400 shrink-0">
                              {inspector.code_file.language} · {inspector.code_file.line_count}L
                            </span>
                          </div>
                          <pre className="p-3 text-[11px] font-mono text-slate-300 overflow-x-auto max-h-48 leading-relaxed">
                            {inspector.code_file.content_preview}
                          </pre>
                        </div>
                      )}

                      {inspector.code_symbols && inspector.code_symbols.length > 0 && (
                        <div className="rounded-xl bg-[#111827] border border-slate-800/80 divide-y divide-slate-800/60 max-h-52 overflow-y-auto">
                          {inspector.code_symbols.map((sym) => (
                            <div key={sym.id} className="px-3 py-2 space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] font-mono font-semibold text-lime-300 truncate">
                                  {sym.qualified_name}
                                </span>
                                <span className="text-[10px] text-slate-400 shrink-0">
                                  {sym.symbol_kind} · L{sym.start_line}-{sym.end_line}
                                </span>
                              </div>
                              {sym.signature && (
                                <div className="text-[10px] font-mono text-slate-400 truncate">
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
                        <h4 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
                          Properties
                        </h4>
                        <div className="rounded-xl bg-[#111827] border border-slate-800/80 divide-y divide-slate-800/60">
                          {Object.entries(inspector.node.properties).map(([k, v]) => (
                            <div
                              key={k}
                              className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                            >
                              <span className="text-slate-400 font-mono text-[11px]">{k}</span>
                              <span className="text-slate-200 text-right truncate max-w-[180px]">
                                {typeof v === 'string' ? v : JSON.stringify(v)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                  {/* Connected Neighbors */}
                  <div>
                    <h4 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-2">
                      Connected Neighbors ({inspector.neighbors.length})
                    </h4>
                    {inspector.neighbors.length === 0 ? (
                      <p className="text-xs text-slate-500">No direct neighbors.</p>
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
                                focusNode(nb.id);
                                if (drillTrail.length > 0) {
                                  handleFocusSubgraph(nb.id, nb.name, drillHops);
                                } else {
                                  void openInspector(nb.id);
                                }
                              }}
                              className="w-full flex items-center justify-between gap-2 rounded-xl bg-[#111827] hover:bg-slate-800/80 border border-slate-800/80 px-3 py-2 text-left transition-colors cursor-pointer"
                            >
                              <div className="min-w-0">
                                <div className="text-xs font-medium text-slate-200 truncate">
                                  {nb.name}
                                </div>
                                <div className="flex items-center gap-1.5 mt-0.5">
                                  <NodeTypeBadge nodeType={nb.node_type} />
                                  {rel?.relation && (
                                    <span className="text-[10px] text-cyan-400 font-mono truncate">
                                      {rel.relation}
                                    </span>
                                  )}
                                </div>
                              </div>
                              <ArrowRight className="h-3.5 w-3.5 text-slate-500 shrink-0" />
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Evidence Memories */}
                  <div>
                    <h4 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-2">
                      Evidence Memories ({inspector.evidence_memories.length})
                    </h4>
                    {inspector.evidence_memories.length === 0 ? (
                      <p className="text-xs text-slate-500">No linked memory evidence yet.</p>
                    ) : (
                      <div className="space-y-2">
                        {inspector.evidence_memories.map((mem) => (
                          <div
                            key={mem.id}
                            className="rounded-xl bg-[#111827] border border-slate-800/80 p-3 space-y-2"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <AgentBadge agent={mem.source_agent} size="xs" />
                              <span className="text-[10px] text-slate-500">
                                {formatRelativeTime(mem.created_at)}
                              </span>
                            </div>
                            <p className="text-xs text-slate-300 leading-relaxed line-clamp-3">
                              {mem.summary || mem.content}
                            </p>
                            {mem.thread_id && (
                              <button
                                type="button"
                                onClick={() => onOpenThread(mem.thread_id)}
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-cyan-300 hover:text-cyan-200 cursor-pointer"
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
    </div>
  );
}
