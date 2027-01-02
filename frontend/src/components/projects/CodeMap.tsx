import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { forceX, forceY, forceCollide, forceLink, forceManyBody, forceSimulation, type SimulationNodeDatum } from 'd3-force';
import { LocateFixed, Minus, Plus } from 'lucide-react';
import type { CodeAnalysis, CodeNode } from '../../types/intelligence';

const palette = ['#64748b', '#7775ee', '#10a896', '#d58432', '#448bdd', '#cd5c97', '#76a336'];
export function communityColor(group: number) {
  return group ? palette[(group - 1) % (palette.length - 1) + 1] : palette[0];
}

type Point = SimulationNodeDatum & { id: string; x: number; y: number };
const W = 760;
const H = 480;

function layout(data: CodeAnalysis) {
  const points: Point[] = data.nodes.map((node, i) => {
    const angle = i * 2.399963;
    return { id: node.id, x: 14 * Math.sqrt(i) * Math.cos(angle), y: 14 * Math.sqrt(i) * Math.sin(angle) };
  });
  const byId = new Map(points.map(p => [p.id, p]));
  const columns = Math.max(...data.nodes.map(n => n.depth)) + 1;
  // Directed analyses read left to right. Dense trees and isolated files use a force layout.
  const layered = ['impact', 'dependencies', 'trace', 'changes'].includes(data.mode) && columns > 1 && points.length < 25;
  if (layered) {
    for (let depth = 0; depth < columns; depth++) {
      const layer = data.nodes.filter(n => n.depth === depth);
      layer.forEach((node, row) => {
        const p = byId.get(node.id)!;
        const col = data.mode === 'impact' || data.mode === 'changes' ? columns - depth - 1 : depth;
        p.x = 88 + (W - 176) * col / (columns - 1);
        p.y = 18 + (H - 52) * (row + 1) / (layer.length + 1);
      });
    }
  } else if (points.length > 0) {
    // Copy links, since d3 mutates the endpoints. Keep the API response serializable for export.
    const links = data.edges.map(e => ({ source: e.source, target: e.target }));
    const focus = byId.get(data.focus || '');
    if (focus) { focus.fx = 0; focus.fy = 0; }
    const simulation = forceSimulation(points)
      .force('x', forceX<Point>(0).strength(.07))
      .force('y', forceY<Point>(0).strength(.12))
      .force('repel', forceManyBody<Point>().strength(-650))
      .force('edges', forceLink<Point, typeof links[number]>(links).id(d => d.id).distance(105))
      .force('separate', forceCollide<Point>(40)).stop();
    simulation.tick(110);
    const xs = points.map(p => p.x);
    const ys = points.map(p => p.y);
    function fit(value: number, values: number[], size: number, pad: number) {
      const min = Math.min(...values);
      const max = Math.max(...values);
      return size / 2 + (value - (min + max) / 2) * (size - 2 * pad) / Math.max(250, max - min);
    }
    points.forEach(point => {
      point.x = fit(point.x, xs, W, 82);
      point.y = fit(point.y, ys, H, 64) - 8;
    });
  }
  return byId;
}

function radius(node: CodeNode, focus: string | null) {
  return node.id === focus ? 14 : Math.min(13, 7 + Math.sqrt(node.degree) * 1.5);
}

interface MapProps {
  data: CodeAnalysis;
  selected?: string;
  select: (node: CodeNode) => void;
}

const initial = { x: 0, y: 0, zoom: 1 };

export function CodeMap({ data, selected, select }: MapProps) {
  const marker = useId();
  const svg = useRef<SVGSVGElement>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setScale(Math.min(2.25, Math.max(.85, W / width, H / height)));
    });
    observer.observe(svg.current!);
    return () => observer.disconnect();
  }, []);
  const [camera, setCamera] = useState(initial);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [hover, setHover] = useState('');
  const points = useMemo(() => layout(data), [data]);
  const nodes = new Map(data.nodes.map(n => [n.id, n]));
  const active = hover || selected;
  const highlighted = new Set(active ? [active] : []);
  const priority = [...data.nodes].sort((a, b) => {
    const weight = (n: CodeNode) => n.id === active ? Infinity : n.id === data.focus ? 1e6 : n.degree;
    return weight(b) - weight(a);
  });
  const endpoints = new Set(data.edges.map(edge => edge.source + edge.target));
  const drawn = new Set<string>();
  const font = 13 * scale / camera.zoom;
  const labels = new Set<string>();
  const occupied: Array<{ x: number; y: number; half: number }> = [];
  for (const node of priority) {
    const { x, y } = points.get(node.id)!;
    const half = Math.min(18, node.name.length) * font * .31;
    const labelY = y + radius(node, data.focus) + 5 + font * .6;
    if (node.id !== active && (x - half < 0 || x + half > W) && camera.zoom <= 1) continue;
    if (node.id !== active && data.nodes.some(other => {
      const p = points.get(other.id)!;
      return other.id !== node.id && Math.abs(p.x - x) < half + 14 && Math.abs(p.y - labelY) < 12 + font * .55;
    })) continue;
    if (occupied.some(p => Math.abs(p.y - y) < font * 1.5 && Math.abs(p.x - x) < p.half + half + 5)) continue;
    occupied.push({ x, y, half });
    labels.add(node.id);
  }
  const zoom = (factor: number) => setCamera(c => ({ ...c, zoom: Math.max(.5, Math.min(4, c.zoom * factor)) }));
  return (
    <div className="ci-map neural-grid">
      <svg ref={svg} viewBox={`0 0 ${W} ${H}`} aria-label="Directed code relationships" role="group"
        onPointerDown={e => {
          if (e.button !== 0 || (e.target as Element).closest('[role=button]')) return;
          drag.current = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => {
          if (!drag.current) return;
          const ratio = Math.max(W / e.currentTarget.clientWidth, H / e.currentTarget.clientHeight);
          const dx = (e.clientX - drag.current.x) * ratio;
          const dy = (e.clientY - drag.current.y) * ratio;
          drag.current = { x: e.clientX, y: e.clientY };
          setCamera(c => ({ ...c, x: c.x + dx, y: c.y + dy }));
        }}
        onLostPointerCapture={() => { drag.current = null; }}>
        <defs>
          <marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0,0 L6,3 L0,6 Z" fill="var(--text-muted)" />
          </marker>
        </defs>
        <g transform={`translate(${W/2 + camera.x} ${H/2 + camera.y}) scale(${camera.zoom}) translate(${-W/2} ${-H/2})`}>
          {data.edges.map((edge, i) => {
            const { source: a, target: b } = edge;
            const from = points.get(a)!;
            const to = points.get(b)!;
            const angle = Math.atan2(to.y - from.y, to.x - from.x);
            const margin = radius(nodes.get(b)!, data.focus) + 4;
            const connected = a === active || b === active;
            if (connected) { highlighted.add(a); highlighted.add(b); }
            // Separate parallel calls and imports instead of painting over the same line.
            const bend = drawn.has(a + b) ? 32 : endpoints.has(b + a) ? 15 : 0;
            drawn.add(a + b);
            const midX = (from.x + to.x) / 2 - bend * Math.sin(angle);
            const midY = (from.y + to.y) / 2 + bend * Math.cos(angle);
            const tangent = Math.atan2(to.y - midY, to.x - midX);
            const endX = to.x - margin * Math.cos(tangent);
            const endY = to.y - margin * Math.sin(tangent);
            return <path key={i} fill="none" d={`M${from.x},${from.y} Q${midX},${midY} ${endX},${endY}`}
              stroke={connected ? 'var(--accent)' : 'var(--text-muted)'} strokeWidth={connected ? 2 : 1.35}
              strokeDasharray={edge.confidence === 'inferred' ? '5 4' : undefined}
              opacity={active ? connected ? 1 : .15 : .6} markerEnd={`url(#${marker})`}>
              <title>{nodes.get(a)?.name} {edge.relation} {nodes.get(b)?.name} · {edge.evidence}</title>
            </path>;
          })}
          {data.nodes.map(node => {
            const { x, y } = points.get(node.id)!;
            const r = radius(node, data.focus);
            const color = node.change === 'deleted' ? 'var(--danger)' : communityColor(node.community);
            const focused = node.id === active || node.id === data.focus;
            return <g key={node.id} transform={`translate(${x} ${y})`} role="button" tabIndex={0}
              aria-label={`Inspect ${node.name} in ${node.path}`} aria-pressed={node.id === selected}
              onPointerEnter={() => setHover(node.id)} onPointerLeave={() => setHover('')}
              onFocus={() => setHover(node.id)} onBlur={() => setHover('')}
              onClick={() => select(node)} onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(node); }
              }} opacity={active && !highlighted.has(node.id) ? .4 : 1}>
              <title>{node.path}{node.line ? `:${node.line} · ${node.name}` : ''}</title>
              <circle r={r + 6} fill={color} opacity={focused ? .23 : .1} />
              {focused && <circle r={r + 4} fill="none" stroke={color} strokeWidth={2} />}
              <circle r={r} fill={color} stroke="var(--bg-surface)" strokeWidth={2} />
              {node.change && node.change !== 'deleted' && data.base_snapshot_id && <circle r={4} cx={r} cy={-r} fill="var(--warning)" />}
              {labels.has(node.id) && <text y={r + 5 + font} fontSize={font} textAnchor="middle"
                style={{ paintOrder: 'stroke' }} fontWeight={focused ? 650 : 500}
                fill="var(--text-primary)" stroke="var(--bg-canvas)" strokeWidth={font * .3}>
                {node.name.length > 18 ? node.name.slice(0, 17) + '…' : node.name}
              </text>}
            </g>;
          })}
        </g>
      </svg>
      <div className="ci-zoom ui-card">
        <button aria-label="Zoom out" className="ui-btn-ghost" onClick={() => zoom(.8)}><Minus size={15}/></button>
        <button aria-label="Reset graph position" className="ui-btn-ghost" onClick={() => setCamera(initial)}><LocateFixed size={15}/></button>
        <button aria-label="Zoom in" className="ui-btn-ghost" onClick={() => zoom(1.25)}><Plus size={15}/></button>
      </div>
      <div className="ci-key"><i />Direct or resolved <i />Inferred
        {data.mode === 'changes' && <span><b />Changed</span>}
      </div>
    </div>
  );
}
