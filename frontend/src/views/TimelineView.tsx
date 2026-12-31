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

export interface TimelineViewProps {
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
  const [memoryTypeFilter, setMemoryTypeFilter] = useState('');
  const [hoveredCell, setHoveredCell] = useState<HeatmapCell | null>(null);

  const fetchTimeline = useCallback(async () => {
    setLoading(true);
    try {
      const [res, topicList] = await Promise.all([
        api.getTimeline({
          agent: agentFilter || undefined,
          topic: topicFilter || undefined,
          memory_type: memoryTypeFilter || undefined,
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
  }, [agentFilter, topicFilter, memoryTypeFilter, onNotify]);

  useEffect(() => {
    void fetchTimeline();
  }, [fetchTimeline, refreshSignal]);

  // Build last 24 weeks (168 days) calendar heatmap grid aligned by UTC week columns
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
    if (isSelected) {
      return 'bg-[var(--accent)] ring-2 ring-[var(--accent)] ring-offset-1 ring-offset-[var(--bg-surface)]';
    }
    if (count <= 0) {
      return 'bg-slate-200/75 hover:bg-slate-300 dark:bg-zinc-800/85 dark:hover:bg-zinc-700';
    }
    const ratio = count / maxCount;
    if (ratio <= 0.25) {
      return 'bg-indigo-200 hover:bg-indigo-300 dark:bg-indigo-950 dark:hover:bg-indigo-900';
    }
    if (ratio <= 0.5) {
      return 'bg-indigo-300 hover:bg-indigo-400 dark:bg-indigo-800 dark:hover:bg-indigo-700';
    }
    if (ratio <= 0.75) {
      return 'bg-indigo-500 hover:bg-indigo-600 dark:bg-indigo-600 dark:hover:bg-indigo-500';
    }
    return 'bg-indigo-600 hover:bg-indigo-700 dark:bg-indigo-400 dark:hover:bg-indigo-300';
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

    if (Array.isArray(day.topics)) {
      for (const topic of day.topics) {
        const key = topic.name || 'General';
        if (!groups.has(key)) {
          groups.set(key, {
            name: key,
            color: topic.color || '#4f46e5',
            threads: Array.isArray(topic.threads) ? [...topic.threads] : [],
          });
        }
      }
    }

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
          color: t.topic_color || '#4f46e5',
          threads: [],
        });
      }
      groups.get(topicName)!.threads.push(t);
    }

    return Array.from(groups.values()).filter((g) => g.threads.length > 0);
  };

  return (
    <div className="flex flex-col h-full overflow-hidden ui-canvas">
      {/* Toolbar */}
      <header className="shrink-0 border-b ui-divider bg-[var(--bg-surface)] px-4 lg:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="pl-9 lg:pl-0">
          <h1 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight">
            Activity Timeline
          </h1>
          <p className="text-xs text-[var(--text-muted)]">
            Date → Topic → Conversation continuity explorer
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={agentFilter}
            onChange={(e) => setAgentFilter(e.target.value)}
            className="ui-select !w-auto !py-1.5 !px-3 !text-xs"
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
            className="ui-select !w-auto !py-1.5 !px-3 !text-xs"
          >
            <option value="">All Topics</option>
            {topics.map((t) => (
              <option key={t.id} value={t.slug || t.name}>
                {t.name}
              </option>
            ))}
          </select>

          <select
            value={memoryTypeFilter}
            onChange={(e) => setMemoryTypeFilter(e.target.value)}
            className="ui-select !w-auto !py-1.5 !px-3 !text-xs"
          >
            <option value="">All Kinds</option>
            <option value="turn">Conversations</option>
            <option value="email">Emails</option>
            <option value="plaud">Plaud Voice</option>
            <option value="mcp_item">MCP Items</option>
          </select>

          <button
            type="button"
            onClick={() => void fetchTimeline()}
            className="ui-btn-secondary !p-1.5"
            title="Refresh timeline"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">
        <div className="max-w-6xl mx-auto space-y-6">
          {/* Date Heatmap Card */}
          <section className="ui-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <div className="flex items-center gap-2">
                <Calendar className="h-4 w-4 text-[var(--accent)]" />
                <h2 className="ui-section-title">Memory Activity Heatmap (Last 24 Weeks)</h2>
              </div>

              <div className="flex items-center gap-3 text-xs text-[var(--text-muted)]">
                {hoveredCell ? (
                  <span className="font-mono text-[var(--accent)] font-medium">
                    {hoveredCell.date}: {hoveredCell.count}{' '}
                    {hoveredCell.count === 1 ? 'memory' : 'memories'}
                    {hoveredCell.agents.length > 0 ? ` (${hoveredCell.agents.join(', ')})` : ''}
                  </span>
                ) : (
                  <span>Click any day to filter</span>
                )}
                <div className="hidden sm:flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                  <span>Less</span>
                  <span className="h-3 w-3 rounded-[3px] bg-slate-200 dark:bg-zinc-800" />
                  <span className="h-3 w-3 rounded-[3px] bg-indigo-200 dark:bg-indigo-950" />
                  <span className="h-3 w-3 rounded-[3px] bg-indigo-300 dark:bg-indigo-800" />
                  <span className="h-3 w-3 rounded-[3px] bg-indigo-500 dark:bg-indigo-600" />
                  <span className="h-3 w-3 rounded-[3px] bg-indigo-600 dark:bg-indigo-400" />
                  <span>More</span>
                </div>
              </div>
            </div>

            <div className="overflow-x-auto pb-1">
              <div className="inline-flex gap-1.5 items-start">
                {/* Weekday labels */}
                <div className="flex flex-col gap-1.5 pr-2 text-[10px] text-[var(--text-muted)] pt-0.5">
                  <span className="h-3.5 leading-3.5">Sun</span>
                  <span className="h-3.5 leading-3.5">Mon</span>
                  <span className="h-3.5 leading-3.5">Tue</span>
                  <span className="h-3.5 leading-3.5">Wed</span>
                  <span className="h-3.5 leading-3.5">Thu</span>
                  <span className="h-3.5 leading-3.5">Fri</span>
                  <span className="h-3.5 leading-3.5">Sat</span>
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
                          className={`h-3.5 w-3.5 rounded-[3px] transition-all cursor-pointer ${cellColor(
                            cell.count,
                            isSelected,
                          )}`}
                        />
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            {selectedDate && (
              <div className="mt-3 pt-3 border-t ui-divider flex items-center justify-between text-xs">
                <span className="text-[var(--text-secondary)]">
                  Filtering timeline to{' '}
                  <span className="font-mono font-semibold text-[var(--accent)]">
                    {selectedDate}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedDate(null)}
                  className="ui-btn-secondary !py-1 !px-2.5 !text-xs"
                >
                  <X className="h-3 w-3" />
                  <span>Clear date filter</span>
                </button>
              </div>
            )}
          </section>

          {/* Hierarchical Date -> Topic -> Thread feed */}
          {loading ? (
            <div className="flex items-center justify-center py-16 text-xs text-[var(--text-muted)] gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
              <span>Loading timeline...</span>
            </div>
          ) : filteredDays.length === 0 ? (
            <div className="ui-card p-10 text-center">
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                No memories recorded for this filter
              </p>
              <p className="text-xs text-[var(--text-muted)] mt-1">
                {selectedDate
                  ? `No activity found on ${selectedDate}. Click "Clear date filter" to view all days.`
                  : 'Capture a note, connect Microsoft 365, or connect an AI agent to build your timeline.'}
              </p>
            </div>
          ) : (
            <div className="space-y-6">
              {filteredDays.map((day) => {
                const topicGroups = groupDayTopics(day);
                return (
                  <div key={day.date} className="space-y-3">
                    {/* Date Header */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b ui-divider">
                      <div className="flex items-center gap-3">
                        <span className="font-mono text-sm font-semibold text-[var(--accent)]">
                          {day.date.slice(0, 10)}
                        </span>
                        <span className="text-xs text-[var(--text-muted)]">
                          {day.memory_count} memories · {day.thread_count} threads
                        </span>
                      </div>
                      <AgentTrail agents={day.agents || []} />
                    </div>

                    {/* Topics inside Date */}
                    <div className="space-y-4 pl-3 sm:pl-5 border-l-2 border-[var(--border-subtle)]">
                      {topicGroups.map((group) => (
                        <div key={group.name} className="space-y-2.5">
                          <div className="flex items-center gap-2">
                            <Folder
                              className="h-4 w-4 shrink-0"
                              style={{ color: group.color }}
                            />
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {group.name}
                            </span>
                            <span className="text-xs text-[var(--text-muted)]">
                              ({group.threads.length}{' '}
                              {group.threads.length === 1 ? 'thread' : 'threads'})
                            </span>
                          </div>

                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                            {group.threads.map((thread) => (
                              <button
                                key={thread.id}
                                type="button"
                                onClick={() => onOpenThread(thread.id)}
                                className="group text-left ui-card ui-card-hover hover:!border-[var(--accent-border)] p-4 cursor-pointer space-y-2.5"
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    {thread.is_private && (
                                      <Lock className="h-3.5 w-3.5 text-rose-500 shrink-0" />
                                    )}
                                    <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent)] transition-colors truncate">
                                      {thread.title}
                                    </h3>
                                  </div>
                                  <ExternalLink className="h-3.5 w-3.5 text-[var(--text-muted)] group-hover:text-[var(--accent)] shrink-0 transition-colors" />
                                </div>

                                {(thread.summary || thread.current_goal) && (
                                  <p className="text-xs text-[var(--text-secondary)] leading-relaxed line-clamp-2">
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
                                  <span className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]">
                                    <MessageSquare className="h-3 w-3" />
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
    </div>
  );
}
