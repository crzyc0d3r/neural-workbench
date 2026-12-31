import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Sparkles,
  Plus,
  Mail,
  Workflow,
  FolderGit2,
  Search,
  Target,
  CheckCircle2,
  CircleDot,
  ArrowRight,
  RefreshCw,
  Mic,
  MessagesSquare,
  Plug,
  Play,
  Laptop,
  GitBranch,
  Clock,
  Loader2,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatNumber, formatRelativeTime } from '../lib/agents';
import type {
  DashboardResponse,
  IngestionConnectorDto,
  ProjectDto,
  ScheduledTaskDto,
  StatusResponse,
  ThreadDto,
  WorkspaceDto,
  WorkspaceId,
} from '../types/api';
import { AgentBadge, AgentTrail } from '../components/AgentBadge';

export interface DashboardViewProps {
  refreshSignal: number;
  onSelectWorkspace: (ws: WorkspaceId) => void;
  onOpenThread: (threadId: string) => void;
  onQuickCapture: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated?: () => void;
}

function buildFallbackDashboard(
  status: StatusResponse | null,
  threads: ThreadDto[],
  projects: ProjectDto[],
  workspaces: WorkspaceDto[],
  connectors: IngestionConnectorDto[],
  schedules: ScheduledTaskDto[],
): DashboardResponse {
  const totalMemories = status?.counts.memories ?? 0;
  const activeThreadsCount = status?.counts.threads ?? threads.length;

  const activeGoals = threads
    .filter((t) => t.current_goal && t.current_goal.trim().length > 0)
    .slice(0, 6)
    .map((t) => ({
      thread_id: t.id,
      title: t.title,
      current_goal: t.current_goal,
      last_agent: t.last_agent,
      topic_name: t.topic_name,
      updated_at: t.updated_at,
    }));

  const recentDecisions = threads
    .flatMap((t) =>
      (t.key_decisions || []).map((text) => ({
        text,
        thread_id: t.id,
        thread_title: t.title,
        updated_at: t.updated_at,
      })),
    )
    .slice(0, 8);

  const openActionItems = threads
    .flatMap((t) =>
      (t.open_next_steps || []).map((text) => ({
        text,
        thread_id: t.id,
        source_title: t.title,
        source_kind: 'handoff',
      })),
    )
    .slice(0, 10);

  return {
    digest: {
      headline:
        totalMemories > 0
          ? `${formatNumber(totalMemories)} memories indexed across ${formatNumber(activeThreadsCount)} conversations and ${projects.length} projects.`
          : 'Welcome to Brain Studio — capture notes, connect Microsoft 365, or sync a code workspace to begin.',
      total_memories: totalMemories,
      memories_last_7d: totalMemories,
      active_threads_count: activeThreadsCount,
      active_goals: activeGoals,
      recent_decisions: recentDecisions,
      open_action_items: openActionItems,
      memory_types: [],
    },
    continue_threads: threads.slice(0, 6),
    projects: projects.slice(0, 6),
    recent_workspaces: workspaces.slice(0, 6),
    workflows_count: 0,
    upcoming_schedules: schedules.filter((s) => s.enabled).slice(0, 6),
    recent_runs: [],
    connectors,
    recent_activity: [],
  };
}

function connectorLabel(type: string): string {
  switch (type) {
    case 'email_m365':
      return 'Microsoft 365';
    case 'email_gmail':
      return 'Gmail';
    case 'email_imap':
      return 'IMAP Mail';
    case 'email_mbox':
      return 'MBOX Archive';
    case 'plaud':
      return 'Plaud Voice';
    case 'mcp_source':
      return 'External MCP';
    default:
      return type;
  }
}

export function DashboardView({
  refreshSignal,
  onSelectWorkspace,
  onOpenThread,
  onQuickCapture,
  onNotify,
  onDataMutated,
}: DashboardViewProps) {
  const [data, setData] = useState<DashboardResponse | null>(null);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [triggeringId, setTriggeringId] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    try {
      const [dashSettled, statusSettled] = await Promise.allSettled([
        api.getDashboard(),
        api.getStatus(),
      ]);

      const st = statusSettled.status === 'fulfilled' ? statusSettled.value : null;
      if (st) setStatus(st);

      if (dashSettled.status === 'fulfilled') {
        setData(dashSettled.value);
      } else {
        const [threads, projects, workspaces, connectors, schedules] = await Promise.all([
          api.listThreads({ limit: 8 }).catch(() => []),
          api.listProjects().catch(() => []),
          api.listWorkspaces().catch(() => []),
          api.listConnectors().catch(() => []),
          api.listSchedules().catch(() => []),
        ]);
        setData(buildFallbackDashboard(st, threads, projects, workspaces, connectors, schedules));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard, refreshSignal]);

  const typeCounts = useMemo(() => {
    const map = { conversations: 0, emails: 0, plaud: 0, mcp: 0 };
    const list = data?.digest.memory_types || [];
    for (const item of list) {
      const k = (item.memory_type || 'turn').toLowerCase();
      if (k.includes('email') || k.includes('mail')) {
        map.emails += item.count;
      } else if (k.includes('plaud') || k.includes('voice') || k.includes('audio')) {
        map.plaud += item.count;
      } else if (k.includes('mcp')) {
        map.mcp += item.count;
      } else {
        map.conversations += item.count;
      }
    }
    if (list.length === 0 && (data?.digest.total_memories ?? 0) > 0) {
      map.conversations = data?.digest.total_memories ?? 0;
    }
    return map;
  }, [data]);

  const handleTriggerSchedule = async (schedule: ScheduledTaskDto) => {
    setTriggeringId(schedule.id);
    try {
      await api.triggerSchedule(schedule.id);
      onNotify('success', `Triggered scheduled run "${schedule.name}".`);
      onDataMutated?.();
      await loadDashboard();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to trigger schedule');
    } finally {
      setTriggeringId(null);
    }
  };

  const totalMemories = data?.digest.total_memories ?? status?.counts.memories ?? 0;
  const last7d = data?.digest.memories_last_7d ?? 0;
  const activeThreadsCount = data?.digest.active_threads_count ?? status?.counts.threads ?? 0;
  const graphNodesCount = status?.counts.nodes ?? 0;

  return (
    <div className="flex flex-col h-full overflow-y-auto ui-canvas">
      <div className="max-w-7xl w-full mx-auto p-4 sm:p-6 lg:p-8 space-y-6">
        {/* 1. Executive Digest Hero Card */}
        <section className="ui-card overflow-hidden">
          <div className="h-1 w-full bg-gradient-to-r from-indigo-500 via-violet-500 to-sky-500" />
          <div className="p-5 sm:p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1.5 max-w-3xl">
                <div className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[var(--accent)]">
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>Executive Memory Digest</span>
                </div>
                <h1 className="text-xl sm:text-2xl font-semibold text-[var(--text-primary)] tracking-tight leading-snug">
                  {loading && !data
                    ? 'Preparing your cross-agent briefing...'
                    : data?.digest.headline ||
                      'Your unified memory, code workspaces, and connected accounts at a glance.'}
                </h1>
              </div>

              <button
                type="button"
                onClick={() => void loadDashboard()}
                className="ui-btn-secondary !py-1.5 !px-3"
                title="Refresh dashboard"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            {/* KPI Strip + Memory Source Breakdown */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="ui-subtle px-4 py-3">
                <div className="text-xs text-[var(--text-muted)] font-medium">Total Memories</div>
                <div className="text-2xl font-semibold text-[var(--text-primary)] mt-0.5 tracking-tight">
                  {formatNumber(totalMemories)}
                </div>
                <div className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium mt-0.5">
                  +{formatNumber(last7d)} in last 7 days
                </div>
              </div>

              <div className="ui-subtle px-4 py-3">
                <div className="text-xs text-[var(--text-muted)] font-medium">
                  Active Conversations
                </div>
                <div className="text-2xl font-semibold text-[var(--text-primary)] mt-0.5 tracking-tight">
                  {formatNumber(activeThreadsCount)}
                </div>
                <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                  {data?.digest.active_goals.length ?? 0} active goals tracked
                </div>
              </div>

              <div className="ui-subtle px-4 py-3">
                <div className="text-xs text-[var(--text-muted)] font-medium">Knowledge Graph</div>
                <div className="text-2xl font-semibold text-[var(--text-primary)] mt-0.5 tracking-tight">
                  {formatNumber(graphNodesCount)}
                </div>
                <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                  {formatNumber(status?.counts.edges ?? 0)} linked relations
                </div>
              </div>

              <div className="ui-subtle px-4 py-3">
                <div className="text-xs text-[var(--text-muted)] font-medium">
                  Code & Automation
                </div>
                <div className="text-2xl font-semibold text-[var(--text-primary)] mt-0.5 tracking-tight">
                  {formatNumber(data?.recent_workspaces.length ?? 0)}
                </div>
                <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                  workspaces · {formatNumber(data?.workflows_count ?? 0)} workflows
                </div>
              </div>
            </div>

            {/* Source Type Breakdown Pills + Quick Actions */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t ui-divider">
              <div className="flex flex-wrap items-center gap-2 pt-2">
                <span className="ui-badge">
                  <MessagesSquare className="h-3.5 w-3.5 text-indigo-500" />
                  <span>{formatNumber(typeCounts.conversations)} Conversations</span>
                </span>
                <span className="ui-badge">
                  <Mail className="h-3.5 w-3.5 text-blue-500" />
                  <span>{formatNumber(typeCounts.emails)} Emails</span>
                </span>
                <span className="ui-badge">
                  <Mic className="h-3.5 w-3.5 text-fuchsia-500" />
                  <span>{formatNumber(typeCounts.plaud)} Plaud Voice Notes</span>
                </span>
                <span className="ui-badge">
                  <Plug className="h-3.5 w-3.5 text-violet-500" />
                  <span>{formatNumber(typeCounts.mcp)} MCP Items</span>
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={onQuickCapture}
                  className="ui-btn-primary"
                >
                  <Plus className="h-4 w-4" />
                  <span>Quick Note</span>
                </button>
                <button
                  type="button"
                  onClick={() => onSelectWorkspace('connectors')}
                  className="ui-btn-secondary"
                >
                  <Mail className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                  <span>Connect Microsoft 365</span>
                </button>
                <button
                  type="button"
                  onClick={() => onSelectWorkspace('workflows')}
                  className="ui-btn-secondary"
                >
                  <Workflow className="h-3.5 w-3.5 text-violet-600 dark:text-violet-400" />
                  <span>Design Workflow</span>
                </button>
                <button
                  type="button"
                  onClick={() => onSelectWorkspace('projects')}
                  className="ui-btn-secondary"
                >
                  <FolderGit2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span>Sync Code Workspace</span>
                </button>
                <button
                  type="button"
                  onClick={() => onSelectWorkspace('search')}
                  className="ui-btn-secondary"
                >
                  <Search className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>Search Memory</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* 2. 3-Column High-Signal Summary Grid */}
        <section className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          {/* Column 1: Active Goals & Open Action Items */}
          <div className="ui-card p-5 flex flex-col justify-between space-y-5">
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Target className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Active Goals & Next Steps
                  </h2>
                </div>
                <span className="ui-badge !text-[11px]">
                  {(data?.digest.active_goals.length ?? 0) +
                    (data?.digest.open_action_items.length ?? 0)}
                </span>
              </div>

              {/* Active Goals */}
              {data && data.digest.active_goals.length > 0 && (
                <div className="space-y-2">
                  <div className="ui-section-title">Current Goals</div>
                  {data.digest.active_goals.slice(0, 3).map((goal) => (
                    <button
                      key={goal.thread_id}
                      type="button"
                      onClick={() => onOpenThread(goal.thread_id)}
                      className="w-full text-left ui-subtle hover:border-[var(--border-strong)] p-3 transition-colors cursor-pointer space-y-1.5"
                    >
                      <p className="text-[13px] font-medium text-[var(--text-primary)] leading-snug line-clamp-2">
                        {goal.current_goal}
                      </p>
                      <div className="flex items-center justify-between gap-2">
                        <AgentBadge agent={goal.last_agent} size="xs" />
                        <span className="text-[11px] text-[var(--text-muted)] truncate">
                          {goal.title}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )}

              {/* Aggregated Action Items */}
              <div className="space-y-2">
                <div className="ui-section-title">Open Action Items</div>
                {!data || data.digest.open_action_items.length === 0 ? (
                  <p className="text-xs text-[var(--text-muted)] py-3">
                    No open action items yet. Next steps from agent handoffs, Plaud recordings, and
                    emails appear here automatically.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {data.digest.open_action_items.slice(0, 5).map((item, idx) => (
                      <li key={idx}>
                        <button
                          type="button"
                          disabled={!item.thread_id}
                          onClick={() => item.thread_id && onOpenThread(item.thread_id)}
                          className={`w-full text-left flex items-start gap-2.5 rounded-lg p-2 transition-colors ${
                            item.thread_id
                              ? 'hover:bg-[var(--bg-subtle)] cursor-pointer'
                              : 'cursor-default'
                          }`}
                        >
                          <CircleDot className="h-3.5 w-3.5 text-[var(--accent)] shrink-0 mt-0.5" />
                          <div className="min-w-0 flex-1">
                            <div className="text-[13px] text-[var(--text-primary)] leading-snug">
                              {item.text}
                            </div>
                            <div className="flex items-center gap-1.5 mt-1 text-[11px] text-[var(--text-muted)]">
                              <span className="uppercase font-semibold tracking-wider text-[10px] px-1.5 py-0.2 rounded bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
                                {item.source_kind}
                              </span>
                              <span className="truncate">{item.source_title}</span>
                            </div>
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            <button
              type="button"
              onClick={() => onSelectWorkspace('threads')}
              className="ui-btn-ghost w-full justify-between !px-3 border-t ui-divider !rounded-none pt-3"
            >
              <span>Review all handoffs</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Column 2: Continue Where You Left Off */}
          <div className="ui-card p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-3.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <MessagesSquare className="h-4 w-4 text-[var(--accent)]" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Continue Where You Left Off
                  </h2>
                </div>
                <span className="ui-badge !text-[11px]">
                  {data?.continue_threads.length ?? 0} recent
                </span>
              </div>

              {!data || data.continue_threads.length === 0 ? (
                <div className="ui-subtle p-6 text-center space-y-3">
                  <p className="text-xs text-[var(--text-secondary)]">
                    No conversations recorded yet. Start a note or import your ChatGPT / Claude /
                    Grok history.
                  </p>
                  <div className="flex items-center justify-center gap-2">
                    <button type="button" onClick={onQuickCapture} className="ui-btn-primary !text-xs">
                      <Plus className="h-3.5 w-3.5" />
                      <span>New Note</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onSelectWorkspace('import-export')}
                      className="ui-btn-secondary !text-xs"
                    >
                      <span>Import Chats</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {data.continue_threads.slice(0, 5).map((thread) => (
                    <button
                      key={thread.id}
                      type="button"
                      onClick={() => onOpenThread(thread.id)}
                      className="group w-full text-left ui-subtle hover:border-[var(--accent-border)] p-3 transition-all cursor-pointer space-y-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent)] transition-colors truncate">
                          {thread.title}
                        </h3>
                        <span className="text-[11px] text-[var(--text-muted)] shrink-0">
                          {formatRelativeTime(thread.updated_at)}
                        </span>
                      </div>

                      {(thread.summary || thread.current_goal) && (
                        <p className="text-xs text-[var(--text-secondary)] line-clamp-2 leading-relaxed">
                          {thread.summary || thread.current_goal}
                        </p>
                      )}

                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <AgentTrail
                          agents={
                            thread.active_agents?.length
                              ? thread.active_agents
                              : [thread.last_agent]
                          }
                          size="xs"
                          maxVisible={3}
                        />
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)]">
                          <span>Resume</span>
                          <ArrowRight className="h-3 w-3" />
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => onSelectWorkspace('threads')}
              className="ui-btn-ghost w-full justify-between !px-3 border-t ui-divider !rounded-none pt-3"
            >
              <span>Open all conversations</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Column 3: Key Decisions Log */}
          <div className="ui-card p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-3.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                    Key Decisions Log
                  </h2>
                </div>
                <span className="ui-badge !text-[11px]">
                  {data?.digest.recent_decisions.length ?? 0}
                </span>
              </div>

              {!data || data.digest.recent_decisions.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)] py-6 text-center">
                  Key architectural and product decisions recorded across your threads will surface
                  here for quick recall.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {data.digest.recent_decisions.slice(0, 6).map((dec, idx) => (
                    <button
                      key={`${dec.thread_id}-${idx}`}
                      type="button"
                      onClick={() => onOpenThread(dec.thread_id)}
                      className="w-full text-left rounded-lg border border-[var(--border-subtle)] hover:border-[var(--border-strong)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)] p-3 transition-colors cursor-pointer space-y-1.5"
                    >
                      <div className="flex items-start gap-2">
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                        <p className="text-[13px] text-[var(--text-primary)] leading-snug">
                          {dec.text}
                        </p>
                      </div>
                      <div className="flex items-center justify-between gap-2 pl-5 text-[11px] text-[var(--text-muted)]">
                        <span className="truncate font-medium">{dec.thread_title}</span>
                        <span className="shrink-0">{formatRelativeTime(dec.updated_at)}</span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => onSelectWorkspace('graph')}
              className="ui-btn-ghost w-full justify-between !px-3 border-t ui-divider !rounded-none pt-3"
            >
              <span>Explore decision graph</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </section>

        {/* 3. Bottom Operational Row: Code Workspaces + Connected Accounts & Automation */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Code Workspaces & Projects */}
          <div className="lg:col-span-6 ui-card p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <FolderGit2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  <div>
                    <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                      Code Workspaces & Projects
                    </h2>
                    <p className="text-xs text-[var(--text-muted)]">
                      Synced multi-machine trees & indexed AST code symbols
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onSelectWorkspace('projects')}
                  className="ui-btn-secondary !py-1 !px-2.5 !text-xs"
                >
                  <span>Open Studio</span>
                </button>
              </div>

              {(!data ||
                (data.recent_workspaces.length === 0 && data.projects.length === 0)) ? (
                <div className="ui-subtle p-5 text-center space-y-2">
                  <p className="text-xs text-[var(--text-secondary)]">
                    No code workspaces synced yet. Push uncommitted changes across machines and
                    query symbols in the Code Graph.
                  </p>
                  <button
                    type="button"
                    onClick={() => onSelectWorkspace('projects')}
                    className="ui-btn-secondary !text-xs"
                  >
                    <span>Configure Project Workspace</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {data.recent_workspaces.slice(0, 4).map((ws) => (
                    <button
                      key={ws.id}
                      type="button"
                      onClick={() => onSelectWorkspace('projects')}
                      className="w-full text-left ui-subtle hover:border-[var(--border-strong)] p-3 flex flex-wrap items-center justify-between gap-3 transition-colors cursor-pointer"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="text-[13.5px] font-semibold text-[var(--text-primary)] truncate">
                            {ws.project_name ? `${ws.project_name} / ${ws.name}` : ws.name}
                          </span>
                          <span className="ui-badge !text-[11px] font-mono">
                            <Laptop className="h-3 w-3" />
                            {ws.machine_name || 'local'}
                          </span>
                        </div>
                        <div className="flex items-center gap-3 text-xs text-[var(--text-muted)] font-mono">
                          <span className="inline-flex items-center gap-1">
                            <GitBranch className="h-3 w-3" />
                            {ws.branch || 'main'}
                          </span>
                          <span>{formatNumber(ws.file_count ?? 0)} files</span>
                          <span>{formatNumber(ws.symbol_count ?? 0)} symbols</span>
                        </div>
                      </div>
                      <span className="text-[11px] text-[var(--text-muted)] shrink-0">
                        {formatRelativeTime(ws.updated_at)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Connected Accounts & Scheduled Automation */}
          <div className="lg:col-span-6 ui-card p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Mail className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                  <div>
                    <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                      Connected Accounts & Automation
                    </h2>
                    <p className="text-xs text-[var(--text-muted)]">
                      Microsoft 365, email/voice feeds & scheduled workflows
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onSelectWorkspace('connectors')}
                  className="ui-btn-secondary !py-1 !px-2.5 !text-xs"
                >
                  <span>Manage</span>
                </button>
              </div>

              {/* Connectors Pills */}
              <div className="space-y-2">
                <div className="ui-section-title">Connected Feeds</div>
                {!data || data.connectors.length === 0 ? (
                  <div className="ui-subtle p-3.5 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-[var(--text-secondary)]">
                      Connect Microsoft 365 Outlook, Gmail, or Plaud voice notes.
                    </span>
                    <button
                      type="button"
                      onClick={() => onSelectWorkspace('connectors')}
                      className="ui-btn-primary !py-1.5 !px-3 !text-xs"
                    >
                      <Mail className="h-3.5 w-3.5" />
                      <span>Connect Microsoft 365</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {data.connectors.map((conn) => {
                      const acct =
                        typeof conn.config?.account_email === 'string'
                          ? conn.config.account_email
                          : null;
                      const healthy =
                        conn.enabled &&
                        conn.last_status !== 'error' &&
                        conn.last_status !== 'failed';
                      return (
                        <button
                          key={conn.id}
                          type="button"
                          onClick={() => onSelectWorkspace('connectors')}
                          className="inline-flex items-center gap-2 rounded-lg bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] px-3 py-1.5 text-xs transition-colors cursor-pointer"
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${
                              healthy ? 'bg-emerald-500' : 'bg-amber-500'
                            }`}
                          />
                          <span className="font-medium text-[var(--text-primary)]">
                            {conn.name || connectorLabel(conn.connector_type)}
                          </span>
                          {acct && (
                            <span className="text-[var(--text-muted)] font-mono text-[11px]">
                              ({acct})
                            </span>
                          )}
                          <span className="text-[11px] text-[var(--text-muted)]">
                            · {formatNumber(conn.items_ingested)} items
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Upcoming Schedules */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="ui-section-title">Scheduled Workflows</span>
                  <button
                    type="button"
                    onClick={() => onSelectWorkspace('workflows')}
                    className="text-xs font-medium text-[var(--accent)] hover:underline cursor-pointer"
                  >
                    Workflow Studio →
                  </button>
                </div>

                {!data || data.upcoming_schedules.length === 0 ? (
                  <p className="text-xs text-[var(--text-muted)] py-2">
                    No active schedules configured. Automate daily executive briefs or codebase
                    audits in Workflow Studio.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {data.upcoming_schedules.slice(0, 3).map((sched) => (
                      <div
                        key={sched.id}
                        className="ui-subtle px-3 py-2.5 flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium text-[var(--text-primary)] truncate">
                            {sched.name}
                          </div>
                          <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                            <Clock className="h-3 w-3 shrink-0" />
                            <span>
                              {sched.cron_expr
                                ? sched.cron_expr
                                : sched.interval_seconds
                                  ? `Every ${Math.round(sched.interval_seconds / 60)}m`
                                  : sched.schedule_kind}
                            </span>
                            {sched.next_run_at && (
                              <span>· next {formatRelativeTime(sched.next_run_at)}</span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={triggeringId === sched.id}
                          onClick={() => void handleTriggerSchedule(sched)}
                          className="ui-btn-secondary !py-1 !px-2.5 !text-xs shrink-0"
                        >
                          {triggeringId === sched.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Play className="h-3 w-3 text-[var(--accent)]" />
                          )}
                          <span>Trigger Now</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
