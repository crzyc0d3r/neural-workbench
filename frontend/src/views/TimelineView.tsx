import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  RefreshCw,
  Folder,
  MessageSquare,
  ExternalLink,
  X,
  Lock,
  Loader2,
} from 'lucide-react';
import { api } from '../lib/api';
import { KNOWN_AGENTS } from '../lib/agents';
import type {
  TimelineDay,
  TimelineHeatmapEntry,
  TimelineThreadSummary,
  TopicDto,
} from '../types/api';
import { AgentTrail } from '../components/AgentBadge';

interface TimelineViewProps {
  refreshSignal: number;
  onOpenThread: (threadId: string) => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
}

interface HeatmapCell {
  date: string;
  count: number;
  agents: string[];
  weekday: number;
}

export function TimelineView({ refreshSignal, onOpenThread, onNotify }: TimelineViewProps) {
  const [heatmap, setHeatmap] = useState<TimelineHeatmapEntry[]>([]);
  const [days, setDays] = useState<TimelineDay[]>([]);
  const [topics, setTopics] = useState<TopicDto[]>([]);
  const [loading, setLoading] = useState(true);

  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [agentFilter, setAgentFilter] = useState('');
  const [topicFilter, setTopicFilter] = useState('');
  const [hoveredCell, setHoveredCell] = useState<HeatmapCell | null>(null);

  const fetchTimeline = useCallback(async () => {
    setLoading(true);
    try {
      const [res, topicList] = await Promise.all([
        api.getTimeline({
          agent: agentFilter || undefined,
          topic: topicFilter || undefined,
        }),
        api.listTopics().catch(() => [] as TopicDto[]),
      ]);
      setHeatmap(res.heatmap);
      setDays(res.days);
      setTopics(topicList);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load timeline');
    } finally {
      setLoading(false);
    }
  }, [agentFilter, topicFilter, onNotify]);

  useEffect(() => {
    void fetchTimeline();
  }, [fetchTimeline, refreshSignal]);

  // Build last 24 weeks (168 days) calendar heatmap grid aligned by UTC week columns
  // so date keys match Postgres UTC date_bucket across all user timezones
  const { weeks, maxCount } = useMemo(() => {
    const byDate = new Map(heatmap.map((h) => [h.date.slice(0, 10), h]));
    const now = new Date();
    const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

    // End at Saturday of current UTC week
    const end = new Date(todayUtc.getTime());
    end.setUTCDate(end.getUTCDate() + (6 - end.getUTCDay()));

    const totalDays = 24 * 7;
    const start = new Date(end.getTime());
    start.setUTCDate(start.getUTCDate() - (totalDays - 1));

    const cols: HeatmapCell[][] = [];
    let peak = 1;
    const cursor = new Date(start.getTime());

    for (let w = 0; w < 24; w += 1) {
      const week: HeatmapCell[] = [];
      for (let d = 0; d < 7; d += 1) {
        const iso = cursor.toISOString().slice(0, 10);
        const hit = byDate.get(iso);
        const count = hit?.count ?? 0;
        if (count > peak) peak = count;
        week.push({
          date: iso,
          count,
          agents: hit?.agents ?? [],
          weekday: d,
        });
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
      cols.push(week);
    }
    return { weeks: cols, maxCount: peak };
  }, [heatmap]);

  const cellColor = (count: number, isSelected: boolean) => {
    if (isSelected) return 'bg-cyan-300 ring-2 ring-cyan-200';
    if (count <= 0) return 'bg-slate-800/70 hover:bg-slate-700/80';
    const ratio = count / maxCount;
    if (ratio <= 0.25) return 'bg-cyan-900/90 hover:bg-cyan-800';
    if (ratio <= 0.5) return 'bg-cyan-700/90 hover:bg-cyan-600';
    if (ratio <= 0.75) return 'bg-cyan-500/90 hover:bg-cyan-400';
    return 'bg-cyan-400 hover:bg-cyan-300';
  };

  const filteredDays = useMemo(() => {
    if (!selectedDate) return days;
    return days.filter((d) => d.date.slice(0, 10) === selectedDate);
  }, [days, selectedDate]);

  // Group a day's threads cleanly under Date -> Topic -> Thread
  const groupDayTopics = (day: TimelineDay) => {
    const groups = new Map<
      string,
      { name: string; color: string; threads: TimelineThreadSummary[] }
    >();

    // Seed from day.topics if provided with nested threads
    if (Array.isArray(day.topics)) {
      for (const topic of day.topics) {
        const key = topic.name || 'General';
        if (!groups.has(key)) {
          groups.set(key, {
            name: key,
            color: topic.color || '#6366f1',
            threads: Array.isArray(topic.threads) ? [...topic.threads] : [],
          });
        }
      }
    }

    // Merge flat day.threads if not already included
    const seenThreadIds = new Set<string>();
    for (const g of groups.values()) {
      for (const t of g.threads) seenThreadIds.add(t.id);
    }

    for (const t of day.threads || []) {
      if (seenThreadIds.has(t.id)) continue;
      seenThreadIds.add(t.id);
      const topicName = t.topic_name || 'General';
      if (!groups.has(topicName)) {
        groups.set(topicName, {
          name: topicName,
          color: t.topic_color || '#6366f1',
          threads: [],
        });
      }
      groups.get(topicName)!.threads.push(t);
    }

    return Array.from(groups.values()).filter((g) => g.threads.length > 0);
  };

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* Header */}
      <header className="shrink-0 border-b border-slate-800/80 bg-[#0c111d]/90 px-4 lg:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="pl-10 lg:pl-0">
          <h1 className="text-sm font-semibold text-slate-100 tracking-tight">
            Calendar & Timeline
          </h1>
          <p className="text-[11px] text-slate-400">
            Date → Topic → Thread cross-agent continuity explorer
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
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

          <button
            type="button"
            onClick={() => void fetchTimeline()}
            className="p-1.5 rounded-lg bg-[#111827] border border-slate-800 text-slate-300 hover:bg-slate-800 cursor-pointer"
            title="Refresh timeline"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 lg:p-6 space-y-6">
        {/* Date Heatmap Card */}
        <section className="rounded-2xl bg-[#111827] border border-slate-800/80 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-2">
              <Calendar className="h-4 w-4 text-cyan-400" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Memory Activity Heatmap (Last 24 Weeks)
              </h2>
            </div>

            <div className="flex items-center gap-3 text-[11px] text-slate-400">
              {hoveredCell ? (
                <span className="font-mono text-cyan-300">
                  {hoveredCell.date}: {hoveredCell.count}{' '}
                  {hoveredCell.count === 1 ? 'memory' : 'memories'}
                  {hoveredCell.agents.length > 0 ? ` (${hoveredCell.agents.join(', ')})` : ''}
                </span>
              ) : (
                <span>Click any day to filter</span>
              )}
              <div className="hidden sm:flex items-center gap-1 text-[10px] text-slate-500">
                <span>Less</span>
                <span className="h-2.5 w-2.5 rounded-xs bg-slate-800/80" />
                <span className="h-2.5 w-2.5 rounded-xs bg-cyan-900/90" />
                <span className="h-2.5 w-2.5 rounded-xs bg-cyan-700/90" />
                <span className="h-2.5 w-2.5 rounded-xs bg-cyan-500/90" />
                <span className="h-2.5 w-2.5 rounded-xs bg-cyan-400" />
                <span>More</span>
              </div>
            </div>
          </div>

          <div className="overflow-x-auto pb-1">
            <div className="inline-flex gap-1.5 items-start">
              {/* Weekday labels */}
              <div className="flex flex-col gap-1.5 pr-1.5 text-[9px] text-slate-500 pt-0.5">
                <span className="h-3 leading-3">Sun</span>
                <span className="h-3 leading-3">Mon</span>
                <span className="h-3 leading-3">Tue</span>
                <span className="h-3 leading-3">Wed</span>
                <span className="h-3 leading-3">Thu</span>
                <span className="h-3 leading-3">Fri</span>
                <span className="h-3 leading-3">Sat</span>
              </div>

              {weeks.map((week, wi) => (
                <div key={wi} className="flex flex-col gap-1.5">
                  {week.map((cell) => {
                    const isSelected = selectedDate === cell.date;
                    return (
                      <button
                        key={cell.date}
                        type="button"
                        onClick={() =>
                          setSelectedDate((prev) => (prev === cell.date ? null : cell.date))
                        }
                        onMouseEnter={() => setHoveredCell(cell)}
                        onMouseLeave={() => setHoveredCell(null)}
                        title={`${cell.date} — ${cell.count} memories`}
                        className={`h-3 w-3 rounded-[3px] transition-all cursor-pointer ${cellColor(cell.count, isSelected)}`}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>

          {selectedDate && (
            <div className="mt-3 pt-3 border-t border-slate-800/70 flex items-center justify-between text-xs">
              <span className="text-slate-300">
                Filtering timeline to <span className="font-mono text-cyan-300">{selectedDate}</span>
              </span>
              <button
                type="button"
                onClick={() => setSelectedDate(null)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] cursor-pointer"
              >
                <X className="h-3 w-3" />
                <span>Clear date filter</span>
              </button>
            </div>
          )}
        </section>

        {/* Hierarchical Date -> Topic -> Thread feed */}
        {loading ? (
          <div className="flex items-center justify-center py-16 text-xs text-slate-400 gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
            <span>Loading timeline...</span>
          </div>
        ) : filteredDays.length === 0 ? (
          <div className="rounded-2xl bg-[#111827] border border-slate-800/80 p-10 text-center">
            <p className="text-sm font-medium text-slate-200">No memories recorded for this filter</p>
            <p className="text-xs text-slate-500 mt-1">
              {selectedDate
                ? `No activity found on ${selectedDate}. Click "Clear date filter" to view all days.`
                : 'Capture a memory or connect an agent via the Setup Hub to see your cross-agent timeline.'}
            </p>
          </div>
        ) : (
          <div className="space-y-6">
            {filteredDays.map((day) => {
              const topicGroups = groupDayTopics(day);
              return (
                <div key={day.date} className="space-y-3">
                  {/* Date Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-1 border-b border-slate-800/80">
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-sm font-semibold text-cyan-300">
                        {day.date.slice(0, 10)}
                      </span>
                      <span className="text-xs text-slate-400">
                        {day.memory_count} memories · {day.thread_count} threads
                      </span>
                    </div>
                    <AgentTrail agents={day.agents || []} />
                  </div>

                  {/* Topics inside Date */}
                  <div className="space-y-3 pl-2 sm:pl-4 border-l border-slate-800/90">
                    {topicGroups.map((group) => (
                      <div key={group.name} className="space-y-2">
                        <div className="flex items-center gap-2">
                          <Folder
                            className="h-3.5 w-3.5 shrink-0"
                            style={{ color: group.color }}
                          />
                          <span className="text-xs font-semibold text-slate-200">
                            {group.name}
                          </span>
                          <span className="text-[11px] text-slate-500">
                            ({group.threads.length}{' '}
                            {group.threads.length === 1 ? 'thread' : 'threads'})
                          </span>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {group.threads.map((thread) => (
                            <button
                              key={thread.id}
                              type="button"
                              onClick={() => onOpenThread(thread.id)}
                              className="group text-left rounded-xl bg-[#111827] hover:bg-[#151e31] border border-slate-800/90 hover:border-cyan-500/35 p-4 transition-all cursor-pointer space-y-2.5"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  {thread.is_private && (
                                    <Lock className="h-3.5 w-3.5 text-rose-400 shrink-0" />
                                  )}
                                  <h3 className="text-xs font-semibold text-slate-100 group-hover:text-cyan-200 transition-colors truncate">
                                    {thread.title}
                                  </h3>
                                </div>
                                <ExternalLink className="h-3.5 w-3.5 text-slate-600 group-hover:text-cyan-400 shrink-0 transition-colors" />
                              </div>

                              {(thread.summary || thread.current_goal) && (
                                <p className="text-xs text-slate-400 leading-relaxed line-clamp-2">
                                  {thread.summary || thread.current_goal}
                                </p>
                              )}

                              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                                <AgentTrail
                                  agents={
                                    thread.active_agents?.length
                                      ? thread.active_agents
                                      : thread.last_agent
                                        ? [thread.last_agent]
                                        : []
                                  }
                                  size="xs"
                                />
                                <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                                  <MessageSquare className="h-3 w-3 text-slate-500" />
                                  <span>{thread.memory_count ?? 0}</span>
                                </span>
                              </div>
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
