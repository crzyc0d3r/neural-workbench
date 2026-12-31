import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Search,
  Lock,
  Unlock,
  GitMerge,
  Sparkles,
  Copy,
  Check,
  Pencil,
  Trash2,
  Pin,
  Plus,
  Send,
  RefreshCw,
  ArrowRightLeft,
  Save,
  X,
  Loader2,
  CheckCircle2,
  Circle,
  Target,
  Tag,
} from 'lucide-react';
import { api } from '../lib/api';
import { KNOWN_AGENTS, formatDateTime, formatRelativeTime } from '../lib/agents';
import type { MemoryDto, ThreadDetailResponse, ThreadDto, TopicDto } from '../types/api';
import { AgentBadge, AgentTrail, NodeTypeBadge } from '../components/AgentBadge';
import { CopyButton } from '../components/CopyButton';

interface ThreadsViewProps {
  refreshSignal: number;
  selectedThreadId: string | null;
  onSelectThread: (id: string | null) => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
  onDataMutated: () => void;
}

export function ThreadsView({
  refreshSignal,
  selectedThreadId,
  onSelectThread,
  onNotify,
  onDataMutated,
}: ThreadsViewProps) {
  const [threads, setThreads] = useState<ThreadDto[]>([]);
  const [topics, setTopics] = useState<TopicDto[]>([]);
  const [listLoading, setListLoading] = useState(true);

  // Filters
  const [searchQ, setSearchQ] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [topicFilter, setTopicFilter] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [showPrivate, setShowPrivate] = useState(false);

  // Multi-select merge
  const [mergeMode, setMergeMode] = useState(false);
  const [selectedForMerge, setSelectedForMerge] = useState<Set<string>>(new Set());
  const [merging, setMerging] = useState(false);

  // Active thread detail
  const [detail, setDetail] = useState<ThreadDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Inline Handoff Card edit state
  const [editingHandoff, setEditingHandoff] = useState(false);
  const [editGoal, setEditGoal] = useState('');
  const [editSummary, setEditSummary] = useState('');
  const [editDecisions, setEditDecisions] = useState<string[]>([]);
  const [editNextSteps, setEditNextSteps] = useState<string[]>([]);
  const [newDecision, setNewDecision] = useState('');
  const [newStep, setNewStep] = useState('');
  const [savingHandoff, setSavingHandoff] = useState(false);

  // Copy Handoff Prompt & Switch Agent helper
  const [targetAgent, setTargetAgent] = useState<string>('antigravity');
  const [generatingPrompt, setGeneratingPrompt] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [switchModalPrompt, setSwitchModalPrompt] = useState<string | null>(null);

  // Edit memory modal
  const [editingMemory, setEditingMemory] = useState<MemoryDto | null>(null);
  const [editMemContent, setEditMemContent] = useState('');
  const [editMemSummary, setEditMemSummary] = useState('');
  const [editMemTags, setEditMemTags] = useState('');
  const [savingMem, setSavingMem] = useState(false);

  // Append manual turn form
  const [appendAgent, setAppendAgent] = useState<string>('antigravity');
  const [appendRole, setAppendRole] = useState<string>('user');
  const [appendModel, setAppendModel] = useState('');
  const [appendContent, setAppendContent] = useState('');
  const [appendTags, setAppendTags] = useState('');
  const [appendPrivate, setAppendPrivate] = useState(false);
  const [appending, setAppending] = useState(false);

  // Delete thread confirmation state
  const [confirmDeleteThread, setConfirmDeleteThread] = useState(false);
  const [deletingThread, setDeletingThread] = useState(false);

  const selectedThreadIdRef = useRef<string | null>(selectedThreadId);
  selectedThreadIdRef.current = selectedThreadId;

  const fetchThreads = useCallback(async () => {
    setListLoading(true);
    try {
      const [list, topicList] = await Promise.all([
        api.listThreads({
          q: searchQ.trim() || undefined,
          agent: agentFilter || undefined,
          topic: topicFilter || undefined,
          date: dateFilter || undefined,
          include_private: showPrivate || undefined,
          limit: 100,
        }),
        api.listTopics().catch(() => [] as TopicDto[]),
      ]);
      setThreads(list);
      setTopics(topicList);
      if (!selectedThreadIdRef.current && list.length > 0) {
        onSelectThread(list[0].id);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load threads');
    } finally {
      setListLoading(false);
    }
  }, [searchQ, agentFilter, topicFilter, dateFilter, showPrivate, onSelectThread, onNotify]);

  useEffect(() => {
    void fetchThreads();
  }, [fetchThreads, refreshSignal]);

  const fetchDetail = useCallback(
    async (id: string) => {
      setDetailLoading(true);
      try {
        const res = await api.getThread(id);
        setDetail(res);
        setEditGoal(res.thread.current_goal || '');
        setEditSummary(res.thread.summary || '');
        setEditDecisions(res.thread.key_decisions || []);
        setEditNextSteps(res.thread.open_next_steps || []);
        setEditingHandoff(false);
      } catch (err) {
        onNotify('error', err instanceof Error ? err.message : 'Failed to load thread detail');
      } finally {
        setDetailLoading(false);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    setConfirmDeleteThread(false);
    if (selectedThreadId) {
      void fetchDetail(selectedThreadId);
    } else {
      setDetail(null);
    }
  }, [selectedThreadId, fetchDetail, refreshSignal]);

  const handleDeleteThread = async () => {
    if (!detail) return;
    setDeletingThread(true);
    try {
      const deletedId = detail.thread.id;
      const deletedTitle = detail.thread.title;
      await api.deleteThread(deletedId);
      setConfirmDeleteThread(false);
      setDetail(null);
      onSelectThread(null);
      setThreads((prev) => prev.filter((t) => t.id !== deletedId));
      onNotify('info', `Deleted thread "${deletedTitle}".`);
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete thread');
    } finally {
      setDeletingThread(false);
    }
  };

  const handleSaveHandoff = async () => {
    if (!detail) return;
    setSavingHandoff(true);
    try {
      const updated = await api.updateThread(detail.thread.id, {
        current_goal: editGoal.trim(),
        summary: editSummary.trim(),
        key_decisions: editDecisions.filter((d) => d.trim().length > 0),
        open_next_steps: editNextSteps.filter((s) => s.trim().length > 0),
      });
      setDetail((prev) => (prev ? { ...prev, thread: updated } : prev));
      setEditingHandoff(false);
      onNotify('success', 'Rolling handoff state updated.');
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update handoff');
    } finally {
      setSavingHandoff(false);
    }
  };

  const handleToggleThreadPrivate = async () => {
    if (!detail) return;
    try {
      const updated = await api.updateThread(detail.thread.id, {
        is_private: !detail.thread.is_private,
      });
      setDetail((prev) => (prev ? { ...prev, thread: updated } : prev));
      onNotify('info', updated.is_private ? 'Thread marked private.' : 'Thread is now shared.');
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update thread privacy');
    }
  };

  const handleCopyHandoffPrompt = async (openModal = false) => {
    if (!detail) return;
    setGeneratingPrompt(true);
    try {
      const promptText = await api.generateHandoffPrompt(detail.thread.id, {
        target_agent: targetAgent,
      });
      try {
        await navigator.clipboard.writeText(promptText);
      } catch {
        // fallback handled by modal
      }
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 2000);
      if (openModal) {
        setSwitchModalPrompt(promptText);
      } else {
        onNotify('success', `Copied handoff prompt tailored for ${targetAgent}.`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to generate handoff prompt');
    } finally {
      setGeneratingPrompt(false);
    }
  };

  const handleMergeThreads = async () => {
    const ids = Array.from(selectedForMerge);
    if (ids.length < 2) return;
    const [targetId, ...sourceIds] = ids;
    setMerging(true);
    try {
      const merged = await api.mergeThreads({
        target_thread_id: targetId,
        source_thread_ids: sourceIds,
      });
      setSelectedForMerge(new Set());
      setMergeMode(false);
      onSelectThread(merged.id || targetId);
      onNotify('success', `Merged ${ids.length} threads into "${merged.title}".`);
      onDataMutated();
      await fetchThreads();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to merge threads');
    } finally {
      setMerging(false);
    }
  };

  const handleToggleMemoryPin = async (mem: MemoryDto) => {
    try {
      const updated = await api.updateMemory(mem.id, { pinned: !mem.pinned });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              memories: prev.memories.map((m) => (m.id === mem.id ? { ...m, ...updated } : m)),
            }
          : prev,
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to toggle pin');
    }
  };

  const handleToggleMemoryPrivate = async (mem: MemoryDto) => {
    try {
      const updated = await api.updateMemory(mem.id, { is_private: !mem.is_private });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              memories: prev.memories.map((m) => (m.id === mem.id ? { ...m, ...updated } : m)),
            }
          : prev,
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to toggle privacy');
    }
  };

  const handleDeleteMemory = async (memId: string) => {
    try {
      await api.deleteMemory(memId);
      setDetail((prev) =>
        prev ? { ...prev, memories: prev.memories.filter((m) => m.id !== memId) } : prev,
      );
      onNotify('info', 'Memory deleted.');
      onDataMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete memory');
    }
  };

  const handleSaveMemoryEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingMemory) return;
    setSavingMem(true);
    try {
      const tags = editMemTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const updated = await api.updateMemory(editingMemory.id, {
        content: editMemContent,
        summary: editMemSummary,
        tags,
      });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              memories: prev.memories.map((m) =>
                m.id === editingMemory.id ? { ...m, ...updated } : m,
              ),
            }
          : prev,
      );
      setEditingMemory(null);
      onNotify('success', 'Memory updated.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update memory');
    } finally {
      setSavingMem(false);
    }
  };

  const handleAppendTurn = async (e: FormEvent) => {
    e.preventDefault();
    if (!detail || !appendContent.trim()) return;
    setAppending(true);
    try {
      const tags = appendTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      await api.createMemory({
        thread_id: detail.thread.id,
        topic: detail.topic?.slug || detail.thread.topic_slug || undefined,
        role: appendRole,
        content: appendContent.trim(),
        source_agent: appendAgent,
        model: appendModel.trim() || undefined,
        tags,
        is_private: appendPrivate,
      });
      setAppendContent('');
      setAppendTags('');
      setAppendPrivate(false);
      onNotify('success', 'Turn appended & queued for embedding.');
      onDataMutated();
      await fetchDetail(detail.thread.id);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to append turn');
    } finally {
      setAppending(false);
    }
  };

  return (
    <div className="flex h-full overflow-hidden">
      {/* Left Master Thread List */}
      <section className="w-full md:w-80 lg:w-96 shrink-0 border-r border-slate-800/80 bg-[#0b101b] flex flex-col overflow-hidden">
        <div className="p-3.5 border-b border-slate-800/80 space-y-2.5">
          <div className="flex items-center justify-between gap-2 pl-10 lg:pl-0">
            <h1 className="text-sm font-semibold text-slate-100">Threads</h1>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setMergeMode((m) => !m);
                  setSelectedForMerge(new Set());
                }}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-medium transition-colors cursor-pointer ${
                  mergeMode
                    ? 'bg-indigo-500/20 border-indigo-400/40 text-indigo-200'
                    : 'bg-[#111827] border-slate-800 text-slate-300 hover:bg-slate-800'
                }`}
                title="Select multiple threads to merge"
              >
                <GitMerge className="h-3 w-3" />
                <span>Merge</span>
              </button>
              <button
                type="button"
                onClick={() => void fetchThreads()}
                className="p-1.5 rounded-lg bg-[#111827] border border-slate-800 text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${listLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* Search input */}
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              placeholder="Filter threads..."
              className="w-full rounded-lg bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none pl-8 pr-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
            />
          </div>

          {/* Compact Filters */}
          <div className="grid grid-cols-2 gap-1.5">
            <select
              value={agentFilter}
              onChange={(e) => setAgentFilter(e.target.value)}
              className="rounded-lg bg-[#090d16] border border-slate-800 px-2 py-1 text-[11px] text-slate-300"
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
              className="rounded-lg bg-[#090d16] border border-slate-800 px-2 py-1 text-[11px] text-slate-300"
            >
              <option value="">All Topics</option>
              {topics.map((t) => (
                <option key={t.id} value={t.slug || t.name}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-2">
            <input
              type="date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              className="flex-1 rounded-lg bg-[#090d16] border border-slate-800 px-2 py-1 text-[11px] text-slate-300"
            />
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showPrivate}
                onChange={(e) => setShowPrivate(e.target.checked)}
                className="rounded border-slate-700 bg-slate-900 text-rose-400"
              />
              <Lock className="h-3 w-3 text-rose-400" />
              <span>Private</span>
            </label>
          </div>

          {mergeMode && (
            <div className="rounded-xl bg-indigo-500/10 border border-indigo-400/30 p-2.5 flex items-center justify-between gap-2">
              <span className="text-[11px] text-indigo-200">
                {selectedForMerge.size} selected (first is target)
              </span>
              <button
                type="button"
                disabled={selectedForMerge.size < 2 || merging}
                onClick={handleMergeThreads}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white text-[11px] font-semibold cursor-pointer"
              >
                {merging && <Loader2 className="h-3 w-3 animate-spin" />}
                <span>Merge ({selectedForMerge.size})</span>
              </button>
            </div>
          )}
        </div>

        {/* Thread List */}
        <div className="flex-1 overflow-y-auto divide-y divide-slate-800/60">
          {listLoading && threads.length === 0 ? (
            <div className="flex items-center justify-center py-12 text-xs text-slate-500 gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
              <span>Loading threads...</span>
            </div>
          ) : threads.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              No threads match the current filter.
            </div>
          ) : (
            threads.map((t) => {
              const active = selectedThreadId === t.id;
              const checked = selectedForMerge.has(t.id);
              return (
                <div
                  key={t.id}
                  onClick={() => {
                    if (mergeMode) {
                      setSelectedForMerge((prev) => {
                        const next = new Set(prev);
                        if (next.has(t.id)) next.delete(t.id);
                        else next.add(t.id);
                        return next;
                      });
                    } else {
                      onSelectThread(t.id);
                    }
                  }}
                  className={`p-3.5 cursor-pointer transition-colors ${
                    active && !mergeMode
                      ? 'bg-slate-800/75 border-l-2 border-l-cyan-400'
                      : checked
                        ? 'bg-indigo-500/10 border-l-2 border-l-indigo-400'
                        : 'hover:bg-slate-800/35'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    {mergeMode && (
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {}}
                        className="mt-0.5 rounded border-slate-700 bg-slate-900 text-indigo-400"
                      />
                    )}
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-100 truncate flex items-center gap-1.5">
                          {t.is_private && <Lock className="h-3 w-3 text-rose-400 shrink-0" />}
                          {t.title}
                        </span>
                        <span className="text-[10px] font-mono text-slate-500 shrink-0">
                          {t.date_bucket?.slice(0, 10)}
                        </span>
                      </div>
                      {(t.current_goal || t.summary) && (
                        <p className="text-[11px] text-slate-400 line-clamp-2 leading-relaxed">
                          {t.current_goal || t.summary}
                        </p>
                      )}
                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <AgentTrail
                          agents={t.active_agents?.length ? t.active_agents : [t.last_agent]}
                          size="xs"
                          maxVisible={3}
                        />
                        {t.memory_count !== undefined && (
                          <span className="text-[10px] text-slate-500">{t.memory_count} turns</span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Right Detail Workspace */}
      <section className="flex-1 flex flex-col overflow-hidden bg-[#090d16]">
        {!selectedThreadId ? (
          <div className="flex-1 flex items-center justify-center p-6 text-center">
            <div>
              <p className="text-sm font-medium text-slate-300">Select a thread to inspect</p>
              <p className="text-xs text-slate-500 mt-1">
                View rolling handoffs, copy cross-agent continuation prompts, or append new turns.
              </p>
            </div>
          </div>
        ) : detailLoading && !detail ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
            <span>Loading thread detail...</span>
          </div>
        ) : detail ? (
          <div className="flex-1 overflow-y-auto p-4 lg:p-6 space-y-5">
            {/* Thread Header & Handoff Actions */}
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1.5 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold text-slate-100">{detail.thread.title}</h2>
                  {detail.topic && (
                    <span
                      className="text-[11px] font-medium px-2 py-0.5 rounded-full border border-slate-700 bg-slate-800/80 text-slate-200"
                      style={{ borderColor: `${detail.topic.color}55` }}
                    >
                      {detail.topic.name}
                    </span>
                  )}
                  <span className="text-[11px] font-mono text-slate-500">
                    {detail.thread.date_bucket?.slice(0, 10)}
                  </span>
                </div>
                <AgentTrail
                  agents={
                    detail.thread.active_agents?.length
                      ? detail.thread.active_agents
                      : [detail.thread.last_agent]
                  }
                  size="sm"
                />
              </div>

              {/* Handoff Prompt + Switch Agent controls */}
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={targetAgent}
                  onChange={(e) => setTargetAgent(e.target.value)}
                  className="rounded-xl bg-[#111827] border border-slate-800 px-2.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-cyan-500/60"
                  title="Target agent for handoff"
                >
                  {KNOWN_AGENTS.map((a) => (
                    <option key={a} value={a}>
                      Target: {a}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  disabled={generatingPrompt}
                  onClick={() => void handleCopyHandoffPrompt(false)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-60 text-slate-950 font-semibold text-xs px-3.5 py-2 transition-colors cursor-pointer"
                >
                  {generatingPrompt ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : copiedPrompt ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  <span>{copiedPrompt ? 'Copied Prompt!' : 'Copy Handoff Prompt'}</span>
                </button>

                <button
                  type="button"
                  disabled={generatingPrompt}
                  onClick={() => void handleCopyHandoffPrompt(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#111827] hover:bg-slate-800 border border-slate-700 text-slate-200 font-medium text-xs px-3 py-2 transition-colors cursor-pointer"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5 text-cyan-400" />
                  <span>Switch Agent</span>
                </button>

                {confirmDeleteThread ? (
                  <div className="inline-flex items-center gap-1.5 rounded-xl bg-rose-500/15 border border-rose-500/40 px-2.5 py-1.5">
                    <span className="text-[11px] text-rose-200 font-medium">Delete thread?</span>
                    <button
                      type="button"
                      disabled={deletingThread}
                      onClick={() => void handleDeleteThread()}
                      className="inline-flex items-center gap-1 rounded-lg bg-rose-500 hover:bg-rose-400 disabled:opacity-60 text-white text-[11px] font-semibold px-2 py-0.5 cursor-pointer"
                    >
                      {deletingThread && <Loader2 className="h-3 w-3 animate-spin" />}
                      <span>Confirm</span>
                    </button>
                    <button
                      type="button"
                      disabled={deletingThread}
                      onClick={() => setConfirmDeleteThread(false)}
                      className="text-[11px] text-slate-300 hover:text-white px-1 cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteThread(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#111827] hover:bg-rose-500/15 border border-slate-800 hover:border-rose-500/35 text-slate-400 hover:text-rose-300 font-medium text-xs px-3 py-2 transition-colors cursor-pointer"
                    title="Delete this thread and all its memories"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Delete</span>
                  </button>
                )}
              </div>
            </div>

            {/* Rolling Handoff Card */}
            <div className="rounded-2xl bg-gradient-to-b from-[#131b2e] to-[#111827] border border-cyan-500/25 p-5 space-y-4 shadow-lg shadow-black/30">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-cyan-300" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-200">
                    Rolling Handoff State
                  </h3>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleToggleThreadPrivate}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer transition-colors ${
                      detail.thread.is_private
                        ? 'bg-rose-500/15 border-rose-500/35 text-rose-300'
                        : 'bg-slate-800/70 border-slate-700 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    {detail.thread.is_private ? (
                      <>
                        <Lock className="h-3 w-3" />
                        <span>Private Thread</span>
                      </>
                    ) : (
                      <>
                        <Unlock className="h-3 w-3" />
                        <span>Shared Thread</span>
                      </>
                    )}
                  </button>

                  {!editingHandoff ? (
                    <button
                      type="button"
                      onClick={() => setEditingHandoff(true)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] font-medium text-slate-200 cursor-pointer"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>Edit Handoff</span>
                    </button>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingHandoff(false)}
                        className="px-2.5 py-1 rounded-lg text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={savingHandoff}
                        onClick={handleSaveHandoff}
                        className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-[11px] font-semibold cursor-pointer"
                      >
                        {savingHandoff ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Save className="h-3 w-3" />
                        )}
                        <span>Save</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {editingHandoff ? (
                <div className="space-y-4">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-400 mb-1">
                      Current Goal
                    </label>
                    <input
                      type="text"
                      value={editGoal}
                      onChange={(e) => setEditGoal(e.target.value)}
                      className="w-full rounded-lg bg-[#090d16] border border-slate-700 px-3 py-2 text-xs text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-400 mb-1">
                      Summary
                    </label>
                    <textarea
                      rows={2}
                      value={editSummary}
                      onChange={(e) => setEditSummary(e.target.value)}
                      className="w-full rounded-lg bg-[#090d16] border border-slate-700 px-3 py-2 text-xs text-slate-100"
                    />
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {/* Key decisions editor */}
                    <div className="space-y-2">
                      <label className="block text-[11px] font-medium text-slate-400">
                        Key Decisions
                      </label>
                      {editDecisions.map((d, idx) => (
                        <div key={idx} className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={d}
                            onChange={(e) =>
                              setEditDecisions((prev) =>
                                prev.map((item, i) => (i === idx ? e.target.value : item)),
                              )
                            }
                            className="flex-1 rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setEditDecisions((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="p-1 text-slate-500 hover:text-rose-400 cursor-pointer"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={newDecision}
                          onChange={(e) => setNewDecision(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && newDecision.trim()) {
                              e.preventDefault();
                              setEditDecisions((prev) => [...prev, newDecision.trim()]);
                              setNewDecision('');
                            }
                          }}
                          placeholder="Add decision..."
                          className="flex-1 rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            if (newDecision.trim()) {
                              setEditDecisions((prev) => [...prev, newDecision.trim()]);
                              setNewDecision('');
                            }
                          }}
                          className="p-1.5 rounded-lg bg-slate-800 text-cyan-300 hover:bg-slate-700 cursor-pointer"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Open next steps editor */}
                    <div className="space-y-2">
                      <label className="block text-[11px] font-medium text-slate-400">
                        Open Next Steps
                      </label>
                      {editNextSteps.map((s, idx) => (
                        <div key={idx} className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={s}
                            onChange={(e) =>
                              setEditNextSteps((prev) =>
                                prev.map((item, i) => (i === idx ? e.target.value : item)),
                              )
                            }
                            className="flex-1 rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setEditNextSteps((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="p-1 text-slate-500 hover:text-rose-400 cursor-pointer"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={newStep}
                          onChange={(e) => setNewStep(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && newStep.trim()) {
                              e.preventDefault();
                              setEditNextSteps((prev) => [...prev, newStep.trim()]);
                              setNewStep('');
                            }
                          }}
                          placeholder="Add next step..."
                          className="flex-1 rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1.5 text-xs text-slate-100"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            if (newStep.trim()) {
                              setEditNextSteps((prev) => [...prev, newStep.trim()]);
                              setNewStep('');
                            }
                          }}
                          className="p-1.5 rounded-lg bg-slate-800 text-cyan-300 hover:bg-slate-700 cursor-pointer"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-3.5">
                  <div className="flex items-start gap-2.5">
                    <Target className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                        Current Goal
                      </div>
                      <p className="text-xs text-slate-100 mt-0.5 leading-relaxed">
                        {detail.thread.current_goal || (
                          <span className="text-slate-500 italic">No goal set yet — click Edit Handoff</span>
                        )}
                      </p>
                    </div>
                  </div>

                  {detail.thread.summary && (
                    <p className="text-xs text-slate-300 leading-relaxed bg-[#090d16]/70 border border-slate-800/80 rounded-xl px-3.5 py-2.5">
                      {detail.thread.summary}
                    </p>
                  )}

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <div className="rounded-xl bg-[#090d16]/60 border border-slate-800/70 p-3">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-2">
                        Key Decisions ({detail.thread.key_decisions.length})
                      </div>
                      {detail.thread.key_decisions.length === 0 ? (
                        <p className="text-[11px] text-slate-500 italic">None recorded yet.</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {detail.thread.key_decisions.map((dec, idx) => (
                            <li
                              key={idx}
                              className="flex items-start gap-2 text-xs text-slate-200 leading-relaxed"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0 mt-0.5" />
                              <span>{dec}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="rounded-xl bg-[#090d16]/60 border border-slate-800/70 p-3">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-2">
                        Open Next Steps ({detail.thread.open_next_steps.length})
                      </div>
                      {detail.thread.open_next_steps.length === 0 ? (
                        <p className="text-[11px] text-slate-500 italic">No open next steps.</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {detail.thread.open_next_steps.map((step, idx) => (
                            <li
                              key={idx}
                              className="flex items-start gap-2 text-xs text-slate-200 leading-relaxed"
                            >
                              <Circle className="h-3.5 w-3.5 text-cyan-400 shrink-0 mt-0.5" />
                              <span>{step}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Linked Graph Nodes */}
              {detail.linked_nodes.length > 0 && (
                <div className="pt-2 border-t border-slate-800/70 flex flex-wrap items-center gap-1.5">
                  <span className="text-[10px] uppercase tracking-wider text-slate-500 mr-1">
                    Linked Entities:
                  </span>
                  {detail.linked_nodes.slice(0, 12).map((n) => (
                    <span
                      key={n.id}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#090d16] border border-slate-800 px-2 py-0.5 text-[11px] text-slate-200"
                    >
                      <NodeTypeBadge nodeType={n.node_type} />
                      <span>{n.name}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Chronological Turn Stream */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Chronological Turn Stream ({detail.memories.length})
                </h3>
              </div>

              {detail.memories.length === 0 ? (
                <div className="rounded-xl bg-[#111827] border border-slate-800 p-8 text-center text-xs text-slate-500">
                  No turns in this thread yet. Append one below.
                </div>
              ) : (
                <div className="space-y-3">
                  {detail.memories.map((mem) => (
                    <article
                      key={mem.id}
                      className={`rounded-2xl bg-[#111827] border p-4 space-y-2.5 transition-colors ${
                        mem.pinned
                          ? 'border-amber-500/40 shadow-sm shadow-amber-500/5'
                          : mem.is_private
                            ? 'border-rose-500/30'
                            : 'border-slate-800/90'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <AgentBadge agent={mem.source_agent} size="sm" />
                          <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                            {mem.role}
                          </span>
                          {mem.model && (
                            <span className="text-[11px] font-mono text-slate-400">
                              {mem.model}
                            </span>
                          )}
                          <span
                            className="text-[11px] text-slate-500"
                            title={formatDateTime(mem.created_at)}
                          >
                            {formatRelativeTime(mem.created_at)}
                          </span>
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded-full border ${
                              mem.embedding_status === 'ready'
                                ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                                : mem.embedding_status === 'failed'
                                  ? 'bg-rose-500/10 border-rose-500/25 text-rose-300'
                                  : 'bg-amber-500/10 border-amber-500/25 text-amber-300'
                            }`}
                          >
                            {mem.embedding_status || 'pending'}
                          </span>
                        </div>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => void handleToggleMemoryPin(mem)}
                            className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                              mem.pinned
                                ? 'text-amber-300 bg-amber-500/15'
                                : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800'
                            }`}
                            title={mem.pinned ? 'Unpin memory' : 'Pin memory'}
                          >
                            <Pin className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleToggleMemoryPrivate(mem)}
                            className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                              mem.is_private
                                ? 'text-rose-300 bg-rose-500/15'
                                : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800'
                            }`}
                            title={mem.is_private ? 'Make shared' : 'Mark private'}
                          >
                            {mem.is_private ? (
                              <Lock className="h-3.5 w-3.5" />
                            ) : (
                              <Unlock className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMemory(mem);
                              setEditMemContent(mem.content);
                              setEditMemSummary(mem.summary || '');
                              setEditMemTags((mem.tags || []).join(', '));
                            }}
                            className="p-1.5 rounded-lg text-slate-500 hover:text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
                            title="Edit memory"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteMemory(mem.id)}
                            className="p-1.5 rounded-lg text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                            title="Delete memory"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {mem.summary && (
                        <div className="text-xs font-medium text-cyan-200/90 bg-cyan-500/5 border border-cyan-500/15 rounded-lg px-3 py-1.5">
                          {mem.summary}
                        </div>
                      )}

                      <div className="text-xs text-slate-200 leading-relaxed whitespace-pre-wrap break-words">
                        {mem.content}
                      </div>

                      {mem.tags && mem.tags.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          <Tag className="h-3 w-3 text-slate-500" />
                          {mem.tags.map((tag) => (
                            <span
                              key={tag}
                              className="text-[10px] px-2 py-0.5 rounded-md bg-slate-800/90 border border-slate-700/70 text-slate-300"
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </div>

            {/* Append Manual Turn Form */}
            <form
              onSubmit={handleAppendTurn}
              className="rounded-2xl bg-[#111827] border border-slate-800/90 p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-slate-200">Append Manual Turn</h4>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={appendAgent}
                    onChange={(e) => setAppendAgent(e.target.value)}
                    className="rounded-lg bg-[#090d16] border border-slate-800 px-2 py-1 text-[11px] text-slate-200"
                  >
                    {KNOWN_AGENTS.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                  <select
                    value={appendRole}
                    onChange={(e) => setAppendRole(e.target.value)}
                    className="rounded-lg bg-[#090d16] border border-slate-800 px-2 py-1 text-[11px] text-slate-200"
                  >
                    <option value="user">user</option>
                    <option value="assistant">assistant</option>
                    <option value="note">note</option>
                    <option value="decision">decision</option>
                  </select>
                  <input
                    type="text"
                    value={appendModel}
                    onChange={(e) => setAppendModel(e.target.value)}
                    placeholder="model (opt)"
                    className="w-28 rounded-lg bg-[#090d16] border border-slate-800 px-2 py-1 text-[11px] text-slate-200"
                  />
                </div>
              </div>

              <textarea
                rows={3}
                value={appendContent}
                onChange={(e) => setAppendContent(e.target.value)}
                placeholder="Add a note, decision, or cross-agent turn to this thread..."
                className="w-full rounded-xl bg-[#090d16] border border-slate-800 focus:border-cyan-500/60 focus:outline-none px-3 py-2 text-xs text-slate-100 leading-relaxed"
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    type="text"
                    value={appendTags}
                    onChange={(e) => setAppendTags(e.target.value)}
                    placeholder="tags (comma separated)"
                    className="w-48 rounded-lg bg-[#090d16] border border-slate-800 px-2.5 py-1 text-[11px] text-slate-200"
                  />
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={appendPrivate}
                      onChange={(e) => setAppendPrivate(e.target.checked)}
                      className="rounded border-slate-700 bg-slate-900 text-rose-400"
                    />
                    <span>Private</span>
                  </label>
                </div>

                <button
                  type="submit"
                  disabled={appending || !appendContent.trim()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-slate-950 font-semibold text-xs px-3.5 py-1.5 cursor-pointer"
                >
                  {appending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  <span>Append Turn</span>
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </section>

      {/* Switch Agent Handoff Modal */}
      {switchModalPrompt !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="w-full max-w-2xl rounded-2xl bg-[#111827] border border-slate-800 shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <ArrowRightLeft className="h-4 w-4 text-cyan-300" />
                <div>
                  <h3 className="text-sm font-semibold text-slate-100">
                    Switch Agent Handoff Brief
                  </h3>
                  <p className="text-[11px] text-slate-400">
                    Paste this into <span className="text-cyan-300 font-medium">{targetAgent}</span>{' '}
                    to continue seamlessly (or invoke <code className="text-cyan-300">memory_resume</code>).
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSwitchModalPrompt(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto flex-1">
              <pre className="rounded-xl bg-[#090d16] border border-slate-800 p-4 text-xs text-slate-200 font-mono whitespace-pre-wrap leading-relaxed">
                {switchModalPrompt}
              </pre>
            </div>
            <div className="px-5 py-3 border-t border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSwitchModalPrompt(null)}
                className="px-3 py-1.5 rounded-lg text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                Close
              </button>
              <CopyButton text={switchModalPrompt} label="Copy Full Brief" variant="primary" />
            </div>
          </div>
        </div>
      )}

      {/* Inline Memory Edit Modal */}
      {editingMemory && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="w-full max-w-xl rounded-2xl bg-[#111827] border border-slate-800 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-800">
              <h3 className="text-sm font-semibold text-slate-100">Edit Memory</h3>
              <button
                type="button"
                onClick={() => setEditingMemory(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleSaveMemoryEdit} className="p-5 space-y-3.5">
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Summary</label>
                <input
                  type="text"
                  value={editMemSummary}
                  onChange={(e) => setEditMemSummary(e.target.value)}
                  className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-3 py-2 text-xs text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Content</label>
                <textarea
                  rows={6}
                  value={editMemContent}
                  onChange={(e) => setEditMemContent(e.target.value)}
                  className="w-full rounded-xl bg-[#090d16] border border-slate-800 px-3 py-2 text-xs text-slate-100 leading-relaxed"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">
                  Tags (comma separated)
                </label>
                <input
                  type="text"
                  value={editMemTags}
                  onChange={(e) => setEditMemTags(e.target.value)}
                  className="w-full rounded-lg bg-[#090d16] border border-slate-800 px-3 py-2 text-xs text-slate-100"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingMemory(null)}
                  className="px-3 py-1.5 rounded-lg text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingMem}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs cursor-pointer"
                >
                  {savingMem && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Save Changes</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
