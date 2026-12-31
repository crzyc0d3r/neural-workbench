import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Database,
  MessagesSquare,
  Network,
  GitBranch,
  Cpu,
  RefreshCw,
  Radio,
  Folder,
  Loader2,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatNumber, formatRelativeTime, getAgentMeta } from '../lib/agents';
import type { ActivityEventDto, AnalyticsResponse, StatusResponse } from '../types/api';
import type { WsStatus } from '../hooks/useBrainSocket';
import { AgentBadge } from '../components/AgentBadge';

interface AnalyticsViewProps {
  refreshSignal: number;
  liveEvents: ActivityEventDto[];
  wsStatus: WsStatus;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
}

export function AnalyticsView({
  refreshSignal,
  liveEvents,
  wsStatus,
  onNotify,
}: AnalyticsViewProps) {
  const [analytics, setAnalytics] = useState<AnalyticsResponse | null>(null);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [hoveredDayIdx, setHoveredDayIdx] = useState<number | null>(null);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    try {
      const [an, st] = await Promise.all([api.getAnalytics(), api.getStatus()]);
      setAnalytics(an);
      setStatus(st);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load analytics');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll, refreshSignal]);

  // Merge live WS events with server recent_activity (deduplicated)
  const mergedActivity = useMemo(() => {
    const combined = [...liveEvents, ...(analytics?.recent_activity || [])];
    const seen = new Set<string>();
    const out: ActivityEventDto[] = [];
    for (const ev of combined) {
      const key = ev.id !== undefined ? `id:${ev.id}` : `${ev.event_type}:${ev.created_at}:${ev.summary}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(ev);
      if (out.length >= 40) break;
    }
    return out;
  }, [liveEvents, analytics]);

  const totalMemories = status?.counts.memories ?? analytics?.totals.memories ?? 0;
  const totalThreads = status?.counts.threads ?? analytics?.totals.threads ?? 0;
  const totalNodes = status?.counts.nodes ?? analytics?.totals.nodes ?? 0;
  const totalEdges = status?.counts.edges ?? analytics?.totals.edges ?? 0;
  const readyEmb =
    status?.queue.ready_memories ??
    analytics?.embedding_health?.ready_memories ??
    analytics?.embedding_health?.ready ??
    0;
  const pendingEmb =
    (status?.queue.pending_memories ??
      analytics?.embedding_health?.pending_memories ??
      analytics?.embedding_health?.pending ??
      0) + (status?.queue.pending_nodes ?? analytics?.embedding_health?.pending_nodes ?? 0);

  const byAgent = analytics?.by_agent || [];
  const maxAgentTurns = Math.max(1, ...byAgent.map((a) => a.turns || 0));

  const byDate = (analytics?.by_date || []).slice(-30);
  const maxDailyTurns = Math.max(1, ...byDate.map((d) => d.turns || 0));

  const topTopics = analytics?.top_topics || [];
  const maxTopicTurns = Math.max(1, ...topTopics.map((t) => t.turns || 0));

  // Build SVG polyline path for sparkline overlay
  const sparklinePoints = useMemo(() => {
    if (byDate.length === 0) return '';
    const w = 600;
    const h = 150;
    const step = w / Math.max(byDate.length, 1);
    return byDate
      .map((d, i) => {
        const x = i * step + step / 2;
        const y = h - 10 - (d.turns / maxDailyTurns) * (h - 24);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  }, [byDate, maxDailyTurns]);

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <header className="shrink-0 border-b border-slate-800/80 bg-[#0c111d]/90 px-4 lg:px-6 py-3.5 flex items-center justify-between gap-3">
        <div className="pl-10 lg:pl-0">
          <h1 className="text-sm font-semibold text-slate-100">Analytics & Telemetry</h1>
          <p className="text-[11px] text-slate-400">
            Cross-agent volume, DiskANN embedding health, and real-time WebSocket stream
          </p>
        </div>
        <button
          type="button"
          onClick={() => void fetchAll()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#111827] border border-slate-800 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </header>

      <div className="flex-1 overflow-y-auto p-4 lg:p-6 space-y-6">
        {loading && !analytics && !status ? (
          <div className="flex items-center justify-center py-20 gap-2 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
            <span>Loading telemetry...</span>
          </div>
        ) : (
          <>
            {/* KPI Cards */}
            <section className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3.5">
              <div className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-1.5">
                <div className="flex items-center justify-between text-slate-400">
                  <span className="text-[11px] font-medium">Total Memories</span>
                  <Database className="h-4 w-4 text-cyan-400" />
                </div>
                <div className="text-2xl font-bold text-slate-50 tracking-tight">
                  {formatNumber(totalMemories)}
                </div>
                <div className="text-[10px] text-slate-500">
                  {formatNumber(analytics?.totals.tokens ?? 0)} est. tokens
                </div>
              </div>

              <div className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-1.5">
                <div className="flex items-center justify-between text-slate-400">
                  <span className="text-[11px] font-medium">Threads</span>
                  <MessagesSquare className="h-4 w-4 text-emerald-400" />
                </div>
                <div className="text-2xl font-bold text-slate-50 tracking-tight">
                  {formatNumber(totalThreads)}
                </div>
                <div className="text-[10px] text-slate-500">
                  {formatNumber(status?.counts.topics ?? analytics?.totals.topics ?? 0)} topics
                </div>
              </div>

              <div className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-1.5">
                <div className="flex items-center justify-between text-slate-400">
                  <span className="text-[11px] font-medium">Graph Nodes</span>
                  <Network className="h-4 w-4 text-violet-400" />
                </div>
                <div className="text-2xl font-bold text-slate-50 tracking-tight">
                  {formatNumber(totalNodes)}
                </div>
                <div className="text-[10px] text-slate-500">Entities & decisions</div>
              </div>

              <div className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-1.5">
                <div className="flex items-center justify-between text-slate-400">
                  <span className="text-[11px] font-medium">Graph Edges</span>
                  <GitBranch className="h-4 w-4 text-amber-400" />
                </div>
                <div className="text-2xl font-bold text-slate-50 tracking-tight">
                  {formatNumber(totalEdges)}
                </div>
                <div className="text-[10px] text-slate-500">Cross-memory links</div>
              </div>

              <div className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-1.5 col-span-2 md:col-span-1">
                <div className="flex items-center justify-between text-slate-400">
                  <span className="text-[11px] font-medium">Embeddings</span>
                  <Cpu className="h-4 w-4 text-sky-400" />
                </div>
                <div className="flex items-baseline gap-2">
                  <span className="text-2xl font-bold text-emerald-300 tracking-tight">
                    {formatNumber(readyEmb)}
                  </span>
                  <span className="text-xs font-medium text-amber-300">
                    / {pendingEmb} pending
                  </span>
                </div>
                <div className="flex items-center justify-between gap-1.5 text-[10px] font-mono text-slate-500">
                  <span className="truncate">{status?.embedding_model || 'BAAI/bge-small-en-v1.5'}</span>
                  <span className="px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 uppercase shrink-0">
                    {status?.embedding_device || analytics?.embedding_health?.device || 'cpu'}
                  </span>
                </div>
              </div>
            </section>

            {/* Charts Row: Daily Activity + Agent Breakdown */}
            <section className="grid grid-cols-1 xl:grid-cols-12 gap-5">
              {/* Daily Activity SVG Bar + Sparkline */}
              <div className="xl:col-span-7 rounded-2xl bg-[#111827] border border-slate-800/90 p-5 flex flex-col justify-between">
                <div className="flex items-center justify-between gap-2 mb-4">
                  <div>
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                      Daily Memory Activity
                    </h2>
                    <p className="text-[11px] text-slate-500">Turns stored over recent days</p>
                  </div>
                  {hoveredDayIdx !== null && byDate[hoveredDayIdx] && (
                    <div className="text-xs font-mono text-cyan-300 bg-cyan-500/10 border border-cyan-500/25 px-2.5 py-1 rounded-lg">
                      {byDate[hoveredDayIdx].date.slice(0, 10)}: {byDate[hoveredDayIdx].turns} turns ·{' '}
                      {formatNumber(byDate[hoveredDayIdx].tokens)} tok
                    </div>
                  )}
                </div>

                {byDate.length === 0 ? (
                  <div className="h-44 flex items-center justify-center text-xs text-slate-500">
                    No daily activity data yet.
                  </div>
                ) : (
                  <div className="w-full">
                    <svg
                      viewBox="0 0 600 165"
                      className="w-full h-44 overflow-visible"
                      onMouseLeave={() => setHoveredDayIdx(null)}
                    >
                      {/* Horizontal grid lines */}
                      {[0.25, 0.5, 0.75, 1].map((frac) => (
                        <line
                          key={frac}
                          x1={0}
                          x2={600}
                          y1={150 - frac * 130}
                          y2={150 - frac * 130}
                          stroke="rgba(148, 163, 184, 0.08)"
                          strokeDasharray="3 3"
                        />
                      ))}

                      {/* Bars */}
                      {byDate.map((d, i) => {
                        const slot = 600 / Math.max(byDate.length, 1);
                        const barW = Math.max(4, Math.min(22, slot * 0.62));
                        const x = i * slot + (slot - barW) / 2;
                        const barH = Math.max(3, (d.turns / maxDailyTurns) * 128);
                        const y = 150 - barH;
                        const isHover = hoveredDayIdx === i;
                        return (
                          <g
                            key={d.date}
                            onMouseEnter={() => setHoveredDayIdx(i)}
                            className="cursor-pointer"
                          >
                            <rect
                              x={x}
                              y={y}
                              width={barW}
                              height={barH}
                              rx={3}
                              fill={isHover ? '#22d3ee' : 'rgba(34, 211, 238, 0.38)'}
                            />
                            {(i === 0 ||
                              i === byDate.length - 1 ||
                              i % Math.max(1, Math.ceil(byDate.length / 6)) === 0) && (
                              <text
                                x={x + barW / 2}
                                y={163}
                                textAnchor="middle"
                                fill="#64748b"
                                fontSize="9"
                                fontFamily="JetBrains Mono, monospace"
                              >
                                {d.date.slice(5, 10)}
                              </text>
                            )}
                          </g>
                        );
                      })}

                      {/* Smooth sparkline overlay */}
                      {byDate.length > 1 && (
                        <polyline
                          fill="none"
                          stroke="#38bdf8"
                          strokeWidth="2"
                          strokeLinejoin="round"
                          strokeLinecap="round"
                          points={sparklinePoints}
                          className="pointer-events-none"
                        />
                      )}
                    </svg>
                  </div>
                )}
              </div>

              {/* Turns & Tokens by Agent */}
              <div className="xl:col-span-5 rounded-2xl bg-[#111827] border border-slate-800/90 p-5 space-y-4">
                <div>
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                    Turns & Tokens by Agent
                  </h2>
                  <p className="text-[11px] text-slate-500">Contribution across connected AI clients</p>
                </div>

                {byAgent.length === 0 ? (
                  <div className="py-12 text-center text-xs text-slate-500">
                    No agent telemetry yet.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {byAgent.map((item) => {
                      const meta = getAgentMeta(item.agent);
                      const pct = Math.max(4, (item.turns / maxAgentTurns) * 100);
                      return (
                        <div key={item.agent} className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <AgentBadge agent={item.agent} size="xs" />
                            <span className="font-mono text-[11px] text-slate-300">
                              {item.turns} turns · {formatNumber(item.tokens)} tok · {item.threads} thr
                            </span>
                          </div>
                          <div className="h-2 rounded-full bg-slate-800/90 overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all duration-500"
                              style={{ width: `${pct}%`, backgroundColor: meta.hex }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>

            {/* Bottom Row: Top Topics + Live WebSocket Feed */}
            <section className="grid grid-cols-1 xl:grid-cols-12 gap-5">
              {/* Top Topics */}
              <div className="xl:col-span-5 rounded-2xl bg-[#111827] border border-slate-800/90 p-5 space-y-4">
                <div className="flex items-center gap-2">
                  <Folder className="h-4 w-4 text-indigo-400" />
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                    Top Topics
                  </h2>
                </div>

                {topTopics.length === 0 ? (
                  <p className="text-xs text-slate-500 py-8 text-center">No topics recorded yet.</p>
                ) : (
                  <div className="space-y-3">
                    {topTopics.slice(0, 10).map((t) => {
                      const pct = Math.max(5, (t.turns / maxTopicTurns) * 100);
                      return (
                        <div key={t.topic_id || t.name} className="space-y-1">
                          <div className="flex items-center justify-between text-xs">
                            <span className="flex items-center gap-2 text-slate-200 font-medium truncate">
                              <span
                                className="h-2 w-2 rounded-full shrink-0"
                                style={{ backgroundColor: t.color || '#6366f1' }}
                              />
                              <span className="truncate">{t.name}</span>
                            </span>
                            <span className="text-[11px] font-mono text-slate-400 shrink-0">
                              {t.turns} turns · {t.threads} thr
                            </span>
                          </div>
                          <div className="h-1.5 rounded-full bg-slate-800/90 overflow-hidden">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${pct}%`,
                                backgroundColor: t.color || '#6366f1',
                              }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Live WebSocket Activity Feed */}
              <div className="xl:col-span-7 rounded-2xl bg-[#111827] border border-slate-800/90 p-5 flex flex-col">
                <div className="flex items-center justify-between gap-2 mb-4">
                  <div className="flex items-center gap-2">
                    <Radio
                      className={`h-4 w-4 ${
                        wsStatus === 'connected' ? 'text-emerald-400' : 'text-slate-500'
                      }`}
                    />
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                      Live Activity Feed
                    </h2>
                  </div>
                  <span
                    className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${
                      wsStatus === 'connected'
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                        : 'bg-slate-800 border-slate-700 text-slate-400'
                    }`}
                  >
                    /ws · {wsStatus}
                  </span>
                </div>

                {mergedActivity.length === 0 ? (
                  <p className="text-xs text-slate-500 py-8 text-center">
                    Waiting for live memory events over WebSocket...
                  </p>
                ) : (
                  <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
                    {mergedActivity.map((ev, idx) => (
                      <div
                        key={ev.id ?? `${ev.created_at}-${idx}`}
                        className="flex items-start justify-between gap-3 rounded-xl bg-[#090d16]/80 border border-slate-800/80 px-3 py-2.5"
                      >
                        <div className="flex items-start gap-2.5 min-w-0">
                          <AgentBadge agent={ev.agent} size="xs" className="mt-0.5" />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-mono uppercase text-cyan-400">
                                {ev.event_type}
                              </span>
                            </div>
                            <p className="text-xs text-slate-200 leading-snug break-words mt-0.5">
                              {ev.summary}
                            </p>
                          </div>
                        </div>
                        <span className="text-[10px] text-slate-500 shrink-0 whitespace-nowrap">
                          {formatRelativeTime(ev.created_at)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
